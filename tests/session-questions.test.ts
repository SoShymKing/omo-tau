import { expect, test } from "bun:test";
import { answerRefusal, terminalResult } from "../extensions/session-questions";
import { StateManager } from "../public/state.js";

const question = {
  requestId: "sample", waitForAnswer: true,
  questions: [{ id: "q", options: [{ label: "One" }, { label: "Two" }] }],
};

test("a late terminal question enables only the current session and preserves drafts across refusal", () => {
  const state = new StateManager();
  const route = { sessionId: "session", sessionFile: "file", epoch: "current" };
  state.selectSession(route.sessionFile, route.sessionId);
  state.replaceQuestions({ ...route, pendingQuestions: [], questionControl: { supported: false } });
  const event = { type: "question_opened", question };
  expect(state.applyQuestionEvent({ ...route, epoch: "old" }, event)).toBe(false);
  expect(state.getSession().questionControl.supported).toBe(false);
  expect(state.applyQuestionEvent(route, event)).toBe(true);
  state.setQuestionDraft(route.sessionFile, question.requestId, { comment: "keep" });
  const command = state.beginQuestionSubmission(route.sessionFile, question.requestId, { ...route, id: "submit" });
  expect(command).toMatchObject({ comment: "keep", requestId: "sample" });
  state.failQuestionSubmission(command, "question_answer_unconfirmed");
  expect(state.getSession().questions.get("sample")).toMatchObject({ status: "failed", draft: { comment: "keep" } });
});

test("only a definite missing overlay and matching live owner can use the local responder", () => {
  let calls = 0;
  const context = { questions: { getPending: () => [question], respond: () => { calls++; return { success: true }; } } };
  const input = { requestId: question.requestId, answers: {}, comment: "yes" };
  const missing = { success: false, error: "unknown_extension_ui_request" };
  for (const error of ["question_answer_unconfirmed", "already_answered", "invalid_response", "stale_epoch"]) {
    expect(terminalResult({ success: false, error }, context, input)).toEqual({ success: false, error });
  }
  expect(terminalResult(missing, context, { ...input, requestId: "other" }).success).toBe(false);
  expect(terminalResult(missing, {}, input)).toEqual({ success: false, error: "Answer this question in the terminal." });
  expect(terminalResult({ success: true }, context, input).success).toBe(true);
  expect(calls).toBe(0);
  expect(terminalResult(missing, context, input).success).toBe(true);
  expect(calls).toBe(1);
});

test("single choice, multiple choice, typed and comment answers obey the live question", () => {
  const check = (selected: string[], text?: string) => ({ requestId: "sample", answers: { q: { selected, text } } });
  const multiple = { ...question, questions: [{ ...question.questions[0], multiSelect: true }] };
  expect(answerRefusal([question], check(["One", "Two"]))).toBe("invalid_response");
  expect(answerRefusal([multiple], check(["One", "Two"]))).toBeUndefined();
  expect(answerRefusal([multiple], check(["One", "One"]))).toBe("invalid_response");
  expect(answerRefusal([question], check([], "other"))).toBeUndefined();
  expect(answerRefusal([question], check([], " "))).toBe("question_incomplete");
  expect(answerRefusal([question], { requestId: "sample", answers: {}, comment: "note" })).toBeUndefined();
  expect(answerRefusal([question], { requestId: "sample", cancelled: true })).toBeUndefined();
});
