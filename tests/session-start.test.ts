import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { WebSocketClient } from "../public/websocket-client.js";

test.each([false, true])("cold selection reads no full arrays, recent lifecycle: %s", async recent => {
  const root = await mkdtemp(join(tmpdir(), "tau-cold-"));
  const file = join(root, "cold.jsonl");
  const records = [
    { type: "session", id: "cold", cwd: root },
    { type: "custom", id: "wait", customType: "session-lifecycle",
      data: { sessionId: "cold", state: "waiting_human" } },
    ...(recent ? [] : [{ type: "custom", id: "pad", data: "x".repeat(70_000) }]),
    { type: "message", id: "start", message: { role: "user", content: "instruction" } },
    ...Array.from({ length: 120 }, (_, i) => ({ type: "message", id: `reply-${i}`,
      message: { role: "assistant", content: [] } })),
    { type: "custom", id: "other", customType: "session-lifecycle",
      data: { sessionId: "other", state: "done" } },
  ];
  await writeFile(file, records.map(entry => JSON.stringify(entry)).join("\n") + "\n");
  const host = spawn(process.execPath, [join(import.meta.dir, "fixtures/mirror-host.mjs"), file], {
    env: { ...process.env, HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root,
      PI_CODING_AGENT_SESSION_DIR: root, TAU_DISABLED: "0", TAU_HOST: "127.0.0.1", TAU_MIRROR_PORT: "0",
      TAU_GATEWAY_PIPE: "", TAU_GATEWAY_TOKEN: "", TAU_GATEWAY_PID: "", TAU_WORKER_NONCE: "",
      OMO_SENPI_TASK_RPC_CHILD: "", PI_SUBAGENT_CHILD: "", QA_ASYNC_SESSION_READS: "1", QA_FOLDED_HISTORY: "1" },
    stdio: ["pipe", "pipe", "inherit"], timeout: 12000,
  });
  const lines = createInterface({ input: host.stdout });
  const signal = AbortSignal.timeout(8000);
  const output = async (prefix: string) => {
    for (;;) {
      const [line] = await once(lines, "line", { signal });
      if (typeof line === "string" && line.startsWith(prefix)) return line.slice(prefix.length);
    }
  };
  let client: WebSocketClient | undefined;
  try {
    const port = await output("QA_READY ");
    client = new WebSocketClient(`ws://127.0.0.1:${port}/ws`);
    const ready = once(client, "stateUpdate", { signal });
    client.connect();
    await ready;
    const snapshot = await client.selectSession(file, { view: "conversation-v1" });
    expect(snapshot.waitingForInput).toBe(true);
    expect(snapshot.entries).toHaveLength(80);
    expect(snapshot.history.before).toBeString();
    expect(snapshot.conversation.sets[0].instruction.entry.id).toBe("start");
    const update = once(client, "sessionStatus", { signal });
    host.stdin.write(JSON.stringify({ type: "qa_events", events: [
      { type: "agent_settled", lifecycle: { state: "done" } },
    ] }) + "\n");
    const [status] = await update;
    expect(status.detail.waitingForInput).toBe(false);
    const counts = output("QA_HISTORY ");
    host.stdin.write('{"type":"qa_history_counts"}\n');
    expect(await counts).toBe(`0 ${recent ? 0 : records.length - 1}`);
  } finally {
    client?.disconnect();
    lines.close();
    if (host.exitCode === null && host.signalCode === null) {
      const closed = once(host, "close");
      host.stdin.end();
      await closed;
    }
    await rm(root, { recursive: true, force: true });
  }
}, 15000);

for (const marker of ["OMO_SENPI_TASK_RPC_CHILD", "PI_SUBAGENT_CHILD"]) {
  test(`${marker} skips session persistence and mirror registration`, async () => {
    const root = await mkdtemp(join(tmpdir(), "tau-child-"));
    try {
      const file = join(root, "child.jsonl");
      await writeFile(file, JSON.stringify({ type: "session", id: "child", cwd: root }) + "\n");
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures/mirror-host.mjs"), file], {
        env: {
          ...process.env, HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root,
          PI_CODING_AGENT_SESSION_DIR: root, TAU_DISABLED: "0", TAU_HOST: "127.0.0.1", TAU_MIRROR_PORT: "0",
          TAU_GATEWAY_PIPE: "", TAU_GATEWAY_TOKEN: "", TAU_GATEWAY_PID: "", TAU_WORKER_NONCE: "",
          OMO_SENPI_TASK_RPC_CHILD: "", PI_SUBAGENT_CHILD: "", [marker]: "1", QA_START_PROBE: "1",
        },
        stdin: "pipe", stdout: "pipe", stderr: "inherit", timeout: 5000,
      });
      const output = await new Response(child.stdout).text();
      expect(output).not.toContain("QA_PERSIST_HEADER");
      expect(output).toContain("QA_LOCAL false");
      expect(await child.exited).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);
}
