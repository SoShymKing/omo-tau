import { createHash } from "node:crypto";
import { promises as fs, type BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";

type RecordValue = Record<string, unknown>;
const object = (value: unknown): value is RecordValue =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function userInputTimestamp(entry: RecordValue): number | undefined {
  if (entry.type !== "message" || !object(entry.message) || entry.message.role !== "user") return;
  for (const value of [entry.message.timestamp, entry.timestamp]) {
    const time = typeof value === "number" ? new Date(value).getTime()
      : typeof value === "string" && value.trim() ? Date.parse(value) : NaN;
    if (Number.isFinite(time)) return time;
  }
}

// Mutable only while folding a private range. Never retain the header or a message body.
type Summary = {
  id?: string;
  timestamp?: string | number;
  cwd?: string;
  name?: string;
  firstMessage?: string;
  lastUserInputAt?: number;
  lines: number;
  users: number;
  answered: boolean;
  teamMember?: boolean;
};

function consume(state: Summary, line: string) {
  if (!line.trim()) return;
  state.lines++;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  if (!object(entry)) return;
  if (entry.type === "session") {
    state.id = typeof entry.id === "string" ? entry.id : undefined;
    state.cwd = typeof entry.cwd === "string" ? entry.cwd : undefined;
    state.timestamp = typeof entry.timestamp === "string" || typeof entry.timestamp === "number"
      ? entry.timestamp : undefined;
  } else if (entry.type === "session_info") {
    state.name = typeof entry.name === "string" ? entry.name.trim() : undefined;
  } else if (entry.type === "custom" && entry.customType === "work-custody" && object(entry.data)) {
    // OMO team members have root sessions. Ignore custody inherited from another session.
    if (state.id && entry.data.sessionId === state.id && entry.data.source === "senpi-task-member") {
      state.teamMember = true;
    }
  } else if (entry.type === "message" && object(entry.message)) {
    if (entry.message.role === "assistant") state.answered = true;
    if (entry.message.role !== "user") return;
    state.users++;
    const time = userInputTimestamp(entry);
    if (time !== undefined) state.lastUserInputAt = Math.max(state.lastUserInputAt ?? time, time);
    if (state.firstMessage) return;
    const content = entry.message.content;
    const block: unknown = Array.isArray(content) ? content.find(item => object(item) && item.type === "text") : null;
    const text = object(block) ? block.text : content;
    if (typeof text === "string") state.firstMessage = text.substring(0, 120);
  }
}

function visible(state: Summary, live: boolean) {
  if (!state.id || state.teamMember) return;
  if (!live && state.users <= 1 && state.lines <= 8 && !(state.users && state.answered)) return;
  return {
    id: state.id, timestamp: state.timestamp || "", cwd: state.cwd || null,
    name: state.name || null, firstMessage: state.firstMessage ?? null, lastUserInputAt: state.lastUserInputAt,
  };
}

const BLOCK = 64 * 1024;
const SAMPLE = 512;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
type Checkpoint = {
  readonly offset: number;
  readonly complete: Summary;
  readonly displayed: Summary;
  readonly head: string;
  readonly tail: string;
};

async function sample(file: FileHandle, position: number) {
  const bytes = Buffer.allocUnsafe(SAMPLE);
  const { bytesRead } = await file.read(bytes, 0, SAMPLE, position);
  if (bytesRead !== SAMPLE) throw new Error("Session changed during listing");
  return digest(bytes);
}

// A final record without a newline is visible when valid, but must be decoded again
// after growth: the previous EOF could have split even a single UTF-8 character.
async function scan(file: FileHandle, end: number, previous?: Checkpoint): Promise<Checkpoint> {
  const complete: Summary = previous ? { ...previous.complete } : { users: 0, lines: 0, answered: false };
  let offset = previous?.offset ?? 0;
  let position = offset;
  let head = previous?.head ?? "";
  let tail = "";
  let pending: Buffer[] = [];
  while (position < end) {
    const length = end - position <= BLOCK + SAMPLE ? end - position : BLOCK;
    const chunk = Buffer.allocUnsafe(length);
    const { bytesRead } = await file.read(chunk, 0, length, position);
    if (bytesRead !== length) throw new Error("Session changed during listing");
    if (position === 0) head = digest(chunk.subarray(0, SAMPLE));
    if (position + length === end && length >= Math.min(SAMPLE, end)) tail = digest(chunk.subarray(-SAMPLE));
    let start = 0;
    for (let i = chunk.indexOf(10); i >= 0; i = chunk.indexOf(10, start)) {
      const part = chunk.subarray(start, i);
      consume(complete, (pending.length ? Buffer.concat([...pending, part]) : part).toString("utf8"));
      pending = [];
      start = i + 1;
      offset = position + start;
    }
    if (start < length) pending.push(chunk.subarray(start));
    position += length;
  }
  const displayed = pending.length ? { ...complete } : complete;
  if (pending.length) consume(displayed, Buffer.concat(pending).toString("utf8"));
  if (!tail && end >= SAMPLE) tail = await sample(file, end - SAMPLE);
  return { offset, complete, displayed, head, tail };
}

type Cached = { readonly version: BigIntStats; readonly checkpoint: Checkpoint };
function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}
function unchanged(a: BigIntStats, b: BigIntStats) {
  return sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// OMO appends records. Check the old boundaries as well as file identity
// before reusing a prefix, since a rewrite can also grow a file in place.
async function resume(file: FileHandle, version: BigIntStats, prior?: Cached) {
  if (!prior || !sameFile(prior.version, version) || version.size <= prior.version.size ||
      prior.version.size < BigInt(SAMPLE) || prior.checkpoint.offset === 0) return;
  if (await sample(file, 0) !== prior.checkpoint.head ||
      await sample(file, Number(prior.version.size) - SAMPLE) !== prior.checkpoint.tail) return;
  return prior.checkpoint;
}

async function refresh(path: string, prior?: Cached): Promise<Cached | undefined> {
  const file = await fs.open(path, "r");
  try {
    const version = await file.stat({ bigint: true });
    if (!version.isFile()) return;
    const checkpoint = await scan(file, Number(version.size), await resume(file, version, prior));
    const current = await fs.stat(path, { bigint: true });
    if (!sameFile(version, current) || current.size < version.size ||
        (current.size === version.size && !unchanged(version, current))) return;
    return { version, checkpoint };
  } finally {
    await file.close();
  }
}

// One gateway owns the index. Re-enumeration evicts removed paths; concurrent
// clients share the file read but compute visibility from their own live set.
export class SessionListIndex {
  private readonly saved = new Map<string, Cached>();
  private readonly reading = new Map<string, Promise<Cached | undefined>>();

  retain(paths: ReadonlySet<string>) {
    for (const path of this.saved.keys()) if (!paths.has(path)) this.saved.delete(path);
    for (const path of this.reading.keys()) if (!paths.has(path)) this.reading.delete(path);
  }

  async lookup(path: string, live: boolean) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const version = await fs.stat(path, { bigint: true });
      if (!version.isFile()) return;
      const prior = this.saved.get(path);
      if (prior && unchanged(prior.version, version)) return this.row(prior, live);
      const pending = this.reading.get(path);
      if (pending) {
        const result = await pending;
        if (result && unchanged(result.version, version)) return this.row(result, live);
        continue;
      }
      const work = refresh(path, prior);
      this.reading.set(path, work);
      try {
        const result = await work;
        if (this.reading.get(path) !== work) return;
        if (!result) continue;
        this.saved.set(path, result);
        return this.row(result, live);
      } finally {
        if (this.reading.get(path) === work) this.reading.delete(path);
      }
    }
  }

  private row(cached: Cached, live: boolean) {
    const metadata = visible(cached.checkpoint.displayed, live);
    if (!metadata) return;
    return { ...metadata, mtime: Number(cached.version.mtimeNs) / 1e6 };
  }
}
