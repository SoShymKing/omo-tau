// TAU_TEST_OMO=<installed executable> bun tests/actual-host-models.mjs
import assert from "node:assert/strict";
import { withModelHost } from "./fixtures/model-host.mjs";

await withModelHost(async ({ base }) => {
  async function request(route, body) {
    const response = await fetch(`${base}/api/${route}`, {
      ...(body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(40000),
    });
    const result = await response.json();
    assert.ok(response.ok, result.error);
    return result;
  }

  async function rpc(sessionId, type, args) {
    const result = await request("rpc", { sessionId, type, ...args });
    assert.equal(result.success, true, result.error);
    return result.data;
  }

  const [host] = (await request("instances")).sessions;
  async function cycle(expected) {
    for (const level of expected) {
      const result = await rpc(host.sessionId, "cycle_thinking_level");
      assert.equal(result.level, level);
      assert.equal((await rpc(host.sessionId, "get_state")).thinkingLevel, level);
    }
  }

  await cycle(["xhigh", "max", "low", "medium", "high"]);
  await rpc(host.sessionId, "set_model", { provider: "tau-qa", modelId: "sparse" });
  await rpc(host.sessionId, "set_thinking_level", { level: "high" });
  await cycle(["max", "high"]);
  console.log("PASS: inferred levels, wraparound and sparse model switch");
});
