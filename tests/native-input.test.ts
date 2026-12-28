import { afterEach, expect, spyOn, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { NativeInput } from "../extensions/native-input";

const children: ChildProcess[] = [];
function launch(mode = "legacy") {
  const child = spawn(process.execPath, [path.join(import.meta.dir, "fixtures/native-input.mjs"), mode], {
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  return new NativeInput(child);
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = once(child, "exit", { signal: AbortSignal.timeout(5000) });
    child.stdin?.end();
    await exited;
  }
});

test("native responses retain browser correlation without forwarding Tau routing fields", async () => {
  // Given a real RPC child that also emits oversized native events.
  const input = launch();
  // When concurrent browser commands are admitted through its native stdin.
  const responses = await Promise.all(["prompt", "steer", "follow_up"].map((type, index) =>
    input.send({ type, id: `browser-${index}`, sessionId: "tau-route", epoch: "tau-epoch", message: "한글 request" })));
  // Then each response correlates to its caller and contains native-only input.
  expect(responses.map(response => ({ id: response.id, data: response.data }))).toEqual(
    ["prompt", "steer", "follow_up"].map((type, index) => ({
      id: `browser-${index}`,
      data: { type, id: expect.any(String), message: "한글 request" },
    })),
  );
});

test("older workers receive the original prompt without unsupported origin metadata", async () => {
  const input = launch();
  const result = await input.send({ type: "prompt", message: "ulw check", origin: "person" });
  expect(result.data).toEqual({ type: "prompt", message: "ulw check", id: expect.any(String) });
});

test("native admission failures remain visible to the browser", async () => {
  // Given a real RPC child that refuses this command.
  const input = launch();
  // When native input returns its refusal.
  const response = await input.send({ type: "prompt", id: "refused", message: "reject" });
  // Then success is not forged by the extension bridge.
  expect({ id: response.id, success: response.success }).toEqual({ id: "refused", success: false });
});

test("nested type fields cannot hide a native response whose envelope type comes later", async () => {
  // Given a child whose reply starts with nested data and exits after flushing it.
  const input = launch();
  // When JSON envelope fields arrive in a different valid order.
  const response = await input.send({ type: "prompt", id: "nested", message: "nested-first" });
  // Then the response is admitted before process close, not discarded as an event.
  expect(response).toEqual({
    data: { type: "nested-prompt" }, type: "response", id: "nested", success: true,
  });
});

test("pending admission fails when the native child exits", async () => {
  // Given a real RPC child that exits before replying.
  const input = launch();
  // When admission loses its process, then its promise rejects rather than hanging.
  await expect(input.send({ type: "prompt", message: "exit" })).rejects.toThrow("Native input process closed");
});

test("native admission survives the former timeout while preflight compaction is pending", async () => {
  // Given a real child holding its response until compaction is explicitly released.
  const input = launch();
  const child = children.at(-1);
  if (!child?.stderr || !child.stdin) throw new Error("Missing native child pipes");
  const compacting = once(child.stderr, "data", { signal: AbortSignal.timeout(5000) });
  const schedule = globalThis.setTimeout;
  const deadlines: (() => void)[] = [];
  const timers: ReturnType<typeof setTimeout>[] = [];
  const clock = spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
    const timer = schedule(callback, delay, ...args);
    if (delay === 30000) {
      deadlines.push(() => callback(...args));
      timers.push(timer);
    }
    return timer;
  });
  const response = input.send({ type: "prompt", id: "long-compaction", message: "compact" })
    .then(value => value, error => error);
  clock.mockRestore();
  await compacting;

  // When every old admission deadline elapses before the child's actual response.
  for (const expire of deadlines) expire();
  for (const timer of timers) clearTimeout(timer);
  child.stdin.write(JSON.stringify({ type: "qa_release" }) + "\n");

  // Then only the native response settles admission, retaining browser identity.
  expect(await response).toMatchObject({ type: "response", id: "long-compaction", success: true });
});

type QuestionState = Parameters<Parameters<NativeInput["watchQuestions"]>[0]>[0];
const questionFrame = (id: string, requestId: string) => ({
  type: "extension_ui_request",
  id,
  method: "question",
  requestId,
  toolCallId: "call",
  waitForAnswer: true,
  questions: [{ id: "q1", header: "Pick", question: "Which?", options: [{ label: "One" }], multiSelect: false }],
  timeout: 120000,
  askedAtMs: 1000,
  deadlineAtMs: 121000,
  remainingMs: 120000,
});
const emitFrames = (input: NativeInput, ...frames: Record<string, unknown>[]) =>
  input.send({ type: "qa_emit", frames });
const answerFrames = async (input: NativeInput) => {
  const { data } = await input.send({ type: "qa_requests" });
  if (!Array.isArray(data)) throw new Error("Missing fixture request log");
  return data.filter(frame => frame.type === "extension_ui_response");
};
function captureControlTimeout(index = 1) {
  const schedule = globalThis.setTimeout;
  const expiration = Promise.withResolvers<() => void>();
  let controls = 0;
  const clock = spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
    const timer = schedule(callback, delay, ...args);
    if (delay === 5000 && ++controls === index) expiration.resolve(() => { clearTimeout(timer); callback(...args); });
    return timer;
  });
  return { expiration: expiration.promise, restore: () => clock.mockRestore() };
}

test("question negotiation preserves launch capabilities and shares person-input registration", async () => {
  const key = "SENPI_RPC_CLIENT_CAPABILITIES";
  const previous = process.env[key];
  process.env[key] = "extension_events, extension_events";
  try {
    const input = launch("classic");
    const states: QuestionState[] = [];
    input.watchQuestions(state => states.push(state));
    expect(states).toEqual([{ supported: false, pendingQuestions: [] }]);
    const result = await input.send({ type: "prompt", message: "hello", origin: "person" });
    expect(result.data).toMatchObject({ origin: "person" });
    await emitFrames(input, questionFrame("native-id", "request"));
    expect(states.at(-1)).toMatchObject({
      supported: true, pendingQuestions: [{ requestId: "request", questions: questionFrame("", "").questions }],
    });
    expect(states.at(-1)?.pendingQuestions[0]).not.toHaveProperty("id");
    const { data } = await input.send({ type: "qa_requests" });
    expect(data).toEqual([
      { type: "get_protocol_info", id: expect.any(String) },
      { type: "set_client_info", id: expect.any(String), width: 80,
        capabilities: ["extension_events", "question", "person_inputs"] },
      { type: "get_state", id: expect.any(String) },
    ]);
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

test("a worker with only person_inputs still forwards person origin without declaring question", async () => {
  const input = launch("person");
  const states: QuestionState[] = [];
  input.watchQuestions(state => states.push(state));
  const result = await input.send({ type: "steer", origin: "person" });
  expect(result.data).toMatchObject({ origin: "person" });
  expect(states).toEqual([{ supported: false, pendingQuestions: [] }]);
  expect(await input.answerQuestion({ id: "unsupported", requestId: "missing" })).toEqual({
    type: "response", command: "answer_question", id: "unsupported", success: false, error: "question_control_unsupported",
  });
  const { data } = await input.send({ type: "qa_requests" });
  expect(data).toContainEqual({ type: "set_client_info", id: expect.any(String), width: 80,
    capabilities: expect.not.arrayContaining(["question"]) });
});

test("a worker that ignores capability discovery still receives ordinary input", async () => {
  const input = launch("silent-legacy");
  const clock = captureControlTimeout();
  const result = input.send({ type: "prompt", origin: "person", message: "legacy" });
  const expire = await clock.expiration;
  clock.restore();
  expire();
  expect((await result).data).toEqual({ type: "prompt", id: expect.any(String), message: "legacy" });
});

test("a worker that ignores capability registration still receives ordinary input", async () => {
  const input = launch("classic");
  await input.send({ type: "qa_hold_client_info" });
  const clock = captureControlTimeout(2);
  const result = input.send({ type: "follow_up", origin: "person", message: "fallback" });
  const expire = await clock.expiration;
  clock.restore();
  expire();
  expect((await result).data).toEqual({ type: "follow_up", id: expect.any(String), message: "fallback" });
});

test("browser state reads expose logical question IDs but not native answer handles", async () => {
  const input = launch("classic");
  await input.send({ type: "qa_snapshot", questions: [questionFrame("native-id", "request")],
    answeredUiRequests: [{ uiRequestId: "native-other", answerId: "native-answer" }] });
  const response = await input.send({ type: "get_state" });
  expect(response.data).toMatchObject({ pendingQuestions: [{ requestId: "request" }] });
  expect(JSON.stringify(response)).not.toContain("native-");
});

test("snapshots restore missed questions but retain newer requests, deadline updates, and settlements", async () => {
  const input = launch("classic");
  const stderr = children.at(-1)?.stderr;
  if (!stderr) throw new Error("Missing native child stderr");
  const held = once(stderr, "data", { signal: AbortSignal.timeout(2000) });
  const ignored = { ...questionFrame("native-confirm", "confirm"), method: "confirm" };
  await input.send({ type: "qa_snapshot", questions: [
    questionFrame("native-recovered", "recovered"), questionFrame("native-closed", "closed"), ignored,
  ] });
  await input.send({ type: "qa_hold_state" });
  const states: QuestionState[] = [];
  input.watchQuestions(state => states.push(state));
  await held;
  await emitFrames(input, ignored, questionFrame("native-live", "live"),
    { type: "question_updated", id: "native-recovered", deadlineAtMs: 250000, remainingMs: 999 },
    { type: "question_resolved", id: "native-closed", requestId: "closed", outcome: "timed_out" });
  await input.send({ type: "qa_release_state" });
  expect(states.at(-1)).toMatchObject({
    supported: true,
    outcome: "timed_out",
    pendingQuestions: [
      { requestId: "recovered", deadlineAtMs: 250000, remainingMs: 999 },
      { requestId: "live" },
    ],
  });

  await emitFrames(input, { type: "question_updated", id: "native-live", deadlineAtMs: 888, remainingMs: 11 });
  expect(states.at(-1)?.pendingQuestions[1]).toMatchObject({ requestId: "live", deadlineAtMs: 888, remainingMs: 11 });
});

test("re-registration replaces the listener and supersedes earlier refreshes", async () => {
  const input = launch("classic");
  const stderr = children.at(-1)?.stderr;
  if (!stderr) throw new Error("Missing native child stderr");
  const held = once(stderr, "data", { signal: AbortSignal.timeout(2000) });
  await emitFrames(input, questionFrame("native-live", "live"));
  await input.send({ type: "qa_hold_state" });
  const first: QuestionState[] = [];
  input.watchQuestions(state => first.push(state));
  expect(first[0]).toMatchObject({ supported: true, pendingQuestions: [{ requestId: "live" }] });
  await held;

  // A disconnected listener missed the worker's replacement question.
  await input.send({ type: "qa_snapshot", questions: [questionFrame("native-new", "new")] });
  const second: QuestionState[] = [];
  const fresh = Promise.withResolvers<void>();
  const oldCount = first.length;
  input.watchQuestions(state => {
    second.push(state);
    if (state.pendingQuestions.some(question => question.requestId === "new")) fresh.resolve();
  });
  expect(second[0]).toEqual(first.at(-1));
  await fresh.promise;
  await input.send({ type: "qa_release_state" });
  expect(first).toHaveLength(oldCount);
  expect(second).toHaveLength(2);
  expect(second.at(-1)?.pendingQuestions).toMatchObject([{ requestId: "new" }]);
});

test("a different conversation on the same pipe cannot inherit or answer old requests", async () => {
  const input = launch("classic");
  await input.send({ type: "qa_refuse_state" });
  input.watchQuestions(() => {}, "first.jsonl");
  await emitFrames(input, questionFrame("private-frame", "old-question"));
  const states: QuestionState[] = [];
  input.watchQuestions(state => states.push(state), "replacement.jsonl");
  expect(states[0].pendingQuestions).toEqual([]);
  expect(await input.answerQuestion({ requestId: "old-question", cancelled: true }))
    .toMatchObject({ success: false, error: "unknown_request" });
  expect(await answerFrames(input)).toHaveLength(0);
});

test("answers target only the tracked native question and keep Tau correlation", async () => {
  const input = launch("classic");
  await input.send({ type: "qa_refuse_state" });
  const states: QuestionState[] = [];
  input.watchQuestions(state => states.push(state));
  await emitFrames(input, { ...questionFrame("native-other", "other"), method: "select" },
    questionFrame("native-real", "request"));
  const invalid = await input.answerQuestion({ id: "invalid", requestId: "native-real", cancelled: true });
  expect(invalid).toEqual({
    type: "response", command: "answer_question", id: "invalid", success: false, error: "unknown_request",
  });
  const answers = { q1: { selected: ["One"] } };
  const result = await input.answerQuestion({
    type: "answer_question", id: "browser", requestId: "request", uiRequestId: "native-other", answerId: "injected",
    sessionId: "tau", epoch: "epoch", answers, comment: "my note", cancelled: false, confirmed: true,
  });
  expect(result).toEqual({ type: "response", command: "answer_question", id: "browser", success: true });
  expect(states.at(-1)).toEqual({ supported: true, pendingQuestions: [], outcome: "comment-submitted" });
  const frames = await answerFrames(input);
  expect(frames).toEqual([{
    type: "extension_ui_response", id: expect.any(String), uiRequestId: "native-real",
    answerId: expect.any(String), answers, comment: "my note",
  }]);
  expect(frames[0].id).not.toBe("browser");
  expect(frames[0].id).not.toBe("native-real");
  expect(frames[0].answerId).not.toBe("injected");
  expect(await input.answerQuestion({ id: "late", requestId: "request", cancelled: true }))
    .toMatchObject({ success: false, error: "unknown_request" });
  expect(await answerFrames(input)).toEqual(frames);
});

test("an unledgered worker gets only cancellation and a refusal leaves the question live", async () => {
  const input = launch("unledgered");
  await emitFrames(input, questionFrame("native-id", "request"));
  await input.send({ type: "qa_answer_behavior", behavior: "refused" });
  const command = { id: 1, requestId: "request", answers: {}, comment: "ignored", cancelled: true };
  expect(await input.answerQuestion(command)).toEqual({
    type: "response", command: "answer_question", id: 1, success: false, error: "question_incomplete",
  });
  await input.send({ type: "qa_answer_behavior", behavior: "default" });
  expect(await input.answerQuestion({ ...command, id: 2 })).toMatchObject({ id: 2, success: true });
  const frames = await answerFrames(input);
  expect(frames).toEqual([1, 2].map(() => ({
    type: "extension_ui_response", id: expect.any(String), uiRequestId: "native-id", cancelled: true,
  })));
  expect(frames[0].id).not.toBe(frames[1].id);
});

test("a terminal native refusal retires a stale question without replaying the answer", async () => {
  const input = launch("classic");
  await emitFrames(input, questionFrame("native-id", "request"));
  await input.send({ type: "qa_answer_behavior", behavior: "lost-race" });
  const command = { id: "race", requestId: "request", cancelled: true };
  expect(await input.answerQuestion(command)).toMatchObject({ success: false, error: "unknown_extension_ui_request" });
  expect(await input.answerQuestion({ ...command, id: "late" })).toMatchObject({ success: false, error: "unknown_request" });
  expect(await answerFrames(input)).toHaveLength(1);
});

test("negotiation cannot retarget an in-flight command to a replacement native question", async () => {
  const input = launch("classic");
  await emitFrames(input, questionFrame("native-old", "request"));
  // The fixture emits both events before handling capability discovery.
  const replacement = emitFrames(input,
    { type: "question_resolved", id: "native-old", requestId: "request", outcome: "timed_out" },
    questionFrame("native-new", "request"));
  const command = { id: "browser", requestId: "request", cancelled: true };
  const answer = input.answerQuestion(command);
  await replacement;
  expect(await answer).toMatchObject({ success: false, error: "unknown_request" });
  expect(await answerFrames(input)).toEqual([]);
  expect(await input.answerQuestion({ ...command, id: "fresh" })).toMatchObject({ success: true });
  expect(await answerFrames(input)).toMatchObject([{ uiRequestId: "native-new" }]);
});

test("an epoch that changes during negotiation refuses the answer before writing it", async () => {
  const input = launch("classic");
  const stderr = children.at(-1)?.stderr;
  if (!stderr) throw new Error("Missing native child stderr");
  const held = once(stderr, "data", { signal: AbortSignal.timeout(2000) });
  await emitFrames(input, questionFrame("native-id", "request"));
  await input.send({ type: "qa_hold_client_info" });
  let current = true;
  const command = { id: "browser", requestId: "request", cancelled: true };
  const answer = input.answerQuestion(command, () => current);
  await held;
  current = false;
  await input.send({ type: "qa_release_client_info" });

  expect(await answer).toEqual({
    type: "response", command: "answer_question", id: "browser", success: false, error: "stale_epoch",
  });
  expect(await answerFrames(input)).toEqual([]);
  expect(await input.answerQuestion({ ...command, id: "current" }, () => true)).toMatchObject({ success: true });
});

test("an unanswered native response times out without replay or a second in-flight answer", async () => {
  const input = launch("classic");
  await emitFrames(input, questionFrame("native-id", "request"));
  await input.send({ type: "prompt", origin: "person", message: "register first" });
  await input.send({ type: "qa_answer_behavior", behavior: "silent" });
  const clock = captureControlTimeout();
  const command = { id: "first", requestId: "request", cancelled: true };
  const first = input.answerQuestion(command);
  const expire = await clock.expiration;
  clock.restore();
  expect(await input.answerQuestion({ ...command, id: "second" })).toMatchObject({
    id: "second", success: false, error: "answer_in_progress",
  });
  expect(await answerFrames(input)).toHaveLength(1);
  expire();
  expect(await first).toMatchObject({
    id: "first", success: false, error: "Native input response timed out",
  });
  expect(await answerFrames(input)).toHaveLength(1);
});

test("closing the worker fails a pending answer and clears the listener state", async () => {
  const input = launch("classic");
  const states: QuestionState[] = [];
  await emitFrames(input, questionFrame("native-id", "request"));
  input.watchQuestions(state => states.push(state));
  await input.send({ type: "qa_answer_behavior", behavior: "exit" });
  expect(await input.answerQuestion({ id: "close", requestId: "request", cancelled: true })).toEqual({
    type: "response", command: "answer_question", id: "close", success: false, error: "Native input process closed",
  });
  expect(states.at(-1)).toEqual({ supported: false, pendingQuestions: [] });
});
