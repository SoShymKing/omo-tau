import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const root = await mkdtemp(join(tmpdir(), "tau-list-"));
const directory = join(root, "sessions", "project");
const target = join(directory, "sample.jsonl");
const gateway = join(directory, "gateway.jsonl");
const title = (name: string) => JSON.stringify({ type: "session_info", name });
const user = (timestamp: number) => JSON.stringify({ type: "message",
  message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp } });
const header = (id: string) => JSON.stringify({ type: "session", id, cwd: root });
const answered = (id: string, name: string) => [header(id), user(10), user(5), title(name)].join("\r\n");

async function start() {
  await mkdir(directory, { recursive: true });
  await writeFile(gateway, header("live") + "\n");
  return spawn(process.execPath, [join(import.meta.dir, "fixtures/mirror-host.mjs"), gateway], {
    env: { ...process.env, HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root,
      PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"), QA_LIST_FILE: target,
      TAU_HOST: "127.0.0.1", TAU_MIRROR_PORT: "0", TAU_DISABLED: "0", TAU_USER: "", TAU_PASS: "",
      TAU_GATEWAY_PIPE: "", TAU_GATEWAY_TOKEN: "", TAU_GATEWAY_PID: "", TAU_WORKER_NONCE: "",
      PI_SUBAGENT_CHILD: "", OMO_SENPI_TASK_RPC_CHILD: "" },
    stdio: ["pipe", "pipe", "inherit"],
  });
}
let host: Awaited<ReturnType<typeof start>>;
let lines: ReturnType<typeof createInterface>;
let base: string;
async function value(prefix: string) {
  const signal = AbortSignal.timeout(5000);
  for (;;) {
    const [line] = await once(lines, "line", { signal });
    if (typeof line === "string" && line.startsWith(prefix)) return Number(line.slice(prefix.length));
  }
}
beforeAll(async () => {
  host = await start();
  lines = createInterface({ input: host.stdout });
  base = `http://127.0.0.1:${await value("QA_READY ")}`;
});
afterAll(async () => {
  lines?.close();
  if (host && host.exitCode === null && host.signalCode === null) {
    const closed = once(host, "close");
    host.stdin.end();
    await closed;
  }
  await rm(root, { recursive: true, force: true });
});
function bytes() {
  const count = value("QA_LIST_BYTES ");
  host.stdin.write('{"type":"qa_list_bytes"}\n');
  return count;
}
async function list() {
  const response = await fetch(`${base}/api/sessions`);
  expect(response.status).toBe(200);
  const { projects } = await response.json();
  const sessions: { id: string; file: string; name: string | null }[] = projects[0].sessions;
  expect(sessions.some(row => row.id === "live")).toBe(true);
  return sessions.find(row => row.file === "sample.jsonl");
}

test("cold and appended list reads are shared; unchanged files consume no body bytes", async () => {
  const large = [answered("large", "old"), JSON.stringify({ type: "custom", data: "x".repeat(512 * 1024) }), ""].join("\n");
  await writeFile(target, large);
  await bytes();
  const cold = await Promise.all([list(), list(), list()]);
  expect(cold[0]).toMatchObject({ name: "old", lastUserInputAt: 10, firstMessage: "hello" });
  expect(cold[1]).toEqual(cold[0]);
  expect(await bytes()).toBe(Buffer.byteLength(large));
  expect(await list()).toEqual(cold[0]);
  expect(await bytes()).toBe(0);

  const delta = [title("new"), user(50), user(20), ""].join("\n");
  await appendFile(target, delta);
  for (const result of await Promise.all([list(), list(), list()])) {
    expect(result).toMatchObject({ name: "new", lastUserInputAt: 50 });
  }
  const read = await bytes();
  expect(read).toBeGreaterThanOrEqual(Buffer.byteLength(delta));
  expect(read).toBeLessThan(Buffer.byteLength(delta) + 8192);
  expect((await list())?.name).toBe("new");
  expect(await bytes()).toBe(0);
});

test("only a team's own member custody hides a saved chat, including after a cached read", async () => {
  const custody = (sessionId: string, source: string) => JSON.stringify({
    type: "custom", customType: "work-custody", data: { sessionId, source, kind: "background" },
  });
  const member = custody("chat", "senpi-task-member");
  const quoted = JSON.stringify({ type: "message", message: { role: "user", content: member } });
  await writeFile(target, [
    answered("chat", "ordinary"), quoted, custody("chat", "monitor"),
    custody("other", "senpi-task-member"), "",
  ].join("\n"));
  expect(await list()).toMatchObject({ id: "chat", name: "ordinary" });

  await appendFile(target, member + "\n");
  expect(await list()).toBeUndefined();
  await appendFile(target, title("finished") + "\n");
  expect(await list()).toBeUndefined();

  await writeFile(target, answered("replacement", "ordinary"));
  expect(await list()).toMatchObject({ id: "replacement" });
});

test("an unfinished UTF-8 title resumes without counting one user message twice", async () => {
  const padding = JSON.stringify({ type: "custom", data: "x".repeat(4096) });
  await writeFile(target, [header("partial"), padding, user(1)].join("\n"));
  expect(await list()).toBeUndefined();
  await appendFile(target, "\r\n" + title("old"));
  expect(await list()).toBeUndefined();
  const tail = Buffer.from("\n" + user(2) + "\n" + title("한글"));
  const cut = tail.indexOf("한") + 1;
  await appendFile(target, tail.subarray(0, cut));
  expect(await list()).toMatchObject({ name: "old", lastUserInputAt: 2 });
  await bytes();
  await appendFile(target, tail.subarray(cut));
  expect(await list()).toMatchObject({ name: "한글", lastUserInputAt: 2 });
  expect(await bytes()).toBeLessThan(2048);
});

test("replacement, same-size edits, growing rewrites, truncation and deletion discard stale metadata", async () => {
  const padding = JSON.stringify({ type: "custom", data: "x".repeat(4096) }) + "\n";
  await writeFile(target, answered("one", "A") + "\n" + padding);
  expect((await list())?.name).toBe("A");
  const modified = (await stat(target)).mtime;
  await writeFile(target + ".new", answered("two", "B") + "\n" + padding);
  await utimes(target + ".new", modified, modified);
  await rename(target + ".new", target);
  expect(await list()).toMatchObject({ id: "two", name: "B" });
  await writeFile(target, answered("two", "C") + "\n" + padding);
  expect((await list())?.name).toBe("C");
  await writeFile(target, answered("three", "D") + "\n" + padding + user(4));
  expect(await list()).toMatchObject({ id: "three", name: "D" });
  await writeFile(target, header("hidden"));
  expect(await list()).toBeUndefined();
  await rm(target);
  expect(await list()).toBeUndefined();
  await writeFile(target, answered("reborn", "fresh"));
  expect(await list()).toMatchObject({ id: "reborn", name: "fresh" });
});
