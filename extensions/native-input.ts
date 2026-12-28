import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { publicQuestionState, WorkerQuestions, type QuestionState } from "./worker-questions";

type Message = Record<string, unknown>;
function isMessage(value: unknown): value is Message {
  return typeof value === "object" && value !== null;
}
type Pending = {
  readonly resolve: (message: Message) => void;
  readonly reject: (error: Error) => void;
};
const CONTROL_TIMEOUT_MS = 5000;

class ControlTimeoutError extends Error {
  constructor() { super("Native input response timed out"); }
}

/** Sends human input over native RPC; extension sends deliberately suppress host titles. */
export class NativeInput {
  private readonly pending = new Map<string, Pending>();
  private negotiation?: Promise<{ personInputs: boolean; answerLedger: boolean }>;
  private readonly questions = new WorkerQuestions(
    () => this.negotiate(),
    () => this.write({ type: "get_state" }, CONTROL_TIMEOUT_MS),
  );
  private readonly answering = new Set<string>();
  private closed?: Error;
  private compacting = false;
  private receipts: { readonly count: number; readonly lastReceivedAt: number } | undefined;

  constructor(private readonly child: ChildProcess, private readonly onCompactionUpdate?: () => void) {
    if (!child.stdout || !child.stdin) throw new Error("Native input requires RPC pipes");
    let line = "";
    let discard = false;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      let offset = 0;
      while (offset < chunk.length) {
        const end = chunk.indexOf("\n", offset);
        if (!discard) {
          line += chunk.slice(offset, end < 0 ? undefined : end);
          const type = line.match(/^\s*\{\s*"type"\s*:\s*"([^"]+)"/)?.[1];
          const method = type === "extension_ui_request"
            ? line.match(/^\s*\{\s*"type"\s*:\s*"extension_ui_request"\s*,\s*(?:"id"\s*:\s*"[^"\\]*"\s*,\s*)?"method"\s*:\s*"([^"\\]+)"/)?.[1]
            : undefined;
          const first = line.trimStart()[0];
          // Drop unrelated payloads at the header, including potentially large
          // compaction results and widgets. Headers need not be in this order.
          if ((first && first !== "{") || (method && method !== "question") ||
              (type && type !== "response" && type !== "compaction_progress" &&
              type !== "extension_ui_request" && type !== "question_resolved" && type !== "question_updated")) {
            if (type === "compaction_start" || type === "compaction_end") this.compactionEvent(type);
            line = "";
            discard = true;
          }
        }
        if (end < 0) break;
        if (line.trim()) this.receive(line);
        line = "";
        discard = false;
        offset = end + 1;
      }
    });
    child.once("close", () => this.fail(new Error("Native input process closed")));
    child.once("error", error => this.fail(error));
    child.stdin.on("error", error => this.fail(error));
  }

  get compactionStats() {
    return this.receipts;
  }

  private compactionEvent(type: unknown, delta?: unknown) {
    if (type === "compaction_start" || type === "compaction_end") {
      this.compacting = type === "compaction_start";
      if (this.receipts) {
        this.receipts = undefined;
        // Back-to-back compactions can look continuously active to the host sampler.
        this.onCompactionUpdate?.();
      }
    } else if (type === "compaction_progress" && this.compacting && typeof delta === "string" && delta.length) {
      // A delta is one stream update, not one token. `text` can be a timeout notice.
      this.receipts = { count: (this.receipts?.count ?? 0) + 1, lastReceivedAt: Date.now() };
      this.onCompactionUpdate?.();
    }
  }

  private receive(line: string) {
    let message: unknown;
    try { message = JSON.parse(line); }
    catch (error: unknown) {
      if (error instanceof SyntaxError) return; // Extensions can also log to stdout.
      throw error;
    }
    if (!isMessage(message)) return;
    if (message.type === "extension_ui_request" || message.type === "question_updated" ||
        message.type === "question_resolved") return this.questions.receive(message);
    if (message.type !== "response") return this.compactionEvent(message.type, message.delta);
    if (typeof message.id !== "string") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    pending.resolve(message);
  }

  private fail(error: Error) {
    if (this.closed) return;
    this.closed = error;
    for (const request of this.pending.values()) {
      request.reject(error);
    }
    this.pending.clear();
    this.questions.close();
  }

  private negotiate() {
    return this.negotiation ??= this.declareCapabilities();
  }

  private async declareCapabilities() {
    const info = await this.write({ type: "get_protocol_info" }, CONTROL_TIMEOUT_MS).catch(error => {
      if (this.closed) throw error;
      // Legacy workers can silently ignore unrecognized commands.
      return undefined;
    });
    if (info?.success !== true || !isMessage(info.data) || !Array.isArray(info.data.capabilities) ||
        this.closed) return { personInputs: false, answerLedger: false };
    const advertised = info.data.capabilities;
    const personInputs = advertised.includes("person_inputs");
    const answerLedger = advertised.includes("ui_answer_ledger");
    const question = advertised.includes("question") || this.questions.supported;
    if (personInputs || question) {
      // Classic stdio replaces, rather than extends, the launch capability set.
      const inherited = (process.env.SENPI_RPC_CLIENT_CAPABILITIES ?? "").split(",").map(name => name.trim()).filter(Boolean);
      const capabilities = [...new Set([...inherited, ...(question ? ["question"] : []),
        ...(personInputs ? ["person_inputs"] : [])])];
      const response = await this.write({ type: "set_client_info", width: 80, capabilities }, CONTROL_TIMEOUT_MS)
        .catch(error => {
          if (!(error instanceof ControlTimeoutError)) throw error;
        });
      // Without an acknowledgement, send ordinary input without origin rather
      // than assuming the worker authorized person_inputs.
      if (!response) return { personInputs: false, answerLedger };
      if (!response.success) throw new Error(String(response.error ?? "Could not register browser input"));
      if (question) this.questions.enable();
    }
    return { personInputs, answerLedger };
  }

  watchQuestions(callback: (state: QuestionState) => void, sessionFile?: string): void {
    this.questions.watch(callback, sessionFile);
  }

  async answerQuestion(command: Message, current: () => boolean = () => true): Promise<Message> {
    const reply = (success: boolean, error?: string): Message => ({
      type: "response", command: "answer_question", id: command.id, success,
      ...(error === undefined ? {} : { error }),
    });
    try {
      const uiRequestId = this.questions.liveId(command.requestId);
      const { answerLedger } = await this.negotiate();
      if (!current()) return reply(false, "stale_epoch");
      if (this.closed) return reply(false, this.closed.message);
      if (!this.questions.supported) return reply(false, "question_control_unsupported");
      // Negotiation may outlast this request. Never retarget an answer to a replacement.
      if (!uiRequestId || uiRequestId !== this.questions.liveId(command.requestId)) return reply(false, "unknown_request");
      if (this.answering.has(uiRequestId)) return reply(false, "answer_in_progress");
      this.answering.add(uiRequestId);
      try {
        const result = await this.write({
          type: "extension_ui_response", uiRequestId,
          ...(answerLedger ? { answerId: randomUUID() } : {}),
          ...(command.cancelled === true ? { cancelled: true } : { answers: command.answers, comment: command.comment }),
        }, CONTROL_TIMEOUT_MS);
        const success = result.success === true;
        const error = typeof result.error === "string" ? result.error : "question_response_failed";
        if (success || result.disposition === "already_answered" || result.disposition === "unknown" ||
            error === "question_already_resolved" || error === "unknown_extension_ui_request") {
          // The reply can retire the mapping before its resolution event (or without one).
          this.questions.retire(uiRequestId);
        }
        return success ? reply(true) : reply(false, error);
      } finally {
        this.answering.delete(uiRequestId);
      }
    } catch (error) {
      return reply(false, error instanceof Error ? error.message : "question_response_failed");
    }
  }

  async send(command: Message): Promise<Message> {
    const { origin, ...request } = command;
    if (origin === "person" && (command.type === "prompt" || command.type === "steer" || command.type === "follow_up")) {
      if ((await this.negotiate()).personInputs) request.origin = "person";
    }
    const response = await this.write(request);
    if (command.type === "get_state" && isMessage(response.data)) {
      return { ...response, data: publicQuestionState(response.data) };
    }
    return response;
  }

  private write(command: Message, timeout?: number): Promise<Message> {
    if (this.closed) return Promise.reject(this.closed);
    const input = this.child.stdin;
    if (!input?.writable) return Promise.reject(new Error("Native input is unavailable"));
    const id = randomUUID();
    const nativeCommand: Message = { ...command, id };
    delete nativeCommand.sessionId;
    delete nativeCommand.epoch;
    return new Promise<Message>((resolve, reject) => {
      // Preflight compaction can outlive any fixed admission timeout. Keep the
      // request owned until its native response, write failure, or child close;
      // only short control commands opt into a timeout.
      const frame = JSON.stringify(nativeCommand) + "\n";
      const fail = (error: Error) => {
        clearTimeout(deadline);
        this.pending.delete(id);
        reject(error);
      };
      const deadline = timeout === undefined ? undefined : setTimeout(() => {
        fail(new ControlTimeoutError());
      }, timeout);
      this.pending.set(id, {
        resolve: message => { clearTimeout(deadline); resolve({ ...message, id: command.id }); },
        reject: fail,
      });
      try { input.write(frame, error => { if (error) fail(error); }); }
      catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
    });
  }
}
