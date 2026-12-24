import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

// Use only local model metadata. No credentials or inference requests are needed.
const models = [
  { id: "gpt-6.3-astra", reasoning: true },
  { id: "saved", reasoning: true },
  { id: "sparse", reasoning: true, thinkingLevelMap: {
    off: null, minimal: null, low: null, medium: null, high: "high", xhigh: null, max: "max",
  } },
];

function seedConversation(directory, cwd) {
  const timestamp = new Date().toISOString();
  const sessionFile = join(directory, "saved.jsonl");
  const selection = { provider: "tau-qa", modelId: "saved" };
  const entries = [
    { type: "session", version: 3, id: randomUUID(), cwd },
    { type: "model_change", id: "a0000001", parentId: null, ...selection },
    { type: "thinking_level_change", id: "a0000002", parentId: "a0000001", ...selection, thinkingLevel: "medium" },
    { type: "message", id: "a0000003", parentId: "a0000002",
      message: { role: "user", content: "Saved conversation", timestamp: Date.now() } },
  ];
  writeFileSync(sessionFile, entries.map(entry => JSON.stringify({ ...entry, timestamp })).join("\n") + "\n");
  return sessionFile;
}

function waitForPort(directory, signal) {
  return new Promise((resolvePort, reject) => {
    function check() {
      for (const name of readdirSync(directory)) {
        if (!/^\d+\.json$/.test(name)) continue;
        try {
          const { port } = JSON.parse(readFileSync(join(directory, name), "utf8"));
          if (port) {
            watcher.close();
            resolvePort(port);
            return;
          }
        } catch (error) {
          if (!(error instanceof SyntaxError)) reject(error);
        }
      }
    }
    const watcher = watch(directory, { signal }, check);
    watcher.on("error", reject);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    check();
  });
}

export async function withModelHost(check) {
  const exe = process.env.TAU_TEST_OMO;
  if (!exe) throw new Error("Set TAU_TEST_OMO to the installed OMO executable");
  const root = mkdtempSync(join(tmpdir(), "tau-model-"));
  const home = join(root, "home");
  const agent = join(home, ".omo", "agent");
  const sessions = join(agent, "sessions");
  const workspace = join(root, "workspace");
  const instances = join(home, ".omo", "tau-instances");
  const runtimes = join(home, ".omo", "binary-runtime");
  const alias = join(runtimes, basename(dirname(exe)));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|WINDIR|ComSpec|PATH|NODE_COMPILE_CACHE|BUN_RUNTIME_TRANSPILER_CACHE_PATH)$/i.test(key)));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    TMP: root, TEMP: root, TMPDIR: root, JITI_CACHE_DIR: join(root, "jiti"),
    OMO_CODING_AGENT_DIR: agent, SENPI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_DIR: agent,
    PI_CODING_AGENT_SESSION_DIR: sessions, TAU_HOST: "127.0.0.1", TAU_MIRROR_PORT: "0",
    TAU_STATIC_DIR: resolve(import.meta.dir, "../../public"), TAU_PROJECTS_DIR: workspace,
  });
  let linked = false;
  try {
    for (const directory of [sessions, instances, runtimes, workspace]) mkdirSync(directory, { recursive: true });
    symlinkSync(dirname(exe), alias, "junction");
    linked = true;
    writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: {
      "tau-qa": { baseUrl: "http://127.0.0.1:1", api: "openai-responses", apiKey: "unused", models },
    } }));
    writeFileSync(join(agent, "settings.json"), JSON.stringify({
      defaultProvider: "tau-qa", defaultModel: "sparse", defaultThinkingLevel: "max",
    }));
    const gateway = spawn(exe, ["--mode", "rpc", "--no-extensions", "--no-skills",
      "--provider", "tau-qa", "--model", "gpt-6.3-astra", "--thinking", "high",
      "--session-dir", sessions, "--session", join(sessions, "gateway.jsonl"),
      "-e", resolve(import.meta.dir, "../../extensions/mirror-server.ts")],
    { cwd: workspace, env, windowsHide: true, stdio: ["pipe", "ignore", "inherit"] });
    const closed = once(gateway, "close");
    const signal = AbortSignal.timeout(30000);
    try {
      const port = await Promise.race([waitForPort(instances, signal), closed.then(() => {
        throw new Error("OMO closed before registering Tau");
      })]);
      const sessionFile = seedConversation(sessions, workspace);
      await check({ base: `http://127.0.0.1:${port}`, workspace, sessionFile });
    } finally {
      gateway.stdin.end();
      await closed;
    }
  } finally {
    if (linked) unlinkSync(alias);
    rmSync(root, { recursive: true, force: true });
  }
}
