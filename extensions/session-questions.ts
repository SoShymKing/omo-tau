type Message = Record<string, unknown>;
type Item = { id: string; options: readonly { label: string }[]; multiSelect?: boolean };
export type Question = Message & { requestId: string; questions: readonly Item[] };

function record(value: unknown): value is Message {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isQuestion(value: unknown): value is Question {
  return record(value) && typeof value.requestId === "string" && !!value.requestId &&
    Array.isArray(value.questions) && value.questions.length > 0 &&
    value.questions.every(item => record(item) && typeof item.id === "string" && !!item.id &&
      Array.isArray(item.options) && item.options.every(option => record(option) && typeof option.label === "string"));
}

// Validate against the owner's live choices. RPC transports can be more
// permissive than the form, and browser commands are not trusted.
export function answerRefusal(pending: readonly Question[], command: Message): string | undefined {
  if (typeof command.requestId !== "string" || !command.requestId ||
      (command.cancelled !== undefined && typeof command.cancelled !== "boolean")) return "invalid_response";
  const question = pending.find(item => item.requestId === command.requestId);
  if (!question) return "unknown_request";
  if (command.cancelled === true) return;
  if (!record(command.answers) || (command.comment !== undefined && typeof command.comment !== "string")) {
    return "invalid_response";
  }
  let complete = typeof command.comment === "string" && !!command.comment.trim();
  for (const [id, answer] of Object.entries(command.answers)) {
    const item = question.questions.find(choice => choice.id === id);
    if (!item || !record(answer) || !Array.isArray(answer.selected) ||
        Object.keys(answer).some(key => key !== "selected" && key !== "text") ||
        (answer.text !== undefined && typeof answer.text !== "string")) return "invalid_response";
    const options = item.options;
    if ((!item.multiSelect && answer.selected.length > 1) ||
        new Set(answer.selected).size !== answer.selected.length ||
        answer.selected.some(label => !options.some(option => option.label === label))) return "invalid_response";
    if (answer.selected.length || (typeof answer.text === "string" && answer.text.trim())) complete = true;
  }
  return complete ? undefined : "question_incomplete";
}

// Some TUI hosts keep the blocking overlay outside the control endpoint's
// pending registry. Only a definite negative acknowledgement permits the
// optional local responder. A lost reply is never a reason to send again.
type AnswerResult = { success: boolean; error?: string };

export function terminalResult(
  result: AnswerResult | undefined,
  context: unknown,
  input: Message & { requestId: string },
): AnswerResult {
  if (!result) return { success: false, error: "question_control_unsupported" };
  if (result.success || (result.error !== "unknown_request" && result.error !== "unknown_extension_ui_request")) {
    return result;
  }
  const control = record(context) ? context.questions : undefined;
  if (record(control) && typeof control.getPending === "function" && typeof control.respond === "function") {
    const pending: unknown = control.getPending();
    if (Array.isArray(pending) && pending.some(item => isQuestion(item) && item.waitForAnswer === true &&
        item.requestId === input.requestId)) {
      const response: unknown = control.respond(input);
      if (record(response) && response.success === true) return { success: true };
      return { success: false, error: "question_answer_refused" };
    }
  }
  return { success: false, error: "Answer this question in the terminal." };
}
