import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

type Row = Record<string, unknown>;
type Layout = { key: string; lengths: number[] };
const object = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

// The gateway's session UUID changes on restart. Use the normalized file key,
// not the UUID, and keep both the prompt and the path out of the sidecar.
export function pasteFile(directory: string, fileKey: string) {
  return join(directory, `${digest(fileKey)}.jsonl`);
}

export function pasteLayout(text: unknown, lengths: unknown): Layout | undefined {
  if (typeof text !== "string" || !Array.isArray(lengths) || !lengths.length) return;
  let end = text.length;
  for (let i = lengths.length - 1; i >= 0; i--) {
    const length = lengths[i];
    if (!Number.isSafeInteger(length) || length < 1000 || length > end) return;
    const start = end - length;
    if (start === 0 && i === 0) break;
    if (start <= 2 || text.slice(start - 2, start) !== "\n\n") return;
    end = start - 2;
  }
  return { key: digest(text), lengths };
}

export async function savePaste(directory: string, fileKey: string, layout: Layout) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(pasteFile(directory, fileKey), JSON.stringify(layout) + "\n", { flag: "a", mode: 0o600 });
}

function userText(message: Row) {
  if (message.role !== "user") return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.filter(block => block?.type === "text").map(block => block.text).join("\n");
}

export function livePaste(frame: Row, layouts: Map<string, number[]>) {
  const event = frame.event;
  if (!object(event) || event.type !== "message_start" || !object(event.message)) return frame;
  const text = userText(event.message);
  const lengths = text.length >= 1000 && layouts.get(digest(text));
  return lengths ? { ...frame, event: { ...event, message: { ...event.message, pasteLengths: lengths } } } : frame;
}

// Annotate only outgoing copies. The host records must still match their
// original byte offsets, including instructions preceding a partial page.
export async function pastePage(page: Row, file: string) {
  if (!Array.isArray(page.entries)) return page;
  const conversation = object(page.conversation) ? page.conversation : undefined;
  const sets = Array.isArray(conversation?.sets) ? conversation.sets : [];
  const keys = new Map<Row, string>();
  function collect(entry: unknown) {
    if (!object(entry) || !object(entry.message)) return;
    const text = userText(entry.message);
    if (text.length >= 1000) keys.set(entry, digest(text));
  }
  page.entries.forEach(collect);
  for (const set of sets) collect(set.instruction?.entry);
  if (!keys.size) return page;

  const layouts = new Map<string, number[]>();
  let data: string;
  try { data = await readFile(file, "utf8"); }
  catch { return page; }
  for (const line of data.split("\n")) {
    if (!line) continue;
    try {
      const record: unknown = JSON.parse(line);
      if (object(record) && typeof record.key === "string" && Array.isArray(record.lengths) &&
          record.lengths.every(n => Number.isSafeInteger(n) && n >= 1000)) {
        layouts.set(record.key, record.lengths);
      }
    } catch { /* A partial record must not hide the rest of the history. */ }
  }
  function decorate(entry: unknown) {
    if (!object(entry) || !object(entry.message)) return entry;
    const key = keys.get(entry);
    const pasteLengths = key && layouts.get(key);
    return pasteLengths ? { ...entry, message: { ...entry.message, pasteLengths } } : entry;
  }
  return { ...page, entries: page.entries.map(decorate),
    ...(conversation ? { conversation: { ...conversation, sets: sets.map(set => set.instruction
      ? { ...set, instruction: { ...set.instruction, entry: decorate(set.instruction.entry) } } : set) } } : {}) };
}
