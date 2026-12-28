import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, win32 } from "node:path";

type RecordData = Record<string, unknown>;
type Answer = { requestId: string; answers: unknown; comment: unknown; cancelled: unknown };
type AnswerResult = { success: boolean; error?: string };
type TerminalQuestions = { respond: (input: Answer, current: () => boolean) => Promise<AnswerResult> };
type Command = "get_protocol_info" | "list_sessions" | "extension_ui_response";
type Request = (type: Command, fields?: RecordData, beforeWrite?: () => boolean) => Promise<RecordData | undefined>;
type Owner = { agentDir: string; sessionId: string; file: string };
type Registration = { directory: string; socket: string; instance: string };

const windows = process.platform === "win32";
const IO_TIMEOUT_MS = 1500;
const MAX_WIRE_BYTES = 256 * 1024;
const MAX_RECORD_BYTES = 16 * 1024;
const REFUSALS = new Set([
  "unknown_request", "unknown_extension_ui_request", "question_already_resolved",
  "already_answered", "invalid_response", "invalid_answer_id", "question_incomplete",
]);

function isRecord(value: unknown): value is RecordData {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function digest(input: string | Buffer, length: number): string {
  return createHash("sha256").update(input).digest("hex").slice(0, length);
}

function pathKey(file: string): string {
  return windows ? win32.normalize(file).toLowerCase() : normalize(file);
}

function samePath(value: unknown, expected: string): boolean {
  return typeof value === "string" && isAbsolute(value) && pathKey(value) === pathKey(expected);
}

function privateMode(stat: { mode: number; uid: number }): boolean {
  return windows || (stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0);
}

async function privateFile(file: string, limit: number): Promise<Buffer> {
  const entry = await lstat(file);
  if (!entry.isFile() || !privateMode(entry) || entry.size > limit) throw new Error("Invalid terminal file");
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !privateMode(stat) || stat.ino !== entry.ino || stat.dev !== entry.dev) {
      throw new Error("Invalid terminal file");
    }
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
      if (bytesRead === 0) return bytes.subarray(0, length);
      length += bytesRead;
    }
    throw new Error("Oversized terminal file");
  } finally {
    await handle.close();
  }
}

async function readRecord(directory: string, file: string): Promise<RecordData> {
  const value: unknown = JSON.parse((await privateFile(join(directory, file), MAX_RECORD_BYTES)).toString("utf8"));
  if (!isRecord(value)) throw new Error("Invalid terminal record");
  return value;
}

async function isDirectory(directory: string): Promise<boolean> {
  return (await lstat(directory)).isDirectory();
}

async function socketPath(
  agentDir: string, candidate: unknown, instance: string,
): Promise<{ socket: string; canonical: string } | null> {
  if (typeof candidate !== "string" || !isAbsolute(candidate) || candidate.includes("\0") ||
      (windows && !/^[a-z]:[\\/][^:]*$/i.test(candidate))) return null;
  const socket = normalize(candidate);
  if (basename(socket) !== `t-${digest(instance, 16)}.sock`) return null;
  const parent = dirname(socket);
  const fallback = `senpi-rpc-${digest(agentDir, 8)}`;
  const locations = [{ root: agentDir, child: join("rpc", "tui") }];
  if (!windows) locations.push({ root: tmpdir(), child: fallback }, { root: "/tmp", child: fallback });
  for (const { root, child } of locations) {
    if (!samePath(parent, join(root, child))) continue;
    const stat = await lstat(parent);
    const canonicalParent = join(await realpath(root), child);
    if (!stat.isDirectory() || !privateMode(stat) || !samePath(await realpath(parent), canonicalParent)) return null;
    if (!windows) {
      const endpoint = await lstat(socket);
      if (!endpoint.isSocket() || !privateMode(endpoint)) return null;
    }
    return { socket, canonical: windows ? pathKey(socket) : join(canonicalParent, basename(socket)) };
  }
  return null;
}

async function registration(owner: Owner, directory: string): Promise<Registration | null> {
  try {
    const root = dirname(directory);
    if (!await isDirectory(root) || !await isDirectory(directory)) return null;
    const endpoint = await readRecord(directory, "endpoint.json");
    if (endpoint.layout !== 2 || endpoint.registry_version !== 1 || endpoint.endpoint_kind !== "tui") return null;
    const session = await readRecord(directory, "tui-session.json");
    if (session.pid !== process.pid || session.id !== owner.sessionId || !samePath(session.path, owner.file)) return null;
    const pointer = await readRecord(directory, "host.pid");
    const instance = pointer.instance_id;
    if (pointer.layout !== 2 || typeof instance !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(instance) || instance.includes("..") ||
        typeof pointer.generation_dir !== "string" ||
        pointer.generation_dir.replaceAll("\\", "/") !== `generations/${instance}` ||
        !isRecord(pointer.writer) || pointer.writer.pid !== process.pid ||
        pointer.writer.startTime !== session.processStartTime) return null;
    const generations = join(directory, "generations");
    const generation = join(generations, instance);
    if (!await isDirectory(generations) || !await isDirectory(generation)) return null;
    const host = await readRecord(generation, "host.pid");
    if (host.pid !== process.pid || host.instance_id !== instance || host.generation !== 0 ||
        !(typeof host.processStartTime === "string" || host.processStartTime === null) ||
        host.processStartTime !== session.processStartTime || host.socket !== endpoint.socket) return null;
    const path = await socketPath(owner.agentDir, endpoint.socket, instance);
    if (!path || basename(directory) !== digest(path.canonical, 16)) return null;
    return { directory, socket: path.socket, instance };
  } catch {
    return null;
  }
}

async function discover(owner: Owner): Promise<Registration | null> {
  const root = join(owner.agentDir, "rpc-host-daemon");
  // Registration can lag ask-user:asked. Retry reads only, and share this scan across questions.
  for (const delay of [0, 80, 200, 420]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    try {
      if (!await isDirectory(root)) continue;
      const deadline = Date.now() + 250;
      let count = 0;
      for await (const entry of await opendir(root)) {
        if (++count > 1024 || Date.now() >= deadline) break;
        if (!entry.isDirectory() || !/^[a-f0-9]{16}$/.test(entry.name)) continue;
        const found = await registration(owner, join(root, entry.name));
        if (found) return found;
      }
    } catch {
      // Missing or unreadable registry is not authority to send an answer.
    }
  }
  return null;
}

let recent: { key: string; expiresAt: number; discovery: Promise<Registration | null> } | undefined;

function connect(
  address: string, secret: Buffer, run: (request: Request) => Promise<AnswerResult>,
): Promise<AnswerResult> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(address);
    let pending: { id: string; type: Command; resolve: (result: RecordData) => void; reject: () => void } | undefined;
    let done = false;
    let acknowledged = false;
    let received = 0;
    let buffer = "";
    const finish = (result?: AnswerResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      pending?.reject();
      pending = undefined;
      socket.destroy();
      if (result) resolve(result);
      else reject(new Error("Terminal transport closed"));
    };
    const timer = setTimeout(finish, IO_TIMEOUT_MS);
    const disconnected = () => { if (!acknowledged) finish(); };
    socket.on("error", disconnected);
    socket.once("close", disconnected);
    socket.once("end", disconnected);
    socket.setEncoding("utf8").on("data", (chunk: string) => {
      received += Buffer.byteLength(chunk);
      if (received > MAX_WIRE_BYTES) return finish();
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        let frame: unknown;
        try { frame = JSON.parse(line); } catch { return finish(); }
        if (pending && isRecord(frame) && frame.type === "response" &&
            frame.id === pending.id && frame.command === pending.type) {
          const reply = pending;
          pending = undefined;
          acknowledged = reply.type === "extension_ui_response";
          reply.resolve(frame);
          if (acknowledged) return;
        }
      }
    });
    socket.once("connect", () => {
      socket.write(secret);
      void run((type, fields, beforeWrite) => new Promise((resolveReply, rejectReply) => {
        const id = randomUUID();
        const frame = `${JSON.stringify({ type, id, ...fields })}\n`;
        if (done || Buffer.byteLength(frame) > MAX_WIRE_BYTES) return rejectReply(new Error("Invalid terminal frame"));
        pending = { id, type, resolve: resolveReply, reject: () => rejectReply(new Error("Missing terminal reply")) };
        if (beforeWrite && !beforeWrite()) {
          pending = undefined;
          return resolveReply(undefined);
        }
        socket.write(frame);
      })).then(finish, () => finish());
    });
  });
}

/** Discover only this process's registered terminal. No socket is kept open between answers. */
export async function terminalQuestions(agentDir: string, sessionId: string, file: string): Promise<TerminalQuestions | null> {
  if (!isAbsolute(agentDir) || !sessionId || !isAbsolute(file)) return null;
  const owner = { agentDir, sessionId, file };
  const key = JSON.stringify([agentDir, sessionId, file]);
  if (recent?.key !== key || recent.expiresAt <= Date.now()) {
    const entry = { key, expiresAt: Infinity, discovery: discover(owner) };
    recent = entry;
    void entry.discovery.then(found => { entry.expiresAt = Date.now() + (found ? 10_000 : 750); });
  }
  const cached = recent;
  const found = await cached.discovery;
  if (!found) return null;

  return {
    async respond(input, current) {
      let sent = false;
      const unavailable = (): AnswerResult => {
        if (recent === cached) recent = undefined;
        return { success: false, error: "question_control_unavailable" };
      };
      try {
        if (!current()) return { success: false, error: "stale_epoch" };
        const binding = await registration(owner, found.directory);
        if (!binding || binding.instance !== found.instance || binding.socket !== found.socket) return unavailable();
        const secret = await privateFile(`${binding.socket}.secret`, 32);
        if (secret.length !== 32) return unavailable();
        // OMO uses the logical socket and the raw secret to derive the Win32 transport address.
        const address = windows
          ? `\\\\.\\pipe\\senpi-rpc-${digest(Buffer.concat([Buffer.from(pathKey(binding.socket)), secret]), 32)}`
          : binding.socket;
        return await connect(address, secret, async request => {
          const info = await request("get_protocol_info");
          const protocol = info?.data;
          if (info?.success !== true || !isRecord(protocol) || protocol.protocolVersion !== 1 ||
              protocol.mode !== "tui" || protocol.endpoint_kind !== "tui" ||
              protocol.instanceId !== binding.instance || protocol.generation !== 0 ||
              !Array.isArray(protocol.capabilities) || !protocol.capabilities.includes("tui_control")) return unavailable();

          const listing = await request("list_sessions");
          const sessions = isRecord(listing?.data) ? listing.data.sessions : null;
          if (listing?.success !== true || !Array.isArray(sessions) || sessions.length !== 1) return unavailable();
          const row: unknown = sessions[0];
          if (!isRecord(row) || row.kind !== "interactive" || row.surface !== "tui" ||
              row.sessionId !== owner.sessionId || !samePath(row.sessionPath, owner.file)) return unavailable();

          const named = protocol.capabilities.includes("ui_answer_ledger");
          const reply = await request("extension_ui_response", {
            uiRequestId: input.requestId, answers: input.answers, comment: input.comment, cancelled: input.cancelled,
            ...(named ? { answerId: randomUUID() } : {}),
          }, () => (sent = current()));
          if (!reply) return { success: false, error: "stale_epoch" };
          if (reply.success === true && (!named || reply.disposition === "applied" || reply.disposition === "replay")) {
            return { success: true };
          }
          if (reply.success !== false) return { success: false, error: "question_answer_unconfirmed" };
          return { success: false, error: typeof reply.error === "string" && REFUSALS.has(reply.error)
            ? reply.error : "question_answer_refused" };
        });
      } catch {
        // A dropped connection after the write is not proof of non-delivery. Never replay it.
        return sent ? { success: false, error: "question_answer_unconfirmed" } : unavailable();
      }
    },
  };
}
