import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import * as path from "node:path";
import { HISTORY_PAGE_BYTES, parseLine } from "./session-history";
import { canonicalSession, objectValue } from "./tool-details";

type ImageRequest = { dir: string; file: string; offset: number; name: string };

export function generatedImageRequest(params: URLSearchParams): ImageRequest | undefined {
  const allowed = new Set(["dir", "file", "offset", "name", "download"]);
  for (const key of params.keys()) if (!allowed.delete(key)) return;
  if (params.has("download") && params.get("download") !== "1") return;
  const dir = params.get("dir");
  const file = params.get("file");
  const offset = params.get("offset");
  const name = params.get("name");
  const invalidSegment = /[\\/:*?"<>|\x00-\x1f]|[. ]$/;
  if (!dir || invalidSegment.test(dir) || !file || invalidSegment.test(file) || path.extname(file) !== ".jsonl" ||
      !offset || !/^[1-9]\d*$/.test(offset) || !Number.isSafeInteger(Number(offset)) ||
      !name || !/^ig_[A-Za-z0-9_-]+\.(png|jpeg|jpg|webp)$/.test(name)) return;
  return { dir, file, offset: Number(offset), name };
}

// Read forward from just one known record boundary. Never parse a truncated prefix.
async function readRecord(file: FileHandle, size: number, offset: number, limit: number) {
  const buffer = Buffer.allocUnsafe(Math.min(size - offset, limit));
  let used = 0;
  while (used < buffer.length) {
    const { bytesRead } = await file.read(buffer, used, Math.min(16384, buffer.length - used), offset + used);
    if (!bytesRead) return;
    const newline = buffer.subarray(0, used + bytesRead).indexOf(10, used);
    if (newline >= 0) return parseLine(buffer.toString("utf8", 0, newline));
    used += bytesRead;
  }
  if (offset + used === size) return parseLine(buffer.toString("utf8"));
}

function ownsImage(entry: unknown, name: string) {
  if (!objectValue(entry) || entry.type !== "message" || !objectValue(entry.message) ||
      entry.message.role !== "assistant" || !Array.isArray(entry.message.content)) return false;
  const marker = /^Generated image: generated-images[\\/]([^\r\n]+)(?:\r?\nRevised prompt: .+)?$/s;
  return entry.message.content.some(block => objectValue(block) && block.type === "text" &&
    typeof block.text === "string" && marker.exec(block.text)?.[1] === name);
}

async function savedWorkspace(root: string, { dir, file, offset, name }: ImageRequest) {
  const project = path.join(root, dir);
  if (!(await lstat(project)).isDirectory()) return;
  const target = path.join(project, file);
  const original = await lstat(target);
  if (!original.isFile()) return;
  const session = await canonicalSession(target, root);
  const handle = await open(session, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== original.dev || stat.ino !== original.ino || offset >= stat.size) return;
    const boundary = Buffer.alloc(1);
    await handle.read(boundary, 0, 1, offset - 1);
    if (boundary[0] !== 10) return;
    const header = await readRecord(handle, stat.size, 0, 65536);
    if (!objectValue(header) || header.type !== "session" || typeof header.cwd !== "string") return;
    const entry = await readRecord(handle, stat.size, offset, HISTORY_PAGE_BYTES);
    if (ownsImage(entry, name)) return header.cwd;
  } finally {
    await handle.close();
  }
}

function localAbsolute(value: string) {
  return path.isAbsolute(value) && !value.includes("\0") && !/^[\\/]{2}/.test(value) &&
    (process.platform !== "win32" || /^[A-Za-z]:[\\/]/.test(value));
}

export async function resolveGeneratedImage(root: string, request: ImageRequest) {
  const workspace = await savedWorkspace(root, request);
  if (!workspace || !localAbsolute(workspace)) return;
  const cwd = await realpath(workspace);
  if (!localAbsolute(cwd)) return;
  const directory = path.join(cwd, "generated-images");
  if (!(await lstat(directory)).isDirectory()) return;
  const filePath = path.join(directory, request.name);
  const stat = await lstat(filePath);
  if (!stat.isFile() || path.relative(filePath, await realpath(filePath))) return;
  return { filePath, stat };
}
