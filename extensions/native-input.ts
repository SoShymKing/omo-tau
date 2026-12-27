import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";

type Message = Record<string, unknown>;
function isMessage(value: unknown): value is Message {
  return typeof value === "object" && value !== null;
}
type Pending = {
  readonly resolve: (message: Message) => void;
  readonly reject: (error: Error) => void;
};

/** Sends human input over native RPC; extension sends deliberately suppress host titles. */
export class NativeInput {
  private readonly pending = new Map<string, Pending>();
  private personInputs?: Promise<boolean>;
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
          const first = line.trimStart()[0];
          // Compaction deltas are native-only. Drop other payloads at the
          // header, including potentially large compaction results.
          if ((first && first !== "{") || (type && type !== "response" && type !== "compaction_progress")) {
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
    if (message.type !== "response") return this.compactionEvent(message.type, message.delta);
    if (typeof message.id !== "string") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    pending.resolve(message);
  }

  private fail(error: Error) {
    for (const request of this.pending.values()) {
      request.reject(error);
    }
    this.pending.clear();
  }

  private async declarePersonInputs(): Promise<boolean> {
    const info = await this.write({ type: "get_protocol_info" });
    if (!info.success || !isMessage(info.data) || !Array.isArray(info.data.capabilities) ||
        !info.data.capabilities.includes("person_inputs")) return false;
    const response = await this.write({ type: "set_client_info", width: 80, capabilities: ["person_inputs"] });
    if (!response.success) throw new Error(String(response.error ?? "Could not register browser input"));
    return true;
  }

  async send(command: Message): Promise<Message> {
    const { origin, ...request } = command;
    if (origin === "person" && (command.type === "prompt" || command.type === "steer" || command.type === "follow_up")) {
      this.personInputs ??= this.declarePersonInputs();
      if (await this.personInputs) request.origin = "person";
    }
    return this.write(request);
  }

  private write(command: Message): Promise<Message> {
    const input = this.child.stdin;
    if (!input?.writable) return Promise.reject(new Error("Native input is unavailable"));
    const id = randomUUID();
    const nativeCommand: Message = { ...command, id };
    delete nativeCommand.sessionId;
    delete nativeCommand.epoch;
    return new Promise<Message>((resolve, reject) => {
      // Preflight compaction can outlive any fixed admission timeout. Keep the
      // request owned until its native response, write failure, or child close.
      this.pending.set(id, {
        resolve: message => resolve({ ...message, id: command.id }), reject,
      });
      input.write(JSON.stringify(nativeCommand) + "\n", error => {
        if (!error) return;
        this.pending.delete(id);
        reject(error);
      });
    });
  }
}
