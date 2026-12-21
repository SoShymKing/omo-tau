import { open, type FileHandle } from "node:fs/promises";
import { fileSource, HistoryCursorError, isSourceArchive, parseLine, readHistoryPage } from "./session-history";
import { comparisonRecord } from "./session-record";
import { objectValue } from "./tool-details";

type Continuation = "blocked" | "paused" | "interrupted" | "stalled" | null;
type Lifecycle = { readonly lifecycleWaiting: boolean; readonly continuationState: Continuation };
const initial: Lifecycle = { lifecycleWaiting: false, continuationState: null };

function attention(entry: unknown, sessionId: string): Lifecycle | undefined {
  if (!objectValue(entry) || entry.type !== "custom" || entry.customType !== "session-lifecycle" ||
      !objectValue(entry.data) || entry.data.sessionId !== sessionId) return;
  const human = objectValue(entry.data.waitingOn) ? entry.data.waitingOn.human : undefined;
  const kinds = Array.isArray(human) ? human.map(reason => objectValue(reason) ? reason.kind : null) : [];
  const input = kinds.includes("question") || kinds.includes("approval");
  const nonInput = kinds.length > 0 && kinds.every(kind =>
    kind === "goal_blocked" || kind === "goal_paused" || kind === "interrupted_run" || kind === "stalled");
  const lifecycleWaiting = input || (entry.data.state === "waiting_human" && !nonInput);
  let continuationState: Continuation = null;
  if (entry.data.state === "waiting_human" || entry.data.state === "paused" || entry.data.state === "held") {
    continuationState = kinds.includes("goal_blocked") ? "blocked" :
      kinds.includes("interrupted_run") ? "interrupted" :
      kinds.includes("stalled") ? "stalled" : kinds.includes("goal_paused") ? "paused" : null;
  }
  return { lifecycleWaiting, continuationState };
}

export function lifecycleState(entries: readonly unknown[], sessionId: string): Lifecycle {
  for (let index = entries.length - 1; index >= 0; index--) {
    const state = attention(entries[index], sessionId);
    if (state) return state;
  }
  return initial;
}

type Projection = {
  readonly lifecycle: Lifecycle;
  readonly lastId: string | null;
};
type Reducer = {
  readonly initial: () => Projection;
  readonly add: (state: Projection, entry: unknown) => Projection;
};

type Manager = {
  readonly getSessionFile: () => string | undefined;
  readonly getEntry: (id: string) => unknown;
};

// A lifecycle marker is usually near EOF. Never let an older branch, partial
// append or unflushed host entry substitute disk state for the host's state.
async function tailStatus(manager: Manager, sessionId: string, leaf: string): Promise<Projection | undefined> {
  const path = manager.getSessionFile();
  if (!path) return;
  const file = await open(path, "r");
  try {
    const { endByte } = fileSource(file);
    const size = Math.min(endByte, 64 * 1024);
    const bytes = Buffer.allocUnsafe(size);
    if ((await file.read(bytes, 0, size, endByte - size)).bytesRead !== size) return;
    const lines = bytes.toString("utf8").trimEnd().split("\n");
    const last = parseLine(lines.at(-1) ?? "");
    if (!objectValue(last) || last.id !== leaf || isSourceArchive(last)) return;
    for (let i = lines.length - 1; i >= (size === endByte ? 0 : 1); i--) {
      const line = lines[i];
      if (!line?.includes("session-lifecycle")) continue;
      const entry = parseLine(line);
      const lifecycle = attention(entry, sessionId);
      if (!lifecycle) continue;
      if (!objectValue(entry) || typeof entry.id !== "string" ||
          JSON.stringify(await manager.getEntry(entry.id)) !== JSON.stringify(entry)) return;
      return { lifecycle, lastId: leaf };
    }
  } finally {
    await file.close();
  }
}

// When no recent marker can be verified, the host memoizes one fold by
// reducer identity. Retain only status and the last visible ID, never bodies.
export function sessionProjection() {
  let current: { readonly sessionId: string; readonly reducer: Reducer } | undefined;
  return (manager: Manager, sessionId: string): Promise<Projection> | undefined => {
    if (!("reduceHistory" in manager) || typeof manager.reduceHistory !== "function") return;
    if (current?.sessionId !== sessionId) {
      current = { sessionId, reducer: {
        initial: () => ({ lifecycle: initial, lastId: null }),
        add(state, entry) {
          if (isSourceArchive(entry)) return state;
          return {
            lifecycle: attention(entry, sessionId) ?? state.lifecycle,
            lastId: objectValue(entry) && typeof entry.id === "string" ? entry.id : null,
          };
        },
      } };
    }
    const { reducer } = current;
    const reduce = manager.reduceHistory.bind(manager);
    const leaf = "getLeafId" in manager && typeof manager.getLeafId === "function" && manager.getLeafId();
    if (typeof leaf !== "string") return Promise.resolve(reduce(reducer));
    return tailStatus(manager, sessionId, leaf).then(status => status ?? reduce(reducer));
  };
}

// Only the cold persisted view takes this path. Legacy ID-less records and
// memory-only suffixes need the normal host snapshot and offset reconciliation.
export async function persistedPage(file: FileHandle, projection: Projection,
  getEntry: (id: string) => unknown) {
  const page = await readHistoryPage(file);
  const last = page.entries.at(-1);
  if (!projection.lastId || !objectValue(last) || last.id !== projection.lastId) return;
  const entries: unknown[] = [];
  for (const entry of page.entries) {
    if (!objectValue(entry) || typeof entry.id !== "string") return;
    const saved = await getEntry(entry.id);
    if (JSON.stringify(comparisonRecord(entry)) !== JSON.stringify(comparisonRecord(saved))) {
      throw new HistoryCursorError("Saved history is changing. Retry preparing the session.", 409);
    }
    entries.push(saved);
  }
  return { entries, history: page.history, lifecycle: projection.lifecycle };
}
