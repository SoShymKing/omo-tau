import { isQuestion, type Question } from "./session-questions";

type Message = Record<string, unknown>;
export type QuestionState = {
  supported: boolean;
  pendingQuestions: readonly Question[];
  outcome?: string;
};
type Deadline = { deadlineAtMs: number; remainingMs: number };
type QuestionChanges = Map<string, { question?: Question | null; deadline?: Deadline }>;

function readQuestion(frame: unknown): [string, Question] | undefined {
  if (!isQuestion(frame) || frame.type !== "extension_ui_request" || frame.method !== "question" ||
      typeof frame.id !== "string" || !frame.id) return;
  const { requestId, toolCallId, waitForAnswer, questions, timeout, askedAtMs, deadlineAtMs, remainingMs } = frame;
  return [frame.id, { requestId, toolCallId, waitForAnswer, questions, timeout, askedAtMs, deadlineAtMs, remainingMs }];
}

function questionEntries(frames: unknown[]) {
  return frames.flatMap(frame => {
    const entry = readQuestion(frame);
    return entry ? [entry] : [];
  });
}

export function publicQuestionState(state: Message): Message {
  // Browser state must use Tau request IDs, never the native reply handles or ledger.
  const data = { ...state };
  delete data.answeredUiRequests;
  if (Array.isArray(data.pendingQuestions)) data.pendingQuestions = questionEntries(data.pendingQuestions).map(([, question]) => question);
  return data;
}

/** Tracks live questions by their private native UI request IDs. */
export class WorkerQuestions {
  private pending = new Map<string, Question>();
  private changes?: QuestionChanges;
  private listener?: (state: QuestionState) => void;
  private sessionFile?: string;
  private watchRevision = 0;
  private enabled = false;
  private outcome?: string;
  private closed = false;

  constructor(
    private readonly negotiate: () => Promise<unknown>,
    private readonly getState: () => Promise<Message>,
  ) {}

  get supported() {
    return this.enabled;
  }

  enable() {
    if (this.closed || this.enabled) return;
    this.enabled = true;
    this.publish();
  }

  close() {
    this.closed = true;
    const changed = this.enabled || this.pending.size > 0;
    this.pending.clear();
    this.changes = undefined;
    this.enabled = false;
    this.outcome = undefined;
    if (changed) this.publish();
  }

  watch(callback: (state: QuestionState) => void, sessionFile?: string): void {
    // A launcher can stay alive across a conversation replacement. Never
    // publish its old request handles on the new registration.
    if (this.sessionFile && this.sessionFile !== sessionFile) {
      this.pending.clear();
      this.outcome = undefined;
    }
    this.sessionFile = sessionFile;
    this.listener = callback;
    const revision = ++this.watchRevision;
    this.changes = undefined;
    this.publish();
    if (this.closed) return;
    const refresh = () => {
      if (revision === this.watchRevision && !this.closed) void this.refresh();
    };
    void this.negotiate().then(refresh, refresh);
  }

  receive(frame: Message) {
    if (this.closed || typeof frame.id !== "string" || !frame.id) return;
    const id = frame.id;
    if (frame.type === "extension_ui_request") {
      const entry = readQuestion(frame);
      if (!entry) return;
      const [, question] = entry;
      this.pending.set(id, question);
      this.changes?.set(id, { question });
      this.enabled = true;
      this.outcome = undefined;
    } else if (frame.type === "question_updated") {
      if (typeof frame.deadlineAtMs !== "number" || typeof frame.remainingMs !== "number") return;
      const deadline = { deadlineAtMs: frame.deadlineAtMs, remainingMs: frame.remainingMs };
      this.changes?.set(id, { ...this.changes.get(id), deadline });
      const question = this.pending.get(id);
      if (!question) return;
      this.pending.set(id, { ...question, ...deadline });
    } else if (frame.type === "question_resolved") {
      if (typeof frame.requestId !== "string" || typeof frame.outcome !== "string") return;
      if (!this.forget(id) && !this.enabled) return;
      this.outcome = frame.outcome;
    } else return;
    this.publish();
  }

  liveId(requestId: unknown): string | undefined {
    const matches = [...this.pending].filter(([, question]) => question.requestId === requestId);
    return matches.length === 1 ? matches[0][0] : undefined;
  }

  retire(id: string) {
    if (this.forget(id)) this.publish();
  }

  private forget(id: string) {
    this.changes?.set(id, { question: null });
    return this.pending.delete(id);
  }

  private publish() {
    this.listener?.({
      supported: this.enabled,
      pendingQuestions: structuredClone([...this.pending.values()]),
      ...(this.outcome === undefined ? {} : { outcome: this.outcome }),
    });
  }

  private async refresh() {
    const changes: QuestionChanges = this.changes = new Map();
    try {
      const state = await this.getState();
      if (this.changes !== changes || state.success !== true ||
          typeof state.data !== "object" || state.data === null || !("pendingQuestions" in state.data) ||
          !Array.isArray(state.data.pendingQuestions)) return;
      if (this.sessionFile && "sessionFile" in state.data && state.data.sessionFile !== this.sessionFile) return;
      const questions = new Map(questionEntries(state.data.pendingQuestions));
      // A delayed snapshot is authoritative only for requests untouched by newer frames.
      for (const [id, { question, deadline }] of changes) {
        const current = question === undefined ? questions.get(id) : question;
        if (current) questions.set(id, { ...current, ...deadline });
        else questions.delete(id);
      }
      this.pending = questions;
      this.enabled ||= questions.size > 0;
      this.publish();
    } catch {
      // Older hosts may not answer state reads. Live question events still apply.
    } finally {
      if (this.changes === changes) this.changes = undefined;
    }
  }
}
