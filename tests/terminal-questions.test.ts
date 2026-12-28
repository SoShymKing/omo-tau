import { afterEach, expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import { terminalQuestions } from "../extensions/terminal-questions";

type RecordData = Record<string, unknown>;
const windows = process.platform === "win32";
const sessionId = "durable-session";
const input = { requestId: "question-1", answers: { q: { selected: ["a"] } }, comment: "한글", cancelled: false };
const current = () => true;
const cleanup: (() => Promise<unknown>)[] = [];
const hash = (data: string | Buffer, length: number) => createHash("sha256").update(data).digest("hex").slice(0, length);

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture(options: {
  registered?: boolean;
  placement?: "primary" | "fallback" | "outside";
  endpoint?: RecordData;
  session?: RecordData;
  host?: RecordData;
  protocol?: RecordData;
  row?: RecordData;
  answer?: "success" | "refuse" | "private-error" | "no-ack" | "close" | "wrong-ack";
  legacy?: boolean;
  invalidSecret?: boolean;
  onList?: () => void;
} = {}) {
  const base = !windows && Buffer.byteLength(tmpdir()) > 50 ? "/tmp" : tmpdir();
  const root = await mkdtemp(join(base, "tau-tui-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const agentDir = options.placement === "fallback" ? join(root, "long-".repeat(18)) : root;
  const file = join(root, "current.jsonl");
  const instanceId = randomUUID();
  const processStartTime = "test-process-start";
  const secret = randomBytes(32);
  const directory = options.placement === "outside" ? join(root, "elsewhere")
    : options.placement === "fallback" ? join(base, `senpi-rpc-${hash(agentDir, 8)}`) : join(agentDir, "rpc", "tui");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (options.placement === "fallback") cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const socket = join(directory, `t-${hash(instanceId, 16)}.sock`);
  const canonical = windows ? win32.normalize(socket).toLowerCase() : join(await realpath(dirname(socket)), basename(socket));
  const address = windows
    ? `\\\\.\\pipe\\senpi-rpc-${hash(Buffer.concat([Buffer.from(canonical), secret]), 32)}` : socket;
  await writeFile(`${socket}.secret`, options.invalidSecret ? randomBytes(32) : secret, { mode: 0o600 });
  await writeFile(file, "", { mode: 0o600 });

  const registrations = join(agentDir, "rpc-host-daemon", hash(canonical, 16));
  const writeRecord = (path: string, value: RecordData) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
  const publish = async () => {
    const generation = join(registrations, "generations", instanceId);
    await mkdir(generation, { recursive: true, mode: 0o700 });
    await writeRecord(join(generation, "host.pid"), {
      socket, pid: process.pid, processStartTime, instance_id: instanceId, generation: 0, ...options.host,
    });
    await writeRecord(join(registrations, "host.pid"), {
      layout: 2, instance_id: instanceId, generation_dir: join("generations", instanceId),
      writer: { pid: process.pid, startTime: processStartTime },
    });
    await writeRecord(join(registrations, "endpoint.json"), {
      layout: 2, registry_version: 1, endpoint_kind: "tui", socket, ...options.endpoint,
    });
    await writeRecord(join(registrations, "tui-session.json"), {
      id: sessionId, path: file, pid: process.pid, processStartTime, ...options.session,
    });
  };

  const sockets = new Set<Socket>();
  const requests: RecordData[] = [];
  let connections = 0;
  const server: Server = createServer(peer => {
    connections++;
    sockets.add(peer);
    peer.on("error", () => peer.destroy());
    peer.on("close", () => sockets.delete(peer));
    let authenticated = false;
    let buffer = Buffer.alloc(0);
    peer.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!authenticated) {
        if (buffer.length < 32) return;
        if (!buffer.subarray(0, 32).equals(secret)) return peer.destroy();
        authenticated = true;
        buffer = buffer.subarray(32);
      }
      let index: number;
      while ((index = buffer.indexOf(10)) >= 0) {
        const request: RecordData = JSON.parse(buffer.subarray(0, index).toString("utf8"));
        buffer = buffer.subarray(index + 1);
        requests.push(request);
        const reply = { type: "response", id: request.id, command: request.type, success: true };
        const send = (result: RecordData) => peer.write(`${JSON.stringify({ ...reply, ...result })}\n`);
        switch (request.type) {
          case "get_protocol_info": {
            const record = JSON.stringify({ ...reply, data: {
              protocolVersion: 1, mode: "tui", endpoint_kind: "tui", instanceId, generation: 0,
              capabilities: options.legacy ? ["tui_control"] : ["tui_control", "ui_answer_ledger"],
              ...options.protocol,
            } });
            peer.write(`{"type":"session_control_event","kind":"state"}\n${record.slice(0, 15)}`);
            peer.write(`${record.slice(15)}\n`);
            break;
          }
          case "list_sessions":
            options.onList?.();
            send({ data: { sessions: [{
              sessionId, sessionPath: file, kind: "interactive", surface: "tui", ...options.row,
            }] } });
            break;
          case "extension_ui_response":
            if (options.answer === "close") peer.destroy();
            else if (options.answer === "refuse") send({ success: false, error: "question_incomplete" });
            else if (options.answer === "private-error") send({ success: false, error: `failed at ${socket}` });
            else if (options.answer === "wrong-ack") {
              send({ id: "unrelated", disposition: "applied" });
              peer.end();
            } else if (options.answer !== "no-ack") {
              peer.end(`${JSON.stringify(options.legacy ? reply : { ...reply, disposition: "applied" })}\n`);
            }
            break;
        }
      }
    });
  });
  server.listen(address);
  await once(server, "listening");
  cleanup.push(async () => {
    for (const peer of sockets) peer.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  if (!windows) await chmod(socket, 0o600);
  if (options.registered !== false) await publish();
  return {
    get: () => terminalQuestions(agentDir, sessionId, file),
    publish, requests, answers: () => requests.filter(request => request.type === "extension_ui_response"),
    connections: () => connections, sockets,
  };
}

test("authenticates, checks live identity, and honors the named receipt before reporting success", async () => {
  const terminal = await fixture();
  expect(await (await terminal.get())?.respond(input, current)).toEqual({ success: true });
  expect(terminal.requests.map(request => request.type)).toEqual([
    "get_protocol_info", "list_sessions", "extension_ui_response",
  ]);
  expect(terminal.answers()).toEqual([{
    type: "extension_ui_response", uiRequestId: input.requestId, id: expect.any(String),
    answerId: expect.any(String), answers: input.answers, comment: input.comment, cancelled: false,
  }]);
  expect(terminal.connections()).toBe(1);
});

test("older terminals receive cancellation without a named receipt", async () => {
  const terminal = await fixture({ legacy: true });
  expect(await (await terminal.get())?.respond({ ...input, cancelled: true, answers: undefined }, current))
    .toEqual({ success: true });
  expect(terminal.answers()).toHaveLength(1);
  expect(terminal.answers()[0]).toMatchObject({ uiRequestId: input.requestId, cancelled: true });
  expect(terminal.answers()[0]).not.toHaveProperty("answerId");
});

test("forwards only recognized refusal codes", async () => {
  const known = await fixture({ answer: "refuse" });
  expect(await (await known.get())?.respond(input, current))
    .toEqual({ success: false, error: "question_incomplete" });
  const unknown = await fixture({ answer: "private-error" });
  expect(await (await unknown.get())?.respond(input, current))
    .toEqual({ success: false, error: "question_answer_refused" });
});

test.each([
  ["PID", { session: { pid: process.pid + 1 } }],
  ["durable ID", { session: { id: "other" } }],
  ["file", { session: { path: "other" } }],
  ["generation owner", { host: { pid: process.pid + 1 } }],
  ["endpoint kind", { endpoint: { endpoint_kind: "rpc_host" } }],
  ["non-private path", { placement: "outside" as const }],
] as const)("never contacts a registry entry with the wrong %s", async (_label, options) => {
  const terminal = await fixture(options);
  expect(await terminal.get()).toBeNull();
  expect(terminal.connections()).toBe(0);
});

test.each([
  ["instance ID", { protocol: { instanceId: randomUUID() } }],
  ["mode", { protocol: { mode: "host" } }],
  ["session ID", { row: { sessionId: "other" } }],
  ["session path", { row: { sessionPath: join(tmpdir(), "other.jsonl") } }],
  ["authentication secret", { invalidSecret: true }],
] as const)("withholds private answers when the serving %s is wrong", async (_label, options) => {
  const terminal = await fixture(options);
  expect(await (await terminal.get())?.respond(input, current))
    .toEqual({ success: false, error: "question_control_unavailable" });
  expect(terminal.answers()).toEqual([]);
});

test("checks current ownership after the live identity probe, immediately before the answer", async () => {
  let valid = true;
  const terminal = await fixture({ onList: () => { valid = false; } });
  expect(await (await terminal.get())?.respond(input, () => valid)).toEqual({ success: false, error: "stale_epoch" });
  expect(terminal.requests.map(request => request.type)).toEqual(["get_protocol_info", "list_sessions"]);
});

test.each(["close", "no-ack", "wrong-ack"] as const)("never replays an answer after %s", async answer => {
  const terminal = await fixture({ answer });
  expect(await (await terminal.get())?.respond(input, current))
    .toEqual({ success: false, error: "question_answer_unconfirmed" });
  expect(terminal.answers()).toHaveLength(1);
  expect(terminal.connections()).toBe(1);
});

test("retries late registration without opening a socket per question event", async () => {
  const terminal = await fixture({ registered: false });
  const first = terminal.get();
  const second = terminal.get();
  await new Promise(resolve => setTimeout(resolve, 30));
  await terminal.publish();
  const [firstControl, secondControl] = await Promise.all([first, second]);
  expect(firstControl).not.toBeNull();
  expect(secondControl).not.toBeNull();
  expect(terminal.connections()).toBe(0);
  expect(await firstControl?.respond(input, current)).toEqual({ success: true });
});

test.skipIf(windows)("accepts the private POSIX temp fallback keyed by the agent directory", async () => {
  const terminal = await fixture({ placement: "fallback" });
  expect(await (await terminal.get())?.respond(input, current)).toEqual({ success: true });
});
