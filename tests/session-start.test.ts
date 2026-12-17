import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
