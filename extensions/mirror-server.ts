/**
 * Mirror Server Extension
 * 
 * Starts a WebSocket + HTTP server inside the running Pi process,
 * allowing a browser to connect and mirror the TUI session in real-time.
 * 
 * - Forwards all Pi events to connected browser clients
 * - Accepts commands from the browser and executes them via the extension API
 * - Serves static files for the Tau web UI
 * - Sends full state snapshot on client connect (messages, model, etc.)
 */

import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { WebSocketServer, WebSocket } from "ws";
import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import * as net from "node:net";
import { AsyncResource } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import QRCode from "qrcode";
import { HistoryWindow, HistoryCursorError, checkHistoryPath, fileSource, readHistoryPage,
  resolveSnapshotHistory } from "./session-history";
import { NativeInput } from "./native-input";
import { livePaste, pasteFile, pasteLayout, pastePage, savePaste } from "./paste-layouts";
import { answerRefusal, isQuestion, terminalResult, type Question } from "./session-questions";
import { terminalQuestions } from "./terminal-questions";
import { generatedImageRequest, resolveGeneratedImage } from "./generated-image";
import { prepareDeletion, SessionDeleteError } from "./session-deletion";
import { WorkerOwnership, workerLaunchPolicy } from "./worker-ownership";
import { observeAgents } from "./agents-state";
import { CONVERSATION_VIEW, conversationPage, conversationSnapshot, readConversationPage } from "./conversation-history";
import { lifecycleState, persistedPage, sessionProjection } from "./session-projection";
import { SessionListIndex, userInputTimestamp } from "./session-list";
import { ToolAuthority, ToolDetailsError, canonicalSession, detailPayload, ownerRef,
  parseDetailInput, projectTools, toolSummary, type ToolDescriptor } from "./tool-details";

const USER_HOME = process.env.HOME || process.env.USERPROFILE || os.homedir();
const TAU_SETTINGS_PATH = path.join(USER_HOME, ".omo", "agent", "settings.json");

// Load tau settings from ~/.omo/agent/settings.json (falls back to env vars)
function loadTauSettings(): { port: number; host: string; autoStart: boolean; user: string; pass: string; authEnabled?: boolean; projectsDir?: string } {
  let settings: any = {};
  try {
    settings = JSON.parse(fs.readFileSync(TAU_SETTINGS_PATH, "utf8")).tau || {};
  } catch {}
  return {
    port: parseInt(process.env.TAU_MIRROR_PORT || settings.port || "3001"),
    host: process.env.TAU_HOST || settings.host || "0.0.0.0",
    autoStart: !(
      process.env.TAU_DISABLED === "1" || process.env.TAU_DISABLED === "true" ||
      settings.disabled === true
    ),
    user: process.env.TAU_USER || settings.user || "",
    pass: process.env.TAU_PASS || settings.pass || "",
    authEnabled: settings.authEnabled,
    projectsDir: process.env.TAU_PROJECTS_DIR || settings.projectsDir,
  };
}

const TAU_SETTINGS = loadTauSettings();
const PORT = TAU_SETTINGS.port;
const HOST = TAU_SETTINGS.host;
const TAU_AUTO_START = TAU_SETTINGS.autoStart;
const AUTH_USER = TAU_SETTINGS.user;
const AUTH_PASS = TAU_SETTINGS.pass;
const AUTH_CONFIGURED = !!(AUTH_USER && AUTH_PASS);
let authEnabled = AUTH_CONFIGURED && TAU_SETTINGS.authEnabled !== false;
// @ts-ignore — __dirname is provided by jiti at runtime
const STATIC_DIR = process.env.TAU_STATIC_DIR || findPublicDir();

function findPublicDir(): string {
    const candidates: string[] = [];
    const seen = new Set<string>();
    const addCandidate = (dir: string) => {
      const normalized = path.resolve(dir);
      if (seen.has(normalized)) return;
      seen.add(normalized);
      candidates.push(normalized);
    };

    // 1) Common extension-relative paths
    addCandidate(path.resolve(__dirname, "public"));
    addCandidate(path.resolve(__dirname, "../public"));

    // 2) Installed package path (for npm-installed extension execution)
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const pkgPath = require.resolve("tau-mirror/package.json");
      addCandidate(path.join(path.dirname(pkgPath), "public"));
    } catch {}

    // 3) Development fallback from current working directory
    addCandidate(path.resolve(process.cwd(), "public"));
    addCandidate(path.resolve(process.cwd(), "node_modules/tau-mirror/public"));

    for (const candidate of candidates) {
      if (fs.existsSync(path.join(candidate, "index.html"))) return candidate;
    }

    // Keep previous fallback behavior
    return path.resolve(process.cwd(), "public");
}
const PI_AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(USER_HOME, ".omo", "agent");
const SESSIONS_DIR = process.env.PI_CODING_AGENT_SESSION_DIR || path.join(PI_AGENT_DIR, "sessions");
const INSTANCES_DIR = path.join(USER_HOME, ".omo", "tau-instances");
const PASTES_DIR = path.join(USER_HOME, ".omo", "tau-pastes");

type JsonObject = Record<string, unknown>;
type Reply = (message: JsonObject) => void;
type Snapshot = JsonObject & {
  type: "mirror_sync";
  sessionFile: string;
  cwd: string;
  epoch: string;
  seq: number;
  isStreaming: boolean;
  continuationState?: "blocked" | "paused" | "interrupted" | "stalled" | null;
};
// These records are mutable process state, not session-owned extension resources.
type LiveSession = {
  sessionId: string;
  sessionFile: string;
  cwd: string;
  pid: number;
  kind: "terminal" | "worker";
  snapshot: Snapshot;
  socket: net.Socket | null;
  connected: boolean;
  pending: number;
  idleTimer: NodeJS.Timeout | null;
  child: ChildProcess | null;
  nativeQuestions?: readonly Question[];
  livePastes?: Map<string, number[]>;
  startedAt: string;
};
type ClientSelection = {
  sessionId: string | null;
  pendingSessionId: string | null;
  revision: number;
  alive: boolean;
  buffer: JsonObject[] | null;
  view?: string;
  pendingView?: string;
};
type GatewayDiscovery = {
  pid: number;
  pipe: string;
  token: string;
  ready: boolean;
};
type TauRuntime = {
  workerInstance: string;
  nativeInputs: WeakMap<ChildProcess, NativeInput>;
  pendingCompactionUpdates: Set<ChildProcess>;
  scope: AsyncResource;
  server: http.Server | null;
  wss: WebSocketServer | null;
  ipcServer: net.Server | null;
  peer: net.Socket | null;
  discovery: GatewayDiscovery | null;
  discoveryWatch: fs.FSWatcher | null;
  heartbeat: NodeJS.Timeout | null;
  reconnectTimer: NodeJS.Timeout | null;
  clients: Set<WebSocket>;
  selections: Map<WebSocket, ClientSelection>;
  sessions: Map<string, LiveSession>;
  openings: Map<string, Promise<LiveSession>>;
  deleting: Set<string>;
  children: Map<string, ChildProcess>;
  ownership: WorkerOwnership;
  starting: Map<string, {
    resolve: (session: LiveSession) => void;
    reject: (error: Error) => void;
    child: ChildProcess;
  }>;
  requests: Map<string, {
    resolve: (message: JsonObject) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout | null;
    socket: net.Socket;
  }>;
  local: {
    readonly epoch: string;
    receiveQuestions: (frame: JsonObject) => void;
    metadata: () => Pick<Snapshot, "cwd" | "sessionFile"> & { model: unknown; thinkingLevel: string };
    register: (ready?: () => void) => void;
    disconnect: () => void;
    execute: (reply: Reply, command: JsonObject) => Promise<void>;
    shutdown: () => void;
  } | null;
  localSessionId: string | null;
  stopped: boolean;
  toolAuthority: ToolAuthority;
};

declare global {
  var __tauMirrorRuntime: TauRuntime | undefined;
}

// OMO replaces extension instances on /new, /resume and /reload. The gateway
// belongs to the process, and all long-lived resources inherit this scope.
const runtime: TauRuntime = globalThis.__tauMirrorRuntime ??= {
  workerInstance: randomUUID(),
  nativeInputs: new WeakMap(), pendingCompactionUpdates: new Set(),
  scope: new AsyncResource("tau-gateway"),
  server: null, wss: null, ipcServer: null, peer: null, discovery: null,
  discoveryWatch: null, heartbeat: null, reconnectTimer: null,
  clients: new Set(), selections: new Map(), sessions: new Map(),
  openings: new Map(), deleting: new Set(), children: new Map(), starting: new Map(),
  ownership: new WorkerOwnership(),
  requests: new Map(), local: null, localSessionId: null, stopped: false,
  toolAuthority: new ToolAuthority(),
};
runtime.workerInstance ??= randomUUID();
runtime.deleting ??= new Set();
runtime.nativeInputs ??= new WeakMap();
runtime.pendingCompactionUpdates ??= new Set();
const DISCOVERY_FILE = path.join(INSTANCES_DIR, "gateway.lock");
const IPC_NAME = createHash("sha256").update(path.resolve(INSTANCES_DIR)).digest("hex").slice(0, 20);
const IPC_PATH = process.platform === "win32"
  ? `\\\\.\\pipe\\tau-${IPC_NAME}` : path.join(INSTANCES_DIR, "gateway.sock");

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fileKey(file: string): string {
  const resolved = path.resolve(file);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return !isObject(error) || error.code !== "ESRCH";
  }
}

function readDiscovery(): GatewayDiscovery | null {
  if (!fs.existsSync(DISCOVERY_FILE)) return null;
  try {
    const value: unknown = JSON.parse(fs.readFileSync(DISCOVERY_FILE, "utf8"));
    if (!isObject(value) || typeof value.pid !== "number" ||
        typeof value.pipe !== "string" || typeof value.token !== "string" ||
        typeof value.ready !== "boolean") return null;
    return { pid: value.pid, pipe: value.pipe, token: value.token, ready: value.ready };
  } catch (error: unknown) {
    if (error instanceof SyntaxError) return null; // The elected owner is still writing its discovery record.
    throw error;
  }
}

function parseSnapshot(value: unknown): Snapshot {
  if (isObject(value) && value.type === "response" && value.success === false &&
      typeof value.error === "string") {
    throw new Error(value.error);
  }
  if (!isObject(value) || typeof value.sessionFile !== "string" ||
      !value.sessionFile || typeof value.cwd !== "string" ||
      typeof value.epoch !== "string" || typeof value.seq !== "number" ||
      typeof value.isStreaming !== "boolean" || !Array.isArray(value.entries)) {
    throw new Error("Invalid session snapshot");
  }
  return {
    ...value, type: "mirror_sync", sessionFile: value.sessionFile,
    cwd: value.cwd, epoch: value.epoch, seq: value.seq, isStreaming: value.isStreaming,
  };
}

const IPC_FRAME_CHARS = 64 * 1024 * 1024;
const IPC_CHUNK_CHARS = 1024 * 1024;

function sendFrame(socket: net.Socket, frame: JsonObject) {
  if (socket.destroyed || !socket.writable) return;
  const encoded = JSON.stringify(frame);
  if (encoded.length <= IPC_FRAME_CHARS) {
    socket.write(encoded + "\n");
    return;
  }
  // Preserve large tool results and snapshots without exceeding the wire-frame cap.
  for (let offset = 0; offset < encoded.length; offset += IPC_CHUNK_CHARS) {
    socket.write(JSON.stringify({
      type: "tau_chunk", data: encoded.slice(offset, offset + IPC_CHUNK_CHARS),
      last: offset + IPC_CHUNK_CHARS >= encoded.length,
    }) + "\n");
  }
}

function receiveFrames(socket: net.Socket, receive: (frame: JsonObject) => void) {
  let buffer = "";
  let chunks: string[] = [];
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf("\n")) !== -1) {
      if (end > IPC_FRAME_CHARS) {
        socket.destroy(new Error(`Tau IPC frame is too large (${end} characters)`));
        return;
      }
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      try {
        let frame: unknown = JSON.parse(line);
        if (isObject(frame) && frame.type === "tau_chunk") {
          if (typeof frame.data !== "string" || typeof frame.last !== "boolean") {
            throw new Error("Invalid Tau IPC chunk");
          }
          chunks.push(frame.data);
          if (!frame.last) continue;
          frame = JSON.parse(chunks.join(""));
          chunks = [];
        } else if (chunks.length) {
          throw new Error("Interrupted Tau IPC chunk sequence");
        }
        if (!isObject(frame) || typeof frame.type !== "string") throw new Error("Invalid Tau IPC frame");
        receive(frame);
      } catch (error: unknown) {
        socket.destroy(error instanceof Error ? error : new Error(String(error)));
        return;
      }
    }
    // Apply the cap to an incomplete frame, not a batch of complete frames.
    if (buffer.length > IPC_FRAME_CHARS) {
      socket.destroy(new Error(`Tau IPC frame is too large (${buffer.length} characters)`));
    }
  });
}

// Instance registry — tracks all running Tau servers
function registerInstance(port: number, sessionFile: string, cwd: string) {
  fs.mkdirSync(INSTANCES_DIR, { recursive: true });
  const info = {
    port, pid: process.pid, sessionFile, cwd, startedAt: new Date().toISOString(),
    ipcPath: runtime.discovery?.pipe,
  };
  fs.writeFileSync(path.join(INSTANCES_DIR, `${process.pid}.json`), JSON.stringify(info));
}

function updateInstanceSession(sessionFile: string) {
  const file = path.join(INSTANCES_DIR, `${process.pid}.json`);
  if (!fs.existsSync(file)) return;
  try {
    const info = JSON.parse(fs.readFileSync(file, "utf8"));
    info.sessionFile = sessionFile;
    fs.writeFileSync(file, JSON.stringify(info));
  } catch {}
}

function unregisterInstance() {
  try { fs.unlinkSync(path.join(INSTANCES_DIR, `${process.pid}.json`)); } catch {}
}

function getRunningInstances(): Array<{ port: number; pid: number; sessionFile: string; cwd: string; startedAt: string; ownerPid?: number }> {
  if (!fs.existsSync(INSTANCES_DIR)) return [];
  const instances: any[] = [];
  for (const file of fs.readdirSync(INSTANCES_DIR)) {
    if (!file.endsWith(".json")) continue;
    try {
      const info = JSON.parse(fs.readFileSync(path.join(INSTANCES_DIR, file), "utf8"));
      // Check if process is still alive
      try {
        process.kill(info.pid, 0);
        instances.push(info);
      } catch {
        // Process dead — clean up stale file
        try { fs.unlinkSync(path.join(INSTANCES_DIR, file)); } catch {}
      }
    } catch {}
  }
  return instances;
}

/**
 * Kill zombie Tau instances — processes that are alive but orphaned
 * (e.g. tmux pane was killed without session_shutdown firing).
 * A zombie is detected by checking if the process has a controlling terminal.
 * If it doesn't, the HTTP server is the only thing keeping it alive.
 */
function cleanupZombieInstances() {
  if (process.platform === "win32") return;
  if (!fs.existsSync(INSTANCES_DIR)) return;
  for (const file of fs.readdirSync(INSTANCES_DIR)) {
    if (!file.endsWith(".json")) continue;
    try {
      const info = JSON.parse(fs.readFileSync(path.join(INSTANCES_DIR, file), "utf8"));
      // Skip our own process
      if (info.pid === process.pid) continue;
      // Check if process is alive
      try {
        process.kill(info.pid, 0);
      } catch {
        // Already dead — clean up
        try { fs.unlinkSync(path.join(INSTANCES_DIR, file)); } catch {}
        continue;
      }
      // Use shared zombie detection
      if (isZombieProcess(info.pid, info.ownerPid)) {
        console.log(`[Mirror] Killing zombie Tau instance (PID ${info.pid}, port ${info.port})`);
        process.kill(info.pid, "SIGTERM");
        try { fs.unlinkSync(path.join(INSTANCES_DIR, file)); } catch {}
      }
    } catch {}
  }
}

function isZombieProcess(pid: number, ownerPid?: number): boolean {
  if (process.platform === "win32") return false;
  if (ownerPid) {
    try {
      process.kill(ownerPid, 0);
      return false;
    } catch (error: unknown) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") return false;
    }
  }
  try {
    const { execSync } = require("node:child_process");
    const tty = execSync(`ps -o tty= -p ${pid}`, { encoding: "utf8" }).trim();
    return !tty || tty === "??" || tty === "-";
  } catch {
    return true;
  }
}

// MIME types for static file serving
const MIME_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function saveTauSetting(key: string, value: any) {
  try {
    const settings = JSON.parse(fs.readFileSync(TAU_SETTINGS_PATH, "utf8"));
    if (!settings.tau) settings.tau = {};
    settings.tau[key] = value;
    fs.writeFileSync(TAU_SETTINGS_PATH, JSON.stringify(settings, null, 2));
  } catch {}
}

function checkBasicAuth(req: http.IncomingMessage): boolean {
  if (!authEnabled) return true;
  const header = req.headers.authorization;
  if (!header?.startsWith("Basic ")) return false;
  const decoded = Buffer.from(header.slice(6), "base64").toString();
  const colon = decoded.indexOf(":");
  if (colon === -1) return false;
  return decoded.slice(0, colon) === AUTH_USER && decoded.slice(colon + 1) === AUTH_PASS;
}

function sendAuthRequired(res: http.ServerResponse) {
  res.writeHead(401, {
    "WWW-Authenticate": 'Basic realm="Tau"',
    "Content-Type": "application/json",
  });
  res.end(JSON.stringify({ error: "Unauthorized" }));
}

type SessionRead<T> = T | PromiseLike<T>;

function pendingRead<T>(value: SessionRead<T>): value is PromiseLike<T> {
  return value != null && typeof (value as PromiseLike<T>).then === "function";
}

function mapRead<T, U>(value: SessionRead<T>, use: (value: T) => SessionRead<U>): SessionRead<U> {
  return pendingRead(value) ? Promise.resolve(value).then(use) : use(value);
}

function readTodoState(ctx: ExtensionContext, current: () => boolean): SessionRead<unknown> {
  type Entry = Awaited<ReturnType<ExtensionContext["sessionManager"]["getEntry"]>>;
  function walk(entry: Entry): SessionRead<unknown> {
    while (entry && current()) {
      if (entry.type === "custom" && entry.customType === "senpi.todo-state") {
        return entry.data ?? null;
      }
      if (!entry.parentId) break;
      const parent = ctx.sessionManager.getEntry(entry.parentId);
      if (pendingRead(parent)) return Promise.resolve(parent).then(walk);
      entry = parent;
    }
    return null;
  }
  return mapRead(ctx.sessionManager.getLeafEntry(), walk);
}

export default function (pi: ExtensionAPI) {
  // Task processes inherit their parent's gateway credentials, not its ownership.
  // Leave persistence and registration entirely to the task runner.
  if (process.env.OMO_SENPI_TASK_RPC_CHILD === "1") return;

  if ("rpc" in pi && isObject(pi.rpc) && typeof pi.rpc.handle === "function") {
    pi.rpc.handle("tau.workerIdentity.v1", () => ({
      version: 1, pid: process.pid, instance: runtime.workerInstance,
    }));
  }
  const clients = runtime.clients;
  const { nativeInputs, pendingCompactionUpdates } = runtime;
  let latestCtx: ExtensionContext | null = null;
  let startRevision = 0;
  const epoch = randomUUID();
  let seq = 0;
  let publication: Promise<void> | undefined;
  let streamingMessage: unknown = null;
  let compactionActive: boolean | undefined;
  let hostCompactionActive: boolean | undefined;
  let compactionTimer: ReturnType<typeof setInterval> | null = null;
  let compactionSignal: AbortSignal | null = null;
  let finishManualCompaction: ((event: JsonObject) => void) | null = null;
  let streamStats: { readonly count: number; readonly lastReceivedAt: number | null } = {
    count: 0, lastReceivedAt: null,
  };
  const toolExecutions = new Map<string, JsonObject>();
  const toolRevisions = new Map<string, number>();
  const transientOrdinals = new WeakMap<object, number>();
  let nextTransientOrdinal = 0;
  let legacyEvents = true;
  let toolGeneration = 0;
  const recentMessages: JsonObject[] = [];
  const wakeSources = new Map<string, number>();
  let questionOwner: { readonly sessionId: string; readonly file: string } | null = null;
  const questions = new Map<string, Question>();
  const discovering = new Set<string>();
  let questionsSupported = false;
  const agents = observeAgents(pi.events, () => {
    if (!latestCtx || (runtime.local && runtime.local.epoch !== epoch)) return null;
    return { sessionId: latestCtx.sessionManager.getSessionId(),
      file: latestCtx.sessionManager.getSessionFile() || "", epoch };
  }, ({ agentsState, dagState }) => {
    broadcast({ type: "event", event: { type: "agents_state", agentsState, dagState } });
  }, process.env.TAU_TASK_STATE_DIR === undefined ? {} : { stateDir: process.env.TAU_TASK_STATE_DIR });

  function hostIsCompacting(ctx: ExtensionContext | null) {
    return ctx !== null && "isCompacting" in ctx && typeof ctx.isCompacting === "function"
      ? ctx.isCompacting() === true : undefined;
  }

  function isCompacting(ctx: ExtensionContext | null) {
    // End events can precede the host clearing its compaction controller.
    return compactionActive ?? hostIsCompacting(ctx) ?? false;
  }

  function ownsQuestions() {
    return questionOwner !== null && runtime.local?.epoch === epoch &&
      latestCtx?.sessionManager.getSessionId() === questionOwner.sessionId &&
      latestCtx.sessionManager.getSessionFile() === questionOwner.file;
  }

  function currentSession(ctx: ExtensionContext) {
    const local = runtime.local;
    const peer = runtime.peer;
    const sessionId = ctx.sessionManager.getSessionId();
    const file = ctx.sessionManager.getSessionFile() || "";
    const current = () => local?.epoch === epoch && runtime.local === local && runtime.peer === peer && !runtime.stopped &&
      latestCtx?.sessionManager.getSessionId() === sessionId &&
      (latestCtx.sessionManager.getSessionFile() || "") === file;
    return { sessionId, file, current, check() {
      if (!current()) throw new ToolDetailsError("Session changed. Retry on the current session.", 409);
    } };
  }

  const projectSession = sessionProjection();

  function questionState(ctx: ExtensionContext, lifecycle: ReturnType<typeof lifecycleState>) {
    const supported = questionsSupported && ownsQuestions();
    const pendingQuestions = supported ? [...questions.values()] : [];
    const continuationHeld = "engineTurnsHeld" in ctx &&
      typeof ctx.engineTurnsHeld === "function" && ctx.engineTurnsHeld() === true;
    return { pendingQuestions, questionControl: { supported }, continuationHeld,
      continuationState: lifecycle.continuationState,
      waitingForInput: pendingQuestions.length > 0 || lifecycle.lifecycleWaiting };
  }

  function openQuestion(question: Question) {
    const previous = questions.get(question.requestId);
    questions.set(question.requestId, question);
    if (!previous || previous.deadlineAtMs !== question.deadlineAtMs) {
      broadcast({ type: "event", event: { type: "question_opened", question } });
    }
  }

  function closeQuestion(requestId: string, outcome: unknown) {
    discovering.delete(requestId);
    if (questions.delete(requestId)) {
      broadcast({ type: "event", event: { type: "question_resolved", requestId, outcome } });
    }
  }

  // Only the authenticated gateway delivers worker question frames. Publishing
  // here keeps them on the same epoch/sequence clock as the mirror snapshot.
  function receiveQuestions(frame: JsonObject) {
    if (!process.env.TAU_WORKER_NONCE || !ownsQuestions() || frame.epoch !== epoch ||
        frame.file !== questionOwner?.file || !Array.isArray(frame.pendingQuestions)) return;
    questionsSupported = frame.supported === true;
    const pending = questionsSupported ? frame.pendingQuestions.filter(isQuestion) : [];
    const ids = new Set(pending.map(question => question.requestId));
    for (const id of questions.keys()) if (!ids.has(id)) closeQuestion(id, frame.outcome);
    for (const question of pending) openQuestion(question);
  }

  const unsubscribeQuestionAsked = pi.events.on("ask-user:asked", (value: unknown) => {
    const owner = questionOwner;
    if (process.env.TAU_WORKER_NONCE || !owner || !ownsQuestions() ||
        !isObject(value) || !isObject(value.ctx) || !isObject(value.ctx.sessionManager) ||
        typeof value.ctx.sessionManager.getSessionId !== "function" ||
        typeof value.ctx.sessionManager.getSessionFile !== "function" ||
        value.ctx.sessionManager.getSessionId() !== owner.sessionId ||
        value.ctx.sessionManager.getSessionFile() !== owner.file ||
        !isQuestion(value.request)) return;
    const question = value.request;
    discovering.add(question.requestId);
    void terminalQuestions(PI_AGENT_DIR, owner.sessionId, owner.file).then(control => {
      if (owner !== questionOwner || !discovering.delete(question.requestId) || !control || !ownsQuestions()) return;
      questionsSupported = true;
      openQuestion(question);
    });
  });
  const unsubscribeQuestionClosed = pi.events.on("ask-user:closed", (value: unknown) => {
    if (!process.env.TAU_WORKER_NONCE && isObject(value) && typeof value.requestId === "string" &&
        typeof value.status === "string" && ownsQuestions()) closeQuestion(value.requestId, value.status);
  });

  function closeWorker(child: ChildProcess, graceful = true) {
    return runtime.scope.runInAsyncScope(() => runtime.ownership.close(child, graceful));
  }

  function reportWorkerCleanup(error: unknown) {
    console.error("[Tau IPC] Worker cleanup failed:", error instanceof Error ? error.message : String(error));
  }

  function stopWorkspaceChildren() {
    return Promise.all([...runtime.children.values()].map(child => closeWorker(child).catch(reportWorkerCleanup)));
  }

  function sessionDescriptor(session: LiveSession) {
    const address = runtime.server?.address();
    return {
      sessionId: session.sessionId, sessionFile: session.sessionFile, cwd: session.cwd,
      pid: session.pid, kind: session.kind,
      status: session.connected ? "ready" : "disconnected",
      isStreaming: session.snapshot.isStreaming,
      isCompacting: session.snapshot.isCompacting,
      compactionStats: session.connected && session.snapshot.isCompacting && session.child
        ? nativeInputs.get(session.child)?.compactionStats : undefined,
      hasPendingMessages: session.snapshot.hasPendingMessages,
      activeWakeSources: session.snapshot.activeWakeSources === true,
      streamStats: session.snapshot.streamStats,
      sessionName: session.snapshot.sessionName,
      waitingForInput: session.snapshot.waitingForInput === true,
      continuationHeld: session.snapshot.continuationHeld === true,
      continuationState: session.snapshot.continuationState ?? null,
      epoch: session.snapshot.epoch,
      port: address && typeof address === "object" ? address.port : PORT,
      startedAt: session.startedAt,
    };
  }

  function announceSession(session: LiveSession) {
    const message = { type: "session_status", ...sessionDescriptor(session) };
    for (const client of clients) sendTo(client, message);
  }

  function workerIdle(session: LiveSession) {
    const state = session.snapshot;
    return session.kind === "worker" && session.child && session.connected &&
      !session.pending && !state.isStreaming && !state.isCompacting && !state.hasPendingMessages &&
      !state.activeWakeSources && !state.waitingForInput && !session.nativeQuestions?.length &&
      !state.continuationHeld && !state.continuationState;
  }

  function canEvict(session: LiveSession) {
    return workerIdle(session) && !runtime.deleting.has(fileKey(session.sessionFile)) &&
      ![...runtime.selections.values()].some(selection =>
        selection.sessionId === session.sessionId || selection.pendingSessionId === session.sessionId);
  }

  function reevaluateIdle(session: LiveSession) {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = null;
    if (!canEvict(session)) return;
    session.idleTimer = runtime.scope.runInAsyncScope(() => setTimeout(async () => {
      session.idleTimer = null;
      if (!canEvict(session)) return;
      const ownerEpoch = session.snapshot.epoch;
      try {
        // A missing history cannot supply a sync snapshot. Retire only an
        // otherwise evictable worker; never unlink a file on the timer path.
        if (!fs.lstatSync(session.sessionFile, { throwIfNoEntry: false })) {
          void retireMissingWorker(session).catch(reportWorkerCleanup);
          return;
        }
        const snapshot = parseSnapshot(await requestSession(session, { type: "mirror_sync_request", statusOnly: true }));
        if (session.snapshot.epoch !== ownerEpoch || snapshot.epoch !== ownerEpoch) return;
        if (snapshot.seq >= session.snapshot.seq) session.snapshot = snapshot;
      } catch (error: unknown) {
        console.error("[Tau IPC] Could not confirm idle session:", error instanceof Error ? error.message : String(error));
        return;
      }
      if (canEvict(session)) {
        if (session.idleTimer) clearTimeout(session.idleTimer);
        session.idleTimer = null;
        if (session.child) void closeWorker(session.child).catch(reportWorkerCleanup);
      } else {
        reevaluateIdle(session);
      }
    }, 30000));
    session.idleTimer.unref();
  }

  function rememberSession(snapshot: Snapshot, pid: number, socket: net.Socket | null, nonce?: string) {
    const child = nonce ? runtime.children.get(nonce) : null;
    if (nonce && (!child || !runtime.ownership.matches(child, pid))) {
      throw new Error("Invalid worker ownership");
    }
    const key = fileKey(snapshot.sessionFile);
    if (runtime.deleting.has(key)) throw new Error("Session deletion in progress");
    const previous = runtime.sessions.get(key);
    if (previous && previous.pid !== pid && processAlive(previous.pid)) {
      throw new Error("This session is already running in another OMO process");
    }
    // A terminal can replace its conversation without replacing the gateway.
    for (const [oldKey, old] of runtime.sessions) {
      if (old.pid === pid && oldKey !== key) {
        if (old.idleTimer) clearTimeout(old.idleTimer);
        old.idleTimer = null;
        old.child = null;
        runtime.sessions.delete(oldKey);
        old.connected = false;
        announceSession(old);
      }
    }
    const session: LiveSession = previous ?? {
      sessionId: randomUUID(), sessionFile: snapshot.sessionFile, cwd: snapshot.cwd,
      pid, kind: nonce ? "worker" : "terminal", snapshot, socket,
      connected: true, pending: 0, idleTimer: null, child: null,
      startedAt: new Date().toISOString(),
    };
    session.snapshot = snapshot;
    session.socket = socket;
    session.connected = true;
    session.pid = pid;
    session.kind = nonce ? "worker" : "terminal";
    session.cwd = snapshot.cwd;
    session.child = child ?? null;
    runtime.sessions.set(key, session);
    announceSession(session);
    reevaluateIdle(session);
    return session;
  }

  function requestSession(session: LiveSession, command: JsonObject): Promise<JsonObject> {
    if (runtime.deleting.has(fileKey(session.sessionFile))) return Promise.reject(new Error("Session deletion in progress"));
    if (!session.connected) return Promise.reject(new Error("This session is temporarily unavailable"));
    const operational = command.deliveryOnly !== true;
    if (operational) session.pending++;
    const nativeInput = session.child && nativeInputs.get(session.child);
    const useNative = nativeInput && (command.type === "prompt" || command.type === "steer" ||
      command.type === "follow_up" || command.type === "get_state" || command.type === "set_auto_compaction");
    const ownedCommand = { ...command, ownerEpoch: session.snapshot.epoch, ownerFile: session.sessionFile };
    const response = command.type === "answer_question" && session.kind === "worker"
      ? answerWorker(session, command)
      : useNative
      ? nativeInput.send({
        ...command,
        ...(command.type === "prompt" ? { streamingBehavior: command.streamingBehavior || "steer" } : {}),
      })
      : session.socket
      ? new Promise<JsonObject>((resolve, reject) => {
        const socket = session.socket;
        if (!socket) { reject(new Error("Session disconnected")); return; }
        const requestId = randomUUID();
        const timer = command.type === "compact" || !operational ? null : runtime.scope.runInAsyncScope(() => setTimeout(() => {
          runtime.requests.delete(requestId);
          reject(new Error("Session command timed out"));
        }, 30000));
        runtime.requests.set(requestId, { resolve, reject, timer, socket });
        sendFrame(socket, { type: "command", requestId, command: ownedCommand });
      })
      : new Promise<JsonObject>((resolve, reject) => {
        const local = runtime.local;
        if (!local) { reject(new Error("Original session is being replaced")); return; }
        local.execute(resolve, ownedCommand).catch(reject);
      });
    return response.then(message => {
      if (session.snapshot.epoch !== ownedCommand.ownerEpoch) {
        throw new ToolDetailsError("Session changed. Retry on the current session.", 409);
      }
      return {
        ...message, sessionId: session.sessionId,
        ...(message.type === "mirror_sync" && message.isCompacting && nativeInput
          ? { compactionStats: nativeInput.compactionStats } : {}),
        ...(useNative && command.type === "get_state" && message.success === true && isObject(message.data)
          ? { data: { ...message.data, autoCompactionSupported: true } } : {}),
      };
    }).finally(() => {
      if (operational) session.pending--;
      reevaluateIdle(session);
    });
  }

  async function answerWorker(session: LiveSession, command: JsonObject): Promise<JsonObject> {
    const child = session.child;
    const input = child && nativeInputs.get(child);
    const socket = session.socket;
    const current = () => session.connected && session.socket === socket && session.child === child &&
      session.snapshot.epoch === command.epoch &&
      runtime.sessions.get(fileKey(session.sessionFile)) === session && !runtime.deleting.has(fileKey(session.sessionFile));
    const refusal = input ? answerRefusal(session.nativeQuestions ?? [], command) : "question_control_unsupported";
    if (refusal || !input) return { type: "response", command: "answer_question", id: command.id, success: false, error: refusal };
    return input.answerQuestion(command, current);
  }

  async function routeCommand(command: JsonObject) {
    if (command.type === "set_auto_compaction" && typeof command.enabled !== "boolean") {
      throw new Error("Auto-compaction enabled must be a boolean");
    }
    if (command.type === "get_auth" || command.type === "set_auth") {
      return new Promise<JsonObject>((resolve, reject) => {
        if (!runtime.local) { reject(new Error("Gateway session is unavailable")); return; }
        runtime.local.execute(resolve, command).catch(reject);
      });
    }
    if (typeof command.sessionId !== "string") throw new Error("Select a session before sending commands");
    const session = [...runtime.sessions.values()].find(value => value.sessionId === command.sessionId);
    if (!session) throw new Error("Session is no longer available");
    if (command.type === "answer_question" && command.epoch !== session.snapshot.epoch) {
      throw new Error("stale_epoch");
    }
    if (command.type !== "prompt" || !("pasteLengths" in command)) return requestSession(session, command);
    const { pasteLengths, ...prompt } = command;
    const layout = pasteLayout(prompt.message, pasteLengths);
    if (!layout) return requestSession(session, prompt);

    // The host can echo the message before acknowledging the command.
    const live = session.livePastes ??= new Map<string, number[]>();
    live.set(layout.key, layout.lengths);
    const oldest = live.keys().next().value;
    if (live.size > 200 && oldest !== undefined) live.delete(oldest);
    session.pending++;
    let accepted = false;
    try {
      const reply = await requestSession(session, prompt);
      accepted = reply.success === true;
      if (accepted) {
        try { await savePaste(PASTES_DIR, fileKey(session.sessionFile), layout); }
        catch { console.warn("[Mirror] Could not persist paste layout"); }
      }
      return reply;
    } finally {
      if (!accepted && live.get(layout.key) === layout.lengths) live.delete(layout.key);
      session.pending--;
      reevaluateIdle(session);
    }
  }

  function sealedMessage(message: JsonObject): JsonObject {
    const sealed = runtime.toolAuthority.seal(message);
    if (!isObject(sealed)) throw new ToolDetailsError("Invalid projected message", 400);
    return sealed;
  }

  function publishSession(session: LiveSession, message: JsonObject, projected?: JsonObject) {
    // Status-only publishes are delivered by the canonical announceSession path.
    if (message.type === "session_status") return;
    if (session.livePastes?.size) {
      message = livePaste(message, session.livePastes);
      if (projected) projected = livePaste(projected, session.livePastes);
    }
    for (const client of clients) {
      const selection = runtime.selections.get(client);
      const view = selection?.pendingSessionId === session.sessionId ? selection.pendingView : selection?.view;
      const scoped = { ...(view === CONVERSATION_VIEW ? sealedMessage(projected ?? message) : message),
        sessionId: session.sessionId };
      if (selection?.pendingSessionId === session.sessionId && selection.buffer) {
        if (scoped.type === "event" && isObject(scoped.event) && scoped.event.type === "agents_state") {
          const previous = selection.buffer.findIndex(queued => queued.type === "event" &&
            queued.epoch === scoped.epoch && isObject(queued.event) && queued.event.type === "agents_state");
          if (previous !== -1) selection.buffer.splice(previous, 1);
        }
        selection.buffer.push(scoped);
      }
      else if (selection?.sessionId === session.sessionId) sendTo(client, scoped);
    }
  }

  function needsLegacyEvents(session: LiveSession) {
    return [...runtime.selections.values()].some(selection =>
      selection.pendingSessionId === session.sessionId ? selection.pendingView !== CONVERSATION_VIEW :
        selection.sessionId === session.sessionId && selection.view !== CONVERSATION_VIEW);
  }

  function refreshDelivery(session: LiveSession) {
    if (!session.connected) return;
    void requestSession(session, { type: "mirror_sync_request", deliveryOnly: true,
      legacyEvents: needsLegacyEvents(session) }).catch(error => {
      console.error("[Tau IPC] Could not update event delivery:", error instanceof Error ? error.message : String(error));
    });
  }

  function liveSummary(value: JsonObject) {
    const raw = toolSummary(value);
    const state = toolExecutions.get(raw.toolCallId);
    const summary = toolSummary(state ?? value);
    return { ...summary, revision: toolRevisions.get(raw.toolCallId) ?? summary.revision,
      liveRef: ownerRef({ kind: "live", file: latestCtx?.sessionManager.getSessionFile() || "",
        epoch, toolCallId: raw.toolCallId, block: 0, span: null }) };
  }

  function liveSummaryPage(before = toolExecutions.size) {
    const values = [...toolExecutions.values()];
    const selected: ReturnType<typeof liveSummary>[] = [];
    let bytes = 0;
    let index = Math.min(before, values.length);
    while (index > 0 && selected.length < 80) {
      const value = values[index - 1];
      if (!value) break;
      const summary = liveSummary(value);
      const size = Buffer.byteLength(JSON.stringify(summary));
      if (bytes + size > 1024 * 1024) break;
      selected.unshift(summary);
      bytes += size;
      index--;
    }
    return { toolExecutions: selected, before: index > 0 ? ownerRef({
      kind: "summaries", file: latestCtx?.sessionManager.getSessionFile() || "",
      epoch, toolCallId: String(toolGeneration), block: index, span: null,
    }) : null };
  }

  function currentToolBody(toolCallId: string, entries: readonly unknown[]): JsonObject {
    const state = toolExecutions.get(toolCallId);
    let args: unknown = state?.args;
    let output: unknown = state?.output;
    let isError = state?.isError === true;
    const messages = [
      ...entries.flatMap(entry =>
        isObject(entry) && isObject(entry.message) ? [entry.message] : []),
      ...recentMessages, ...(isObject(streamingMessage) ? [streamingMessage] : []),
    ];
    for (let index = messages.length - 1; index >= 0 && (args === undefined || output === undefined); index--) {
      const message = messages[index];
      if (!message) continue;
      if (message.role === "toolResult" && message.toolCallId === toolCallId && output === undefined) {
        output = message;
        isError = message.isError === true;
      }
      if (args === undefined && message.role === "assistant" && Array.isArray(message.content)) {
        const block = message.content.find(item => isObject(item) && item.type === "toolCall" && item.id === toolCallId);
        if (isObject(block)) args = block.arguments;
      }
    }
    if (!state && args === undefined && output === undefined) throw new ToolDetailsError("Tool not found", 404);
    return { args, output, isError, revision: toolRevisions.get(toolCallId) ?? 0 };
  }

  function inPublicationOrder<T>(work: () => SessionRead<T>): SessionRead<T> {
    const result = publication ? publication.then(work) : work();
    if (pendingRead(result)) {
      const clear = () => { if (publication === tail) publication = undefined; };
      const tail = Promise.resolve(result).then(clear, clear);
      publication = tail;
    }
    return result;
  }

  function publishInBackground(operation: string, work: () => SessionRead<void>) {
    const failed = (error: unknown) => {
      console.error(`[Mirror] ${operation}:`, error instanceof Error ? error.message : String(error));
    };
    try {
      const result = inPublicationOrder(work);
      if (pendingRead(result)) void Promise.resolve(result).catch(failed);
    } catch (error: unknown) {
      failed(error);
    }
  }

  function registerLocal(ready?: () => void) {
    const ctx = latestCtx;
    const local = runtime.local;
    if (!ctx || local?.epoch !== epoch) return;
    const owner = currentSession(ctx);
    const peer = runtime.peer;
    const server = runtime.server;
    const current = () => owner.current() && runtime.peer === peer && runtime.server === server &&
      !(peer?.destroyed || peer?.connecting);
    publishInBackground("Could not register session", () => {
      if (!current()) return;
      return mapRead(readLiveMetadata(ctx, owner), metadata => {
        if (!current()) return;
        const snapshot: Snapshot = {
          type: "mirror_sync", ...local.metadata(), ...statusFor(ctx, metadata), epoch, seq,
          entries: [], streamingMessage: null, toolExecutions: [],
        };
        if (peer) {
          sendFrame(peer, {
            type: "register", token: runtime.discovery?.token,
            pid: process.pid, nonce: process.env.TAU_WORKER_NONCE, snapshot,
          });
        } else if (server) {
          const session = rememberSession(snapshot, process.pid, null);
          runtime.localSessionId = session.sessionId;
          updateInstanceSession(snapshot.sessionFile);
        }
        ready?.();
      });
    });
  }

  function acceptPeer(socket: net.Socket) {
    let session: LiveSession | null = null;
    let ordered = Promise.resolve();
    const authenticated = runtime.scope.runInAsyncScope(() => setTimeout(() => socket.destroy(), 10000));
    const receive = async (frame: JsonObject) => {
      if (socket.destroyed || runtime.stopped) return;
      if (frame.type === "register") {
        if (!runtime.discovery || frame.token !== runtime.discovery.token ||
            typeof frame.pid !== "number") throw new Error("Invalid local session registration");
        const pid = frame.pid;
        const nonce = typeof frame.nonce === "string" ? frame.nonce : undefined;
        const snapshot = parseSnapshot(frame.snapshot);
        if (nonce) {
          const child = runtime.children.get(nonce);
          if (!child || !await runtime.ownership.admit(child, pid, {
            current: () => !socket.destroyed && !runtime.stopped && runtime.children.get(nonce) === child,
            commit: () => { session = rememberSession(snapshot, pid, socket, nonce); },
          })) throw new Error("Invalid worker ownership");
        } else {
          session = rememberSession(snapshot, pid, socket);
        }
        if (!session) throw new Error("Invalid local session registration");
        clearTimeout(authenticated);
        sendFrame(socket, { type: "registered", sessionId: session.sessionId, epoch: snapshot.epoch });
        if (nonce) {
          const owner = session;
          const child = owner.child;
          if (!child) throw new Error("Missing worker");
          nativeInputs.get(child)?.watchQuestions(state => {
            if (!owner.connected || owner.socket !== socket || owner.child !== child ||
                owner.snapshot.epoch !== snapshot.epoch || runtime.sessions.get(fileKey(snapshot.sessionFile)) !== owner) return;
            owner.nativeQuestions = state.pendingQuestions;
            sendFrame(socket, { type: "worker_questions", epoch: snapshot.epoch, file: snapshot.sessionFile, ...state });
            reevaluateIdle(owner);
          }, snapshot.sessionFile);
          runtime.starting.get(nonce)?.resolve(session);
          runtime.starting.delete(nonce);
        }
        return;
      }
      if (!session) throw new Error("Register the session first");
      if (frame.type === "response" && typeof frame.requestId === "string" && isObject(frame.message)) {
        const pending = runtime.requests.get(frame.requestId);
        if (pending?.socket === socket) {
          if (pending.timer) clearTimeout(pending.timer);
          runtime.requests.delete(frame.requestId);
          if (frame.message.type === "mirror_sync") {
            const snapshot = parseSnapshot(frame.message);
            if (snapshot.epoch === session.snapshot.epoch && snapshot.seq >= session.snapshot.seq) session.snapshot = snapshot;
          }
          pending.resolve(frame.message);
        }
      } else if (frame.type === "publish" && isObject(frame.message)) {
        if (frame.message.epoch !== session.snapshot.epoch) return;
        if (isObject(frame.status) && typeof frame.status.isStreaming === "boolean") {
          session.snapshot = { ...session.snapshot, ...frame.status, isStreaming: frame.status.isStreaming,
            epoch: typeof frame.message.epoch === "string" ? frame.message.epoch : session.snapshot.epoch,
            seq: typeof frame.message.seq === "number" ? frame.message.seq : session.snapshot.seq };
        }
        publishSession(session, frame.message, isObject(frame.projected) ? frame.projected : undefined);
        announceSession(session);
        reevaluateIdle(session);
      } else if (frame.type === "unregister") {
        session.connected = false;
        announceSession(session);
      }
    };
    receiveFrames(socket, frame => {
      ordered = ordered.then(() => receive(frame)).catch((error: unknown) => {
        socket.destroy(error instanceof Error ? error : new Error(String(error)));
      });
    });
    socket.on("error", error => console.error("[Tau IPC]", {
      pid: session?.pid, sessionFile: session?.sessionFile, error: error.message,
    }));
    socket.on("close", () => {
      clearTimeout(authenticated);
      if (session?.socket === socket) {
        if (session.connected && !runtime.stopped) console.warn("[Tau IPC] Session disconnected", {
          pid: session.pid, sessionFile: session.sessionFile,
        });
        session.connected = false;
        announceSession(session);
      }
      for (const [id, pending] of runtime.requests) {
        if (pending.socket !== socket) continue;
        if (pending.timer) clearTimeout(pending.timer);
        runtime.requests.delete(id);
        pending.reject(new Error("Session connection closed"));
      }
    });
  }

  function connectPeer(discovery: GatewayDiscovery) {
    if (runtime.reconnectTimer) {
      clearTimeout(runtime.reconnectTimer);
      runtime.reconnectTimer = null;
    }
    if (runtime.peer && !runtime.peer.destroyed) { runtime.local?.register(); return; }
    runtime.discovery = discovery;
    runtime.peer = runtime.scope.runInAsyncScope(() => net.createConnection(discovery.pipe));
    const socket = runtime.peer;
    socket.on("connect", () => { if (runtime.peer === socket) runtime.local?.register(); });
    receiveFrames(socket, frame => {
      if (frame.type === "registered" && typeof frame.sessionId === "string") {
        if (runtime.peer !== socket || (typeof frame.epoch === "string" && runtime.local?.epoch !== frame.epoch)) return;
        runtime.localSessionId = frame.sessionId;
        console.log(`[Mirror] Session registered with Tau gateway (PID ${discovery.pid}); no new server started.`);
      } else if (frame.type === "worker_questions" && runtime.peer === socket) {
        runtime.local?.receiveQuestions(frame);
      } else if (frame.type === "command" && typeof frame.requestId === "string" && isObject(frame.command)) {
        const requestId = frame.requestId;
        if (!runtime.local) throw new Error("Session is being replaced");
        void runtime.local.execute(message => sendFrame(socket, { type: "response", requestId, message }), frame.command)
          .catch(error => sendFrame(socket, {
            type: "response", requestId,
            message: { type: "response", id: frame.command && isObject(frame.command) ? frame.command.id : undefined,
              success: false, error: error instanceof Error ? error.message : String(error) },
          }));
      }
    });
    socket.on("error", error => console.error("[Tau IPC] Gateway connection:", error.message));
    socket.on("close", () => {
      if (runtime.peer !== socket) return;
      runtime.peer = null;
      runtime.localSessionId = null;
      runtime.local?.disconnect();
      if (runtime.stopped || !runtime.local) return;
      // A broken pipe is recoverable while this worker's original gateway lives.
      // Never elect a replacement gateway or duplicate the running conversation.
      if (processAlive(discovery.pid)) {
        runtime.reconnectTimer = runtime.scope.runInAsyncScope(() => setTimeout(() => {
          runtime.reconnectTimer = null;
          if (!runtime.stopped && runtime.local) connectPeer(discovery);
        }, 1000));
      } else if (process.env.TAU_WORKER_NONCE) {
        runtime.local.shutdown();
      }
    });
  }

  function createWorkspaceSession(cwd: string, sessionFile?: string): Promise<LiveSession> {
    const discovery = runtime.discovery;
    if (!runtime.server || !discovery) return Promise.reject(new Error("Tau gateway is not ready"));
    const entrypoint = process.argv[1];
    const args = entrypoint && /\.(?:[cm]?js|ts)$/.test(entrypoint) && fs.existsSync(entrypoint)
      ? [entrypoint] : [];
    args.push("--mode", "rpc", "--auto-title-sessions");
    const sessionDir = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
    args.push("--session-dir", path.join(SESSIONS_DIR, sessionDir));
    // Let OMO resolve new chat defaults or restore the saved model and thinking level.
    if (sessionFile) args.push("--session", sessionFile);
    if (process.argv.includes("--no-extensions") || process.argv.includes("-ne")) {
      args.push("--no-extensions");
    }
    const extensions = new Set([path.join(__dirname, "mirror-server.ts")]);
    for (let index = 1; index < process.argv.length; index++) {
      if (process.argv[index] === "--extension" || process.argv[index] === "-e") {
        const extension = process.argv[++index];
        if (extension) extensions.add(extension.startsWith("builtin:") ? extension : path.resolve(extension));
      }
    }
    for (const extension of extensions) args.push("--extension", extension);
    const nonce = randomUUID();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TAU_DISABLED: "0",
      TAU_GATEWAY_PIPE: discovery.pipe,
      TAU_GATEWAY_TOKEN: discovery.token,
      TAU_GATEWAY_PID: String(process.pid),
      TAU_WORKER_NONCE: nonce,
      // A resumed session may ask before the first prompt or capability handshake.
      SENPI_RPC_CLIENT_CAPABILITIES: [process.env.SENPI_RPC_CLIENT_CAPABILITIES, "question"].filter(Boolean).join(","),
    };
    delete env.PI_SUBAGENT_CHILD;
    delete env.TAU_WORKSPACE_CHILD;
    const policy = workerLaunchPolicy(process.execPath, args, env);
    const child = runtime.scope.runInAsyncScope(() => spawn(process.execPath, args, {
      cwd, env, shell: false, windowsHide: true,
      detached: policy.mode === "compiled" && process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    }));
    runtime.children.set(nonce, child);
    const input = new NativeInput(child, () => pendingCompactionUpdates.add(child));
    nativeInputs.set(child, input);
    const ownershipReady = runtime.ownership.track(child, policy, input);
    let diagnostics = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      diagnostics = (diagnostics + chunk.toString()).slice(-2000);
    });
    return new Promise((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        runtime.starting.delete(nonce);
        child.removeListener("error", onError);
      };
      const fail = (message: string) => {
        finish();
        const error = new Error(message);
        void closeWorker(child, false).then(() => reject(error), cleanupError => {
          reportWorkerCleanup(cleanupError);
          reject(new Error(`${message}; worker cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`));
        });
      };
      const onError = (error: Error) => fail(error.message);
      runtime.starting.set(nonce, { child, reject: error => fail(error.message), resolve: session => {
        finish();
        resolve(session);
      } });
      child.once("exit", (code: number | null) => {
        pendingCompactionUpdates.delete(child);
        const startup = runtime.starting.get(nonce);
        if (startup) fail(`Chat process exited (${code}): ${diagnostics || "No startup diagnostics"}`);
        void closeWorker(child, false).catch(reportWorkerCleanup).finally(() => {
          if (runtime.children.get(nonce) === child) runtime.children.delete(nonce);
        });
        for (const [key, session] of runtime.sessions) {
          if (session.child !== child) continue;
          if (session.idleTimer) clearTimeout(session.idleTimer);
          session.idleTimer = null;
          session.child = null;
          session.socket = null;
          session.connected = false;
          announceSession(session);
          runtime.sessions.delete(key);
        }
      });
      // Restoring a disk-backed history includes host startup before Tau can register.
      const startupMs = sessionFile ? 90_000 : 30_000;
      const timer = runtime.scope.runInAsyncScope(() => setTimeout(() => {
        const detail = diagnostics.split(/\r?\n/).filter(line =>
          !line.startsWith("child reaper unavailable under Bun on win32:") &&
          !line.startsWith("thread wake: the device service answered no delivery connection:")).join("\n").trim();
        fail(`Chat startup timed out. No session registered within ${startupMs / 1000}s.${detail ? ` ${detail}` : ""}`);
      }, startupMs));
      child.once("error", onError);
      void ownershipReady.catch(onError);
    });
  }

  async function openSession(file: string): Promise<LiveSession> {
    if (!path.isAbsolute(file)) throw new Error("Choose an absolute session path");
    const resolved = fs.realpathSync(file);
    const root = fs.realpathSync(SESSIONS_DIR);
    const relative = path.relative(root, resolved);
    if (!relative || relative.startsWith(".." + path.sep) || relative === ".." ||
        path.isAbsolute(relative) || path.extname(resolved) !== ".jsonl" || !fs.statSync(resolved).isFile()) {
      throw new Error("Choose a session from the session history");
    }
    const key = fileKey(resolved);
    if (runtime.deleting.has(key)) throw new Error("Session deletion in progress");
    const active = runtime.sessions.get(key);
    if (active?.connected) return active;
    if (active && processAlive(active.pid)) throw new Error("This session is running but its connection is unavailable");
    const opening = runtime.openings.get(key);
    if (opening) return opening;
    const descriptor = fs.openSync(resolved, "r");
    let cwd: string;
    try {
      const buffer = Buffer.alloc(65536);
      const length = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
      const header: unknown = JSON.parse(buffer.toString("utf8", 0, length).split("\n")[0]);
      if (!isObject(header) || header.type !== "session" || typeof header.cwd !== "string" ||
          !path.isAbsolute(header.cwd) || !fs.statSync(header.cwd).isDirectory()) {
        throw new Error("Session workspace is unavailable");
      }
      cwd = fs.realpathSync(header.cwd);
    } finally {
      fs.closeSync(descriptor);
    }
    const promise = createWorkspaceSession(cwd, resolved);
    runtime.openings.set(key, promise);
    try { return await promise; }
    finally { runtime.openings.delete(key); }
  }

  function announceDeletion(sessionFile: string) {
    for (const client of clients) sendTo(client, { type: "session_deleted", sessionFile });
  }

  async function retireMissingWorker(session: LiveSession) {
    const key = fileKey(session.sessionFile);
    if (runtime.sessions.get(key) !== session || !session.child || !canEvict(session)) return;
    runtime.deleting.add(key);
    try {
      await closeWorker(session.child);
      if (!fs.lstatSync(session.sessionFile, { throwIfNoEntry: false })) announceDeletion(session.sessionFile);
    } finally {
      runtime.deleting.delete(key);
    }
  }

  async function deleteSession(file: string) {
    const deletion = prepareDeletion(SESSIONS_DIR, file);
    const key = fileKey(deletion.target);
    if (runtime.openings.has(key) || runtime.deleting.has(key)) {
      throw new SessionDeleteError(409, "Session is changing. Try again shortly.");
    }
    const session = runtime.sessions.get(key);
    const staleTerminal = session?.kind === "terminal" && !session.connected && !processAlive(session.pid);
    if (session && !staleTerminal && (!workerIdle(session) || !session.child ||
        !runtime.ownership.matches(session.child, session.pid))) {
      throw new SessionDeleteError(409, session.kind === "terminal"
        ? "Close the terminal session before deleting it."
        : "Session is busy or reconnecting. Try again when it is idle.");
    }
    runtime.deleting.add(key);
    try {
      if (session?.child) {
        if (session.idleTimer) clearTimeout(session.idleTimer);
        await closeWorker(session.child);
      }
      const current = runtime.sessions.get(key);
      if (current && current !== session) throw new SessionDeleteError(409, "Session owner changed");
      deletion.unlink();
      try { fs.unlinkSync(pasteFile(PASTES_DIR, key)); }
      catch (error) {
        if (!isObject(error) || error.code !== "ENOENT") console.warn("[Mirror] Could not remove paste layouts");
      }
      runtime.sessions.delete(key);
      announceDeletion(session?.sessionFile ?? file);
    } finally {
      runtime.deleting.delete(key);
    }
  }

  // ═══════════════════════════════════════
  // Helper: send to one client
  // ═══════════════════════════════════════
  function sendTo(ws: WebSocket | Reply, data: JsonObject) {
    if (typeof ws === "function") ws(data);
    else if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
  }

  // ═══════════════════════════════════════
  // Helper: broadcast to all clients
  // ═══════════════════════════════════════
  let liveMetadata: { sessionId: string; file: string; value: LiveMetadata } | undefined;
  type LiveMetadata = { sessionName: Awaited<ReturnType<ExtensionAPI["getSessionName"]>>;
    lifecycle: ReturnType<typeof lifecycleState> };

  function readLiveMetadata(ctx: ExtensionContext, owner: ReturnType<typeof currentSession>, delta = false) {
    // Disk-backed hosts must not reread the session body for every streamed token.
    if (delta && liveMetadata?.sessionId === owner.sessionId && liveMetadata.file === owner.file) {
      return liveMetadata.value;
    }
    const projection = projectSession(ctx.sessionManager, owner.sessionId);
    const state = projection ? projection.then(value => value.lifecycle) :
      mapRead(ctx.sessionManager.getEntries(), entries => lifecycleState(entries, owner.sessionId));
    return mapRead(state, lifecycle => {
      owner.check();
      return mapRead(pi.getSessionName(), sessionName => {
        owner.check();
        const value = { sessionName, lifecycle };
        if (pendingRead(state)) liveMetadata = { sessionId: owner.sessionId, file: owner.file, value };
        return value;
      });
    });
  }

  function statusFor(ctx: ExtensionContext, metadata: LiveMetadata) {
    return {
      isStreaming: !ctx.isIdle(),
      isCompacting: isCompacting(ctx),
      streamStats,
      sessionName: metadata.sessionName,
      hasPendingMessages: ctx.hasPendingMessages(),
      activeWakeSources: [...wakeSources.values()].some(count => count > 0),
      ...questionState(ctx, metadata.lifecycle),
    };
  }

  function broadcast(event: JsonObject | (() => JsonObject), todo = false) {
    const ctx = latestCtx;
    if (!ctx || runtime.local?.epoch !== epoch) return;
    const owner = currentSession(ctx);
    const peer = runtime.peer;
    const current = () => owner.current() && runtime.peer === peer && !(peer?.destroyed || peer?.connecting);
    if (!current()) return;
    publishInBackground("Could not publish session event", () => {
      if (!current()) return;
      const data = typeof event === "function" ? event() : event;
      const delta = isObject(data.event) &&
        (data.event.type === "message_update" || data.event.type === "tool_execution_update");
      return mapRead(todo ? readTodoState(ctx, owner.current) : null, todoState => {
        if (!current()) return;
        return mapRead(readLiveMetadata(ctx, owner, delta), metadata => {
          if (!current()) return;
          const message = todo && isObject(data.event) ? { ...data, event: { ...data.event, todoState } } : data;
          publish(owner.file, message, statusFor(ctx, metadata));
        });
      });
    });
  }

  function publish(file: string, data: JsonObject, status: ReturnType<typeof statusFor>) {
    seq++;
    const message = { ...data, epoch, seq };
    const projection = projectTools(message, liveSummary);
    if (!isObject(projection)) throw new ToolDetailsError("Invalid event projection", 400);
    if (runtime.peer) {
      // connect's registration must be the first frame on a new pipe.
      if (!runtime.peer.connecting) sendFrame(runtime.peer, {
        type: "publish", status, message: legacyEvents ? message : projection, projected: projection,
      });
      return;
    }
    const session = file ? runtime.sessions.get(fileKey(file)) : undefined;
    if (!session || session.snapshot.epoch !== epoch) return;
    session.snapshot = { ...session.snapshot, ...status, epoch, seq };
    publishSession(session, message, projection);
    announceSession(session);
    reevaluateIdle(session);
  }

  async function selectClient(ws: WebSocket, command: JsonObject) {
    const selection = runtime.selections.get(ws);
    if (!selection) return;
    const revision = ++selection.revision;
    const previous = selection.sessionId;
    try {
      if (typeof command.sessionFile !== "string") throw new Error("Choose a session file");
      const session = await openSession(command.sessionFile);
      if (revision !== selection.revision || ws.readyState !== WebSocket.OPEN) {
        reevaluateIdle(session);
        return;
      }
      selection.pendingSessionId = session.sessionId;
      selection.pendingView = command.view === CONVERSATION_VIEW ? CONVERSATION_VIEW : undefined;
      selection.buffer = [];
      const snapshot = parseSnapshot(await requestSession(session, { type: "mirror_sync_request",
        view: selection.pendingView, legacyEvents: needsLegacyEvents(session) }));
      const page = await pastePage(snapshot, pasteFile(PASTES_DIR, fileKey(session.sessionFile)));
      if (revision !== selection.revision || ws.readyState !== WebSocket.OPEN) {
        reevaluateIdle(session);
        return;
      }
      selection.sessionId = session.sessionId;
      selection.view = selection.pendingView;
      selection.pendingSessionId = null;
      sendTo(ws, { ...(selection.view === CONVERSATION_VIEW ? sealedMessage(page) : page),
        id: command.id, sessionId: session.sessionId });
      const buffered = selection.buffer;
      selection.buffer = null;
      for (const message of buffered ?? []) {
        if (message.epoch === snapshot.epoch && typeof message.seq === "number" && message.seq > snapshot.seq) sendTo(ws, message);
      }
      if (previous) {
        const old = [...runtime.sessions.values()].find(value => value.sessionId === previous);
        if (old) { reevaluateIdle(old); refreshDelivery(old); }
      }
      reevaluateIdle(session);
    } catch (error: unknown) {
      if (revision !== selection.revision) return;
      selection.pendingSessionId = null;
      selection.buffer = null;
      for (const session of runtime.sessions.values()) refreshDelivery(session);
      // A tab may have missed the deletion while offline. Only a missing
      // history, not a missing workspace or a worker failure, clears selection.
      if (isObject(error) && error.code === "ENOENT" && error.path === command.sessionFile &&
          command.sessionFile !== runtime.local?.metadata().sessionFile) {
        sendTo(ws, { type: "session_deleted", sessionFile: command.sessionFile });
      }
      sendTo(ws, {
        type: "response", command: "select_session", id: command.id, success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  let mirrorUrl = "";
  let tailscaleUrl = "";

  // ═══════════════════════════════════════
  // Helper: stop the server
  // ═══════════════════════════════════════
  async function stopServer() {
    runtime.stopped = true;
    if (compactionTimer) clearInterval(compactionTimer);
    compactionTimer = null;
    if (runtime.reconnectTimer) {
      clearTimeout(runtime.reconnectTimer);
      runtime.reconnectTimer = null;
    }
    const childrenStopped = stopWorkspaceChildren();
    if (runtime.heartbeat) {
      clearInterval(runtime.heartbeat);
      runtime.heartbeat = null;
    }
    runtime.discoveryWatch?.close();
    runtime.discoveryWatch = null;
    if (runtime.wss) {
      for (const client of clients) {
        client.close();
      }
      clients.clear();
      runtime.selections.clear();
      runtime.wss.close();
      runtime.wss = null;
    }
    if (runtime.server) {
      runtime.server.close();
      runtime.server = null;
    }
    if (runtime.ipcServer) {
      for (const session of runtime.sessions.values()) {
        if (session.idleTimer) clearTimeout(session.idleTimer);
        session.socket?.end();
      }
      runtime.ipcServer.close();
      runtime.ipcServer = null;
    }
    if (runtime.discovery?.pid === process.pid) {
      if (readDiscovery()?.pid === process.pid) fs.unlinkSync(DISCOVERY_FILE);
      if (process.platform !== "win32" && fs.existsSync(IPC_PATH)) fs.unlinkSync(IPC_PATH);
    }
    runtime.peer?.end();
    runtime.peer = null;
    runtime.localSessionId = null;
    runtime.sessions.clear();
    unregisterInstance();
    mirrorUrl = "";
    tailscaleUrl = "";
    await childrenStopped;
  }

  // ═══════════════════════════════════════
  // /tau-stop and /tau-start commands
  // ═══════════════════════════════════════
  pi.registerCommand("taustop", {
    description: "Stop the Tau mirror server",
    handler: async (_args, ctx) => {
      if (!runtime.server && !runtime.peer) {
        ctx.ui.notify("Tau is not running", "warning");
        return;
      }
      await stopServer();
      ctx.ui.setStatus("mirror", "");
      ctx.ui.notify("Tau mirror server stopped", "info");
      console.log("[Mirror] Server stopped via /taustop");
    },
  });

  pi.registerCommand("taustart", {
    description: "Start the Tau mirror server",
    handler: async (_args, ctx) => {
      if (runtime.server || runtime.peer) {
        ctx.ui.notify(`Tau is already running at ${mirrorUrl}`, "warning");
        return;
      }
      if (startServer(ctx)) {
        ctx.ui.notify("Tau mirror server starting...", "info");
      }
    },
  });

  // ═══════════════════════════════════════
  // /qr command — show QR code to connect
  // ═══════════════════════════════════════
  pi.registerCommand("tau", {
    description: "Open Tau web UI in browser",
    handler: async (_args, ctx) => {
      if (!mirrorUrl) {
        ctx.ui.notify("Mirror server not running yet", "warning");
        return;
      }
      const { exec } = require("node:child_process");
      exec(`open "${mirrorUrl}"`);
      ctx.ui.notify(`Opened ${mirrorUrl}`, "info");
    },
  });

  pi.registerCommand("qr", {
    description: "Show QR code for Tau mirror URL",
    handler: async (_args, ctx) => {
      if (!mirrorUrl) {
        ctx.ui.notify("Mirror server not running yet", "warning");
        return;
      }
      const qrPageUrl = `${mirrorUrl}/api/qr`;
      ctx.ui.notify(`Tau: ${mirrorUrl}  •  QR: ${qrPageUrl}`, "info");
      // Open in default browser
      const { exec } = require("node:child_process");
      exec(`open "${qrPageUrl}"`);
    },
  });

  // ═══════════════════════════════════════
  // Event forwarding — subscribe to all Pi events
  // ═══════════════════════════════════════
  function startCompaction() {
    if (compactionActive === true) return;
    hostCompactionActive = true;
    compactionActive = true;
    broadcast({ type: "event", event: { type: "auto_compaction_start" } });
  }

  function endCompaction(event: JsonObject) {
    // Keep a still-held controller latched until the host is observed false.
    hostCompactionActive = hostIsCompacting(latestCtx);
    compactionActive = false;
    compactionSignal = null;
    broadcast({ type: "event", event: { ...event, type: "auto_compaction_end" } });
    finishManualCompaction?.(event);
  }

  // These are extension hooks; native AgentSession compaction events are not
  // part of the extension subscription contract on every host.
  pi.on("session_before_compact", async (event, ctx) => {
    latestCtx = ctx;
    startCompaction();
    const signal = event.signal;
    compactionSignal = signal;
    signal?.addEventListener("abort", () => {
      if (compactionSignal === signal) endCompaction({ aborted: true });
    }, { once: true });
  });
  pi.on("session_compact", async (event, ctx) => {
    latestCtx = ctx;
    endCompaction(event.accepted === false
      ? { accepted: false, error: event.rejectionCause }
      : { accepted: true, result: event.compactionEntry });
  });
  pi.on("session_compact_failed", async (event, ctx) => {
    latestCtx = ctx;
    endCompaction({ aborted: event.aborted, error: event.errorMessage });
  });

  const eventTypes = [
    "agent_start", "agent_end",
    "turn_start", "turn_end",
    "message_start", "message_update", "message_end",
    "tool_execution_start", "tool_execution_update", "tool_execution_end",
    "auto_compaction_start", "auto_compaction_end",
    "compaction_start", "compaction_end",
    "auto_retry_start", "auto_retry_end",
    "model_select", "agent_settled", "session_info_changed",
    "session_hold_changed", "held_wakes_released",
  ] as const;

  for (const eventType of eventTypes) {
    pi.on(eventType as any, async (event: any, ctx: ExtensionContext) => {
      latestCtx = ctx;
      broadcast(() => forwardEvent(eventType, event, ctx), eventType === "tool_execution_end" || eventType === "agent_end");
    });
  }

  function forwardEvent(eventType: typeof eventTypes[number], event: any, ctx: ExtensionContext): JsonObject {
      if (eventType === "compaction_start" || eventType === "auto_compaction_start") {
        hostCompactionActive = true;
        compactionActive = true;
      } else if (eventType === "compaction_end" || eventType === "auto_compaction_end") {
        hostCompactionActive = hostIsCompacting(ctx);
        compactionActive = false;
      }
      if (eventType === "agent_start") {
        streamStats = { count: 0, lastReceivedAt: null };
      } else if (eventType === "message_update" || eventType === "tool_execution_update") {
        streamStats = { count: streamStats.count + 1, lastReceivedAt: Date.now() };
      }
      if (eventType === "message_start" && event.message?.role === "assistant") {
        streamingMessage = event.message;
      } else if (eventType === "message_update") {
        streamingMessage = event.message;
      } else if (eventType === "message_end") {
        if (isObject(event.message)) recentMessages.push(event.message);
        if (event.message?.role === "assistant") streamingMessage = null;
      } else if (eventType === "tool_execution_start") {
        toolExecutions.set(event.toolCallId, {
          toolCallId: event.toolCallId, toolName: event.toolName, args: event.args,
          status: "pending", output: "", isError: false,
        });
      } else if (eventType === "tool_execution_update") {
        const tool = toolExecutions.get(event.toolCallId);
        if (tool) {
          tool.status = "streaming";
          tool.output = event.partialResult;
        }
      } else if (eventType === "tool_execution_end") {
        const tool = toolExecutions.get(event.toolCallId);
        if (tool) {
          tool.status = event.isError ? "error" : "complete";
          tool.output = event.result;
          tool.isError = !!event.isError;
        }
      } else if (eventType === "agent_start") {
        toolExecutions.clear();
        toolGeneration++;
      }
      const changedTools = new Set<string>();
      if (typeof event.toolCallId === "string") changedTools.add(event.toolCallId);
      if (isObject(event.message)) {
        if (typeof event.message.toolCallId === "string") changedTools.add(event.message.toolCallId);
        if (Array.isArray(event.message.content)) for (const block of event.message.content) {
          if (isObject(block) && block.type === "toolCall" && typeof block.id === "string") changedTools.add(block.id);
        }
      }
      for (const id of changedTools) {
        const revision = (toolRevisions.get(id) ?? 0) + 1;
        toolRevisions.set(id, revision);
      }

      // Forward event to all connected browser clients
      // Wrap in { type: "event", event: ... } to match the existing frontend protocol
      return {
        type: "event",
        event: {
          type: eventType, ...event,
          streamStats,
        },
      };
  }

  pi.on("session_start", async (_event, ctx) => {
    if (finishManualCompaction) endCompaction({ aborted: true });
    latestCtx = ctx;
    agents.bind({ sessionId: ctx.sessionManager.getSessionId(),
      file: ctx.sessionManager.getSessionFile() || "", epoch }, ctx.cwd);
    compactionActive = undefined;
    hostCompactionActive = hostIsCompacting(ctx);
    compactionSignal = null;
    streamStats = { count: 0, lastReceivedAt: null };
    // Update instance registry with new session file
    if (runtime.server) updateInstanceSession(ctx.sessionManager.getSessionFile() || "");
  });

  const onWakeSources = (value: unknown) => {
    if (!isObject(value) || typeof value.source !== "string" || typeof value.activeCount !== "number") return;
    wakeSources.set(value.source, value.activeCount);
    broadcast({ type: "event", event: { type: "wake_source_state", ...value } });
  };
  const unsubscribeWakeSources = pi.events.on("wake_source_state", onWakeSources);

  // ═══════════════════════════════════════
  // Build state snapshot for new connections
  // ═══════════════════════════════════════
  function buildStateSnapshot(
    ctx: ExtensionContext,
    saved: readonly unknown[],
    todoState: unknown,
    metadata: LiveMetadata,
    captured: unknown[],
  ): Snapshot & { entries: unknown[]; history: { before: number | null } } {
    // Get session entries for message history
    const entries: unknown[] = [...saved];
    for (let index = recentMessages.length - 1; index >= 0; index--) {
      const message = recentMessages[index];
      if (entries.some(entry => isObject(entry) && isObject(entry.message) &&
          (entry.message === message || (message.timestamp !== undefined &&
            entry.message.timestamp === message.timestamp && entry.message.role === message.role)))) {
        recentMessages.splice(index, 1);
      }
    }
    for (const message of recentMessages) entries.push({ type: "message", message });
    for (const entry of entries) captured.push(entry);
    const history = HistoryWindow.fromEntries(entries, false).page();
    const historyCalls = new Set<string>();
    const historyResults = new Set<string>();
    for (const entry of history.entries) {
      if (!isObject(entry) || entry.type !== "message" || !isObject(entry.message)) continue;
      const message = entry.message;
      if (message.role === "toolResult" && typeof message.toolCallId === "string") {
        historyResults.add(message.toolCallId);
      }
      if (message.role === "assistant" && Array.isArray(message.content)) {
        for (const block of message.content) {
          if (isObject(block) && block.type === "toolCall" && typeof block.id === "string") {
            historyCalls.add(block.id);
          }
        }
      }
    }

    // Get model info
    const model = ctx.model;
    const thinkingLevel = pi.getThinkingLevel();
    const sessionFile = ctx.sessionManager.getSessionFile() || "";

    // Context usage
    const contextUsage = ctx.getContextUsage();

    return {
      type: "mirror_sync",
      epoch, seq,
      cwd: ctx.cwd,
      ...history,
      todoState,
      ...agents.snapshot(),
      model,
      thinkingLevel,
      sessionFile,
      ...statusFor(ctx, metadata),
      contextUsage,
      streamingMessage,
      // Keep live/uncommitted state and tools whose call or result was paged out.
      toolExecutions: [...toolExecutions].filter(([toolCallId, tool]) =>
        (tool.status !== "complete" && tool.status !== "error") ||
        !historyCalls.has(toolCallId) || !historyResults.has(toolCallId)).map(([, tool]) => ({ ...tool })),
      pendingDialogs: [],
      startedAt: new Date().toISOString(),
    };
  }

  // ═══════════════════════════════════════
  // Handle commands from browser clients
  // ═══════════════════════════════════════
  function sendBrowserUserMessage(
    content: Parameters<ExtensionAPI["sendUserMessage"]>[0],
    options?: Parameters<ExtensionAPI["sendUserMessage"]>[1],
  ) {
    const text = typeof content === "string" ? content
      : content.filter(block => block.type === "text").map(block => block.text).join("\n");
    const skillCommand = /^\s*(?:\/skill:[a-zA-Z][\w:-]*|\$(?:skill:)?[a-zA-Z][\w:-]*)(?=\s|$)/.test(text)
      || /(?:^|\s)\$skill:[a-zA-Z][\w:-]*(?=\s|$)/.test(text);
    const send = () => pi.sendUserMessage(content, {
      ...options,
      ...(skillCommand ? { expandPromptTemplates: true } : {}),
    });
    // Native extension commands run before input hooks. Any prompt their handler
    // generates is programmatic, not the browser user's own submitted text.
    if (options?.expandPromptTemplates && text.startsWith("/") && !skillCommand) {
      send();
      return;
    }
    const input = {
      sessionId: latestCtx?.sessionManager.getSessionId(),
      send,
      handled: false,
    };
    // OMO attributes the real host input pipeline, preserving IDs, async hooks,
    // images and dispositions. Other hosts keep their normal send behavior.
    pi.events.emit("omo:send-user-input", input);
    if (!input.handled) send();
  }

  async function handleCommand(ws: WebSocket | Reply, command: any) {
    const id = command.id;
    const ctx = latestCtx;

    const success = (cmd: string, data?: any) => {
      const resp: any = { type: "response", command: cmd, success: true, id };
      if (data !== undefined) resp.data = data;
      return resp;
    };

    const error = (cmd: string, message: string) => {
      return { type: "response", command: cmd, success: false, error: message, id };
    };

    try {
      if (command.ownerEpoch !== undefined && (command.ownerEpoch !== epoch ||
          command.ownerFile !== (ctx?.sessionManager.getSessionFile() || ""))) {
        throw new ToolDetailsError("Session changed. Retry on the current session.", 409);
      }
      switch (command.type) {
        case "answer_question": {
          const input: JsonObject = command;
          const owner = questionOwner;
          const requestId = input.requestId;
          const question = typeof requestId === "string" ? questions.get(requestId) : undefined;
          const current = () => owner === questionOwner && ownsQuestions() && runtime.localSessionId === input.sessionId &&
            input.epoch === epoch && !!question && questions.get(question.requestId) === question;
          const refusal = !owner || process.env.TAU_WORKER_NONCE || typeof input.sessionId !== "string" ||
            input.sessionId !== runtime.localSessionId || !ownsQuestions() ? "unknown_owner" :
            input.epoch !== epoch ? "stale_epoch" : answerRefusal([...questions.values()], input);
          if (refusal || !owner || !question || typeof requestId !== "string") {
            sendTo(ws, { ...error("answer_question", refusal ?? "invalid_response"), sessionId: input.sessionId });
            break;
          }
          const control = await terminalQuestions(PI_AGENT_DIR, owner.sessionId, owner.file);
          const answer = input.cancelled === true
            ? { requestId, answers: {}, comment: undefined, cancelled: true }
            : { requestId, answers: input.answers, comment: input.comment, cancelled: undefined };
          const reply = await control?.respond(answer, current);
          const result = question.waitForAnswer === true && current() ? terminalResult(reply, ctx, answer) : reply;
          sendTo(ws, { ...(result?.success ? success("answer_question") :
            error("answer_question", result?.error ?? "question_control_unsupported")),
            sessionId: input.sessionId });
          break;
        }
        // ─── Prompting ───
        case "prompt": {
          if (ctx && !ctx.isIdle()) {
            const behavior = command.streamingBehavior || "steer";
            if (behavior === "steer") {
              sendBrowserUserMessage(command.message, { deliverAs: "steer" });
            } else {
              sendBrowserUserMessage(command.message, { deliverAs: "followUp" });
            }
          } else {
            // Build content with optional images
            if (command.images?.length) {
              const validMimes = ["image/png", "image/jpeg", "image/gif", "image/webp"];
              const content: any[] = [{ type: "text", text: command.message || "(see attached image)" }];
              for (const img of command.images) {
                if (!img.data || typeof img.data !== "string") {
                  console.error("[mirror-server] Skipping image: missing or invalid data");
                  continue;
                }
                // Strip data URL prefix if accidentally included
                const data = img.data.includes(",") ? img.data.split(",")[1] : img.data;
                const mimeType = (validMimes.includes(img.mimeType) ? img.mimeType : "image/png") as "image/png" | "image/jpeg" | "image/gif" | "image/webp";
                console.log(`[mirror-server] Image: mimeType=${mimeType}, dataLen=${data.length}, rawMimeType=${img.mimeType}`);
                const imageBlock = {
                  type: "image" as const,
                  data: data,
                  mimeType: mimeType,
                };
                // Defensive: verify mimeType is actually set (debug crash where it was missing)
                if (!imageBlock.mimeType) {
                  console.error(`[mirror-server] BUG: mimeType is falsy after assignment! img.mimeType=${img.mimeType}, falling back to image/png`);
                  imageBlock.mimeType = "image/png";
                }
                content.push(imageBlock);
              }
              // Only send content array if we actually have images, otherwise just text
              const hasImages = content.some((c: any) => c.type === "image");
              if (hasImages) {
                sendBrowserUserMessage(content);
              } else {
                sendBrowserUserMessage(command.message);
              }
            } else {
              sendBrowserUserMessage(command.message);
            }
          }
          sendTo(ws, success("prompt"));
          break;
        }

        case "steer": {
          sendBrowserUserMessage(command.message, { deliverAs: "steer" });
          sendTo(ws, success("steer"));
          break;
        }

        case "follow_up": {
          sendBrowserUserMessage(command.message, { deliverAs: "followUp" });
          sendTo(ws, success("follow_up"));
          break;
        }

        case "abort": {
          if (ctx) ctx.abort();
          sendTo(ws, success("abort"));
          break;
        }

        // ─── State ───
        case "get_state": {
          if (!ctx) {
            sendTo(ws, error("get_state", "No context available"));
            break;
          }
          const owner = currentSession(ctx);
          const title = pi.getSessionName();
          const sessionName = pendingRead(title) ? await title : title;
          owner.check();
          const model = ctx.model;
          const compactionSettings = "getCompactionSettings" in ctx && typeof ctx.getCompactionSettings === "function"
            ? ctx.getCompactionSettings() : null;
          const state = {
            model,
            thinkingLevel: pi.getThinkingLevel(),
            isStreaming: !ctx.isIdle(),
            sessionFile: ctx.sessionManager.getSessionFile(),
            sessionName,
            autoCompactionEnabled: isObject(compactionSettings) && typeof compactionSettings.enabled === "boolean"
              ? compactionSettings.enabled : null,
            autoCompactionSupported: false,
          };
          sendTo(ws, success("get_state", state));
          break;
        }

        case "get_messages": {
          if (!ctx) {
            sendTo(ws, error("get_messages", "No context available"));
            break;
          }
          const owner = currentSession(ctx);
          const read = ctx.sessionManager.getEntries();
          const entries = pendingRead(read) ? await read : read;
          owner.check();
          sendTo(ws, success("get_messages", { entries }));
          break;
        }

        // ─── Model ───
        case "get_available_models": {
          if (!ctx) {
            sendTo(ws, error("get_available_models", "No context available"));
            break;
          }
          const models = await ctx.modelRegistry.getAvailable();
          sendTo(ws, success("get_available_models", { models }));
          break;
        }

        case "set_model": {
          if (!ctx) {
            sendTo(ws, error("set_model", "No context available"));
            break;
          }
          const models = await ctx.modelRegistry.getAvailable();
          const model = models.find(
            (m: any) => m.provider === command.provider && m.id === command.modelId
          );
          if (!model) {
            sendTo(ws, error("set_model", `Model not found: ${command.provider}/${command.modelId}`));
            break;
          }
          const ok = await pi.setModel(model);
          if (!ok) {
            sendTo(ws, error("set_model", "No API key for this model"));
            break;
          }
          sendTo(ws, success("set_model", model));
          break;
        }

        case "cycle_model": {
          // Extension API doesn't have cycleModel directly
          // Workaround: get available models, find current, pick next
          if (!ctx) {
            sendTo(ws, success("cycle_model", null));
            break;
          }
          const availModels = await ctx.modelRegistry.getAvailable();
          const currentModel = ctx.model;
          if (!currentModel || availModels.length <= 1) {
            sendTo(ws, success("cycle_model", null));
            break;
          }
          const idx = availModels.findIndex(
            (m: any) => m.provider === currentModel.provider && m.id === currentModel.id
          );
          const nextModel = availModels[(idx + 1) % availModels.length];
          await pi.setModel(nextModel);
          sendTo(ws, success("cycle_model", {
            model: nextModel,
            thinkingLevel: pi.getThinkingLevel(),
          }));
          break;
        }

        // ─── Thinking ───
        case "cycle_thinking_level": {
          // Resolve the host's own model rules, including models without a level map.
          const { getSupportedThinkingLevels }: typeof import("@mariozechner/pi-ai") = require("@mariozechner/pi-ai");
          const levels = ctx?.model ? getSupportedThinkingLevels(ctx.model) : [];
          const current = pi.getThinkingLevel();
          if (levels.length > 0) {
            const next = levels[(levels.indexOf(current) + 1) % levels.length];
            if (next && next !== current) pi.setThinkingLevel(next);
          }
          sendTo(ws, success("cycle_thinking_level", { level: pi.getThinkingLevel() }));
          break;
        }

        case "set_thinking_level": {
          pi.setThinkingLevel(command.level);
          sendTo(ws, success("set_thinking_level"));
          break;
        }

        // ─── Session ───
        case "get_session_stats": {
          if (!ctx) {
            sendTo(ws, error("get_session_stats", "No context available"));
            break;
          }
          const owner = currentSession(ctx);
          const usage = ctx.getContextUsage();
          const read = ctx.sessionManager.getEntries();
          const entries = pendingRead(read) ? await read : read;
          owner.check();
          let userMessages = 0, assistantMessages = 0, toolCalls = 0;
          for (const e of entries) {
            if (e.type === "message") {
              if (e.message?.role === "user") userMessages++;
              else if (e.message?.role === "assistant") assistantMessages++;
              else if (e.message?.role === "toolResult") toolCalls++;
            }
          }
          sendTo(ws, success("get_session_stats", {
            sessionFile: owner.file,
            userMessages,
            assistantMessages,
            toolCalls,
            totalMessages: entries.length,
            tokens: usage ? { input: usage.tokens, total: usage.tokens } : null,
          }));
          break;
        }

        case "set_session_name": {
          const name = command.name?.trim();
          if (!name) {
            sendTo(ws, error("set_session_name", "Name cannot be empty"));
            break;
          }
          const renamed = pi.setSessionName(name);
          if (pendingRead(renamed)) await renamed;
          sendTo(ws, success("set_session_name"));
          break;
        }

        case "set_auto_compaction": {
          sendTo(ws, error("set_auto_compaction", "This host does not support changing automatic compaction"));
          break;
        }

        case "compact": {
          if (!ctx) {
            sendTo(ws, error("compact", "No context available"));
            break;
          }
          if (finishManualCompaction || isCompacting(ctx)) {
            sendTo(ws, error("compact", "Compaction is already in progress"));
            break;
          }
          if (!ctx.isIdle()) {
            sendTo(ws, error("compact", "Wait for the current response before compacting"));
            break;
          }
          await new Promise<void>(resolve => {
            const finish = (event: JsonObject) => {
              if (finishManualCompaction !== finish) return;
              finishManualCompaction = null;
              const failure = event.error || (event.aborted ? "Compaction stopped" : null);
              sendTo(ws, failure ? error("compact", String(failure)) : success("compact", event.result));
              resolve();
            };
            finishManualCompaction = finish;
            startCompaction();
            try {
              ctx.compact({
                customInstructions: command.customInstructions,
                onComplete: result => {
                  if (finishManualCompaction === finish) endCompaction({ result });
                },
                onError: err => {
                  if (finishManualCompaction === finish) endCompaction({ error: err.message });
                },
              });
            } catch (err: unknown) {
              endCompaction({ error: err instanceof Error ? err.message : String(err) });
            }
          });
          break;
        }

        case "export_html": {
          if (!ctx) {
            sendTo(ws, error("export_html", "No context available"));
            break;
          }
          try {
            const sessionFile = ctx.sessionManager.getSessionFile();
            if (!sessionFile) throw new Error("No session file to export");
            const { execSync } = require("node:child_process");
            const args = command.outputPath
              ? `"${sessionFile}" "${command.outputPath}"`
              : `"${sessionFile}"`;
            const output = execSync(`pi --export ${args}`, { cwd: process.cwd(), timeout: 30000, encoding: "utf-8" });
            // pi prints the output path
            const result = output.trim().split("\n").pop() || sessionFile.replace(".jsonl", ".html");
            sendTo(ws, success("export_html", { path: result }));
          } catch (e: any) {
            sendTo(ws, error("export_html", e.message));
          }
          break;
        }

        // ─── Commands & Files ───
        case "get_commands": {
          sendTo(ws, success("get_commands", { commands: pi.getCommands() }));
          break;
        }

        case "run_slash_command": {
          if (!ctx) {
            sendTo(ws, error("run_slash_command", "No context available"));
            break;
          }
          const text = typeof command.message === "string" ? command.message.trim() : "";
          const match = /^\/([^\s]+)(?:\s|$)/.exec(text);
          if (!match || !pi.getCommands().some((entry) => entry.name === match[1])) {
            sendTo(ws, error("run_slash_command", "Unknown command. Open Commands to see available commands."));
            break;
          }
          if (command.images?.length) {
            sendTo(ws, error("run_slash_command", "Send attachments separately from commands."));
            break;
          }
          sendBrowserUserMessage(text, {
            expandPromptTemplates: true,
            ...(ctx.isIdle() ? {} : { deliverAs: "followUp" as const }),
          });
          sendTo(ws, success("run_slash_command"));
          break;
        }

        // ─── Sync ───
        case "mirror_sync_request": {
          if (typeof command.legacyEvents === "boolean") legacyEvents = command.legacyEvents;
          if (command.deliveryOnly === true) {
            sendTo(ws, { type: "response", success: true });
            break;
          }
          if (ctx) {
            const owner = currentSession(ctx);
            if (command.statusOnly === true) {
              const status = await inPublicationOrder(() => mapRead(readLiveMetadata(ctx, owner), metadata => {
                owner.check();
                return { type: "mirror_sync", sessionFile: owner.file, cwd: ctx.cwd, epoch, seq,
                  entries: [], ...statusFor(ctx, metadata) };
              }));
              owner.check();
              sendTo(ws, status);
              break;
            }
            const file = await fs.promises.open(owner.file, "r");
            try {
              const conversation = command.view === CONVERSATION_VIEW;
              const capture = inPublicationOrder(() => {
                owner.check();
                return mapRead(readTodoState(ctx, owner.current), todoState => {
                  owner.check();
                  return mapRead(pi.getSessionName(), sessionName => {
                    owner.check();
                    // Keep the synchronous observation atomic. A disk-backed read
                    // may yield; reject rather than mix entries with a moving extent.
                    const source = fileSource(file);
                    checkHistoryPath(owner.file, source);
                    const projection = conversation && !recentMessages.length
                      ? projectSession(ctx.sessionManager, owner.sessionId) : undefined;
                    const read = projection
                      ? projection.then(value => persistedPage(file, value, id => ctx.sessionManager.getEntry(id)))
                      : undefined;
                    return mapRead(read, tail => mapRead(tail?.entries ?? ctx.sessionManager.getEntries(), entries => {
                      owner.check();
                      if (fileSource(file).endByte !== source.endByte) {
                        throw new HistoryCursorError("Saved history is changing. Retry preparing the session.", 409);
                      }
                      checkHistoryPath(owner.file, source);
                      const saved = { source, entries: [...entries] };
                      const captured: unknown[] = [];
                      const metadata = { sessionName, lifecycle: tail?.lifecycle ?? lifecycleState(entries, owner.sessionId) };
                      const snapshot = buildStateSnapshot(ctx, saved.entries, todoState, metadata, captured);
                      const tools = conversation ? liveSummaryPage() : null;
                      const projectedStream = conversation ? projectTools(snapshot.streamingMessage, liveSummary) : null;
                      const liveTools = new Map(conversation ? [...toolExecutions].map(([id, tool]) =>
                        [id, { ...tool, revision: toolRevisions.get(id) ?? 0 }] as const) : []);
                      return { saved, captured, snapshot, tools, projectedStream, liveTools, tail };
                    }));
                  });
                });
              });
              const { saved, captured, snapshot, tools, projectedStream, liveTools, tail } =
                pendingRead(capture) ? await capture : capture;
              if (tools) {
                const page = tail ? await conversationPage({ file, filePath: owner.file, ...tail, epoch, liveTools })
                  : await conversationSnapshot({ file, filePath: owner.file, saved, captured,
                  epoch, liveTools, transientKey(entry, ordinal) {
                    const identity = isObject(entry) && isObject(entry.message) ? entry.message : entry;
                    if (!isObject(identity)) return `${epoch}:${ordinal}`;
                    let stable = transientOrdinals.get(identity);
                    if (stable === undefined) { stable = nextTransientOrdinal++; transientOrdinals.set(identity, stable); }
                    return `${epoch}:${stable}`;
                  } });
                owner.check();
                checkHistoryPath(owner.file, saved.source);
                sendTo(ws, { ...snapshot, ...page, streamingMessage: projectedStream,
                  toolExecutions: tools.toolExecutions, toolHistory: { before: tools.before } });
              } else {
                const history = await resolveSnapshotHistory(file, saved, snapshot.entries, snapshot.history.before);
                owner.check();
                checkHistoryPath(owner.file, saved.source);
                sendTo(ws, { ...snapshot, history });
              }
            } finally {
              await file.close();
            }
          } else {
            sendTo(ws, { type: "mirror_sync", entries: [], model: null, todoState: null });
          }
          break;
        }

        case "tool_details_request": {
          if (!ctx || command.epoch !== epoch) throw new ToolDetailsError("Stale tool owner", 409);
          const owner = currentSession(ctx);
          const input = parseDetailInput(command.input);
          const read = ctx.sessionManager.getEntries();
          const entries = pendingRead(read) ? await read : read;
          owner.check();
          sendTo(ws, { type: "tool_details", payload: detailPayload(input, currentToolBody(input.toolCallId, entries)) });
          break;
        }

        case "tool_summaries_request": {
          if (command.epoch !== epoch) throw new ToolDetailsError("Stale tool owner", 409);
          if (command.generation !== String(toolGeneration)) throw new ToolDetailsError("Stale tool summaries", 409);
          if (typeof command.before !== "number" || !Number.isSafeInteger(command.before) || command.before < 0) {
            throw new ToolDetailsError("Malformed summary cursor", 400);
          }
          sendTo(ws, { type: "tool_summaries", ...liveSummaryPage(command.before) });
          break;
        }

        // ─── Auth ───
        case "get_auth": {
          sendTo(ws, success("get_auth", { configured: AUTH_CONFIGURED, enabled: authEnabled }));
          break;
        }

        case "set_auth": {
          if (!AUTH_CONFIGURED) {
            sendTo(ws, error("set_auth", "No credentials configured. Set tau.user and tau.pass in ~/.omo/agent/settings.json"));
            break;
          }
          authEnabled = !!command.enabled;
          saveTauSetting("authEnabled", authEnabled);
          broadcast({ type: "event", event: { type: "auth_changed", enabled: authEnabled } });
          sendTo(ws, success("set_auth", { enabled: authEnabled }));
          break;
        }

        default: {
          sendTo(ws, error(command.type, `Unknown command: ${command.type}`));
        }
      }
    } catch (e: unknown) {
      sendTo(ws, { ...error(command.type || "unknown", e instanceof Error ? e.message : String(e)),
        ...(e instanceof ToolDetailsError || e instanceof HistoryCursorError ? { status: e.status } : {}) });
    }
  }

  async function serveToolRequest(req: http.IncomingMessage, res: http.ServerResponse, summaries: boolean) {
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += bytes.length;
        if (size > 64 * 1024) throw new ToolDetailsError("Detail request too large", 400);
        chunks.push(bytes);
      }
      const input: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (summaries) {
        if (!isObject(input) || typeof input.sessionId !== "string" || typeof input.epoch !== "string") {
          throw new ToolDetailsError("Malformed summary request", 400);
        }
        const ref = runtime.toolAuthority.verify(input.before);
        if (ref.kind !== "summaries") throw new ToolDetailsError("Wrong reference kind", 403);
        const session = [...runtime.sessions.values()].find(item => item.sessionId === input.sessionId);
        if (!session || !session.connected || ref.epoch !== input.epoch || session.snapshot.epoch !== ref.epoch) {
          throw new ToolDetailsError("Stale tool owner", 409);
        }
        if (fileKey(ref.file) !== fileKey(session.sessionFile)) throw new ToolDetailsError("Foreign summary reference", 403);
        const result = await requestSession(session, { type: "tool_summaries_request", epoch: ref.epoch,
          before: ref.block, generation: ref.toolCallId });
        if (result.success === false) throw new ToolDetailsError(String(result.error), result.status === 400 ? 400 : 409);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(sealedMessage({ toolExecutions: result.toolExecutions, before: result.before })));
        return;
      }
      const request = parseDetailInput(input);
      const references: ToolDescriptor[] = [];
      for (const [kind, token] of [["call", request.callRef], ["result", request.resultRef], ["live", request.liveRef]]) {
        if (token === undefined) continue;
        const ref = runtime.toolAuthority.verify(token);
        if (ref.kind !== kind || ref.toolCallId !== request.toolCallId) throw new ToolDetailsError("Mixed tool references", 403);
        references.push(ref);
      }
      if (!references.length) throw new ToolDetailsError("Tool reference required", 400);
      const file = await canonicalSession(request.sessionFile, SESSIONS_DIR);
      for (const ref of references) {
        if (fileKey(ref.file) !== fileKey(file)) throw new ToolDetailsError("Foreign tool reference", 403);
      }
      const body: JsonObject = {};
      let live: ToolDescriptor | undefined;
      for (const ref of references) {
        if (ref.kind === "live") { live = ref; continue; }
        const record = await runtime.toolAuthority.read(ref, file);
        if (ref.kind === "call") body.args = record.arguments;
        else { body.output = record; body.isError = record.isError === true; }
      }
      let payload: JsonObject;
      if (live) {
        const session = runtime.sessions.get(fileKey(file));
        if (!session?.connected || session.snapshot.epoch !== live.epoch) throw new ToolDetailsError("Stale tool owner", 409);
        const result = await requestSession(session, { type: "tool_details_request", epoch: live.epoch, input: request });
        if (result.success === false) throw new ToolDetailsError(String(result.error), result.status === 404 ? 404 : 409);
        if (!isObject(result.payload)) throw new ToolDetailsError("Tool not found", 404);
        payload = result.payload;
      } else payload = detailPayload(request, body);
      if (request.mode === "view") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      } else {
        res.writeHead(200, { "Content-Type": String(payload.contentType),
          ...(request.mode === "copy" ? {} : { "Content-Disposition": "attachment" }) });
        res.end(typeof payload.data === "string" ? Buffer.from(payload.data, "base64") : String(payload.text));
      }
    } catch (error: unknown) {
      res.writeHead(error instanceof ToolDetailsError ? error.status : error instanceof SyntaxError ? 400 : 500,
        { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  }

  // ═══════════════════════════════════════
  // Static file server
  // ═══════════════════════════════════════
  function serveStaticFile(req: http.IncomingMessage, res: http.ServerResponse) {
    let urlPath = (req.url || "/").split("?")[0];

    // Auth gate — exempt /api/health for monitoring
    if (authEnabled && urlPath !== "/api/health" && !checkBasicAuth(req)) {
      sendAuthRequired(res);
      return;
    }

    // Handle API routes
    if (urlPath.startsWith("/api/")) {
      handleApiRoute(req, res, urlPath);
      return;
    }

    // Default to index.html
    if (urlPath === "/") urlPath = "/index.html";

    const filePath = path.join(STATIC_DIR, urlPath);

    // Security: prevent directory traversal
    if (!filePath.startsWith(STATIC_DIR)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    // Check file exists
    fs.stat(filePath, (err, stats) => {
      if (err || !stats.isFile()) {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || "application/octet-stream";

      res.writeHead(200, { "Content-Type": contentType });
      fs.createReadStream(filePath).pipe(res);
    });
  }

  // ═══════════════════════════════════════
  // API routes (sessions list, etc.)
  // ═══════════════════════════════════════
  async function serveLocalFile(req: http.IncomingMessage, res: http.ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
    const fail = (status: number, message: string) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: message }));
    };
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      fail(405, "Method not allowed");
      return;
    }
    function runtimePath(url: URL) {
      const sessionId = url.searchParams.get("sessionId");
      if (!sessionId) { fail(400, "sessionId required"); return; }
      const session = [...runtime.sessions.values()].find(value => value.sessionId === sessionId);
      if (!session) { fail(404, "Unknown session"); return; }
      const input = url.searchParams.get("path");
      if (!input || input.includes("\0")) { fail(400, "Invalid file path"); return; }
      let localPath = input;
      if (/^file:/i.test(localPath)) {
        const fileUrl = new URL(localPath);
        if ((fileUrl.hostname && fileUrl.hostname !== "localhost") || /^[\\/]{2}/.test(fileUrl.pathname)) {
          fail(400, "Network paths are not supported"); return;
        }
        if (fileUrl.search || fileUrl.hash) { fail(400, "Invalid file URL"); return; }
        localPath = fileURLToPath(fileUrl);
      }
      const isNetworkPath = (value: string) => /^[\\/]{2}/.test(value);
      if (isNetworkPath(localPath)) { fail(400, "Network paths are not supported"); return; }
      if (localPath.includes("\0")) { fail(400, "Invalid file path"); return; }
      // A drive-relative path (C:foo) must never inherit the process's drive cwd.
      if (/^[a-z][a-z\d+.-]*:/i.test(localPath) && !/^[a-z]:[/\\]/i.test(localPath)) {
        fail(400, "Expected a local file path"); return;
      }
      const expanded = localPath === "~" ? USER_HOME
        : /^~[/\\]/.test(localPath) ? path.join(USER_HOME, localPath.slice(2)) : localPath;
      const filePath = path.resolve(session.cwd, expanded);
      if (isNetworkPath(filePath)) { fail(400, "Network paths are not supported"); return; }
      return filePath;
    }

    let file: fs.promises.FileHandle | undefined;
    try {
      const url = new URL(req.url || "/", "http://localhost");
      decodeURIComponent(url.search);
      const download = url.searchParams.get("download") === "1";
      let filePath: string;
      let expected: fs.Stats | undefined;
      if (url.pathname === "/api/generated-image") {
        const request = generatedImageRequest(url.searchParams);
        if (!request) { fail(400, "Invalid image request"); return; }
        const image = await resolveGeneratedImage(SESSIONS_DIR, request);
        if (!image) { fail(403, "Image not available for this message"); return; }
        filePath = image.filePath;
        expected = image.stat;
      } else {
        const local = runtimePath(url);
        if (!local) return;
        filePath = local;
        if (!(await fs.promises.stat(filePath)).isFile()) { fail(400, "Path is not a regular file"); return; }
      }
      file = await fs.promises.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      const stat = await file.stat();
      if (res.destroyed) return;
      if (expected && (stat.dev !== expected.dev || stat.ino !== expected.ino)) {
        fail(403, "Image changed"); return;
      }
      if (!stat.isFile()) { fail(400, "Path is not a regular file"); return; }
      const ext = path.extname(filePath).toLowerCase();
      const types: Record<string, string> = {
        ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
        ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif",
        ".bmp": "image/bmp", ".ico": "image/x-icon", ".pdf": "application/pdf",
        ".svg": "image/svg+xml", ".html": "text/html", ".htm": "text/html",
        ".xml": "application/xml",
      };
      const plainText = /\.(txt|md|markdown|log|csv|tsv|json|jsonl|yaml|yml|toml|ini|js|mjs|cjs|ts|tsx|jsx|css|py|sh|rs|go|java|c|h|cpp)$/i.test(filePath);
      const contentType = plainText ? "text/plain; charset=utf-8" : types[ext] || "application/octet-stream";
      const inline = plainText || contentType === "application/pdf" ||
        (contentType.startsWith("image/") && ext !== ".svg");
      const filename = path.basename(filePath);
      const fallback = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
      const encoded = encodeURIComponent(filename).replace(/['()*]/g,
        character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
      res.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": stat.size,
        "Content-Disposition": `${download || !inline ? "attachment" : "inline"}; filename="${fallback}"; filename*=UTF-8''${encoded}`,
      });
      if (req.method === "HEAD") res.end();
      else await pipeline(file.createReadStream({ autoClose: false }), res);
    } catch (error: unknown) {
      if (res.destroyed) return;
      if (res.headersSent) { res.destroy(error instanceof Error ? error : undefined); return; }
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (error instanceof ToolDetailsError) fail(error.status, "Session not available");
      else if (error instanceof URIError || error instanceof TypeError) fail(400, "Invalid file path");
      else if (code === "ENOENT" || code === "ENOTDIR") fail(404, "File not found");
      else if (code === "EACCES" || code === "EPERM") fail(403, "File is not accessible");
      else if (code === "EISDIR" || code === "EINVAL" || code === "ENAMETOOLONG") fail(400, "Invalid file path");
      else fail(500, "Could not read file");
    } finally {
      await file?.close();
    }
  }

  function handleApiRoute(req: http.IncomingMessage, res: http.ServerResponse, urlPath: string) {
    // CORS headers
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
      res.writeHead(200);
      res.end();
      return;
    }

    if (urlPath === "/api/file" || urlPath === "/api/generated-image") {
      void serveLocalFile(req, res);
      return;
    }

    if (urlPath === "/api/qr") {
      if (!mirrorUrl) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Server not ready" }));
        return;
      }
      const qrPromises = [QRCode.toDataURL(mirrorUrl, { width: 256, margin: 2 })];
      if (tailscaleUrl) qrPromises.push(QRCode.toDataURL(tailscaleUrl, { width: 256, margin: 2 }));
      Promise.all(qrPromises).then((dataUrls: string[]) => {
        const tsSection = tailscaleUrl && dataUrls[1]
          ? `<p style="margin-top:24px;color:rgba(255,255,255,0.3);font-size:11px">TAILSCALE</p><img src="${dataUrls[1]}" width="256" height="256" alt="Tailscale QR"><a href="${tailscaleUrl}">${tailscaleUrl}</a>`
          : "";
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!DOCTYPE html>
<html><head><meta name="viewport" content="width=device-width"><title>Tau — Connect</title>
<style>body{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#131316;color:#fff;font-family:-apple-system,sans-serif}
img{border-radius:12px}a{color:#b87a5c;font-size:18px;margin-top:16px}p{color:rgba(255,255,255,0.5);font-size:13px;margin-top:8px}</style>
</head><body><p style="color:rgba(255,255,255,0.3);font-size:11px">LAN</p><img src="${dataUrls[0]}" width="256" height="256" alt="QR Code"><a href="${mirrorUrl}">${mirrorUrl}</a>${tsSection}<p style="margin-top:16px">Scan to open Tau on your phone</p></body></html>`);
      }).catch((e: any) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: e.message }));
      });
      return;
    }

    if (urlPath === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", mode: "mirror", mirrorUrl, tailscaleUrl: tailscaleUrl || undefined, platform: process.platform }));
      return;
    }

    if (urlPath === "/api/workspace" && req.method === "GET") {
      const sessionId = new URL(req.url || "/", "http://localhost").searchParams.get("sessionId");
      const session = [...runtime.sessions.values()].find(value => value.sessionId === sessionId);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        cwd: session?.cwd || runtime.local?.metadata().cwd || process.cwd(),
        sessionFile: session?.sessionFile || runtime.local?.metadata().sessionFile,
      }));
      return;
    }

    if (urlPath === "/api/sessions/new" && req.method === "POST") {
      if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}` &&
          req.headers.origin !== `https://${req.headers.host}`) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Create chats from the Tau page on this server" }));
        return;
      }
      let body = "";
      let tooLarge = false;
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        if (tooLarge) return;
        body += chunk;
        if (body.length > 16384) {
          tooLarge = true;
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Request is too large" }));
        }
      });
      req.on("end", async () => {
        if (tooLarge) return;
        let cwd: string;
        try {
          const input: unknown = JSON.parse(body);
          if (!input || typeof input !== "object" ||
              !("directory" in input) || typeof input.directory !== "string" ||
              !input.directory.trim() ||
              ("createDirectory" in input && typeof input.createDirectory !== "boolean")) {
            throw new Error("Choose a workspace directory");
          }
          const directory = input.directory.trim();
          const expanded = directory === "~" ? USER_HOME
            : /^~[/\\]/.test(directory) ? path.join(USER_HOME, directory.slice(2)) : directory;
          if (!path.isAbsolute(expanded)) throw new Error("Enter an absolute directory path");
          if ("createDirectory" in input && input.createDirectory === true) {
            fs.mkdirSync(expanded, { recursive: true });
          }
          if (!fs.statSync(expanded).isDirectory()) throw new Error("Path is not a directory");
          cwd = fs.realpathSync(expanded);
        } catch (error: unknown) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : "Invalid workspace" }));
          return;
        }
        try {
          const session = await createWorkspaceSession(cwd);
          if (res.destroyed) {
            if (session.child) void closeWorker(session.child).catch(reportWorkerCleanup);
            return;
          }
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            sessionId: session.sessionId, sessionFile: session.sessionFile, cwd: session.cwd,
          }));
        } catch (error: unknown) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : "Could not start chat" }));
        }
      });
      return;
    }

    // File preview — serve image bytes for thumbnail display in the browser
    if ((urlPath === "/api/file/preview" || urlPath.startsWith("/api/file/preview?")) && req.method === "GET") {
      const previewUrl = new URL(`http://localhost${req.url}`);
      const filePath = previewUrl.searchParams.get("path");
      if (!filePath) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "path required" }));
        return;
      }
      const IMAGE_PREVIEW_MIMES: Record<string, string> = {
        png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
        gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", ico: "image/x-icon",
      };
      const ext = path.extname(filePath).toLowerCase().slice(1);
      const mimeType = IMAGE_PREVIEW_MIMES[ext];
      if (!mimeType) {
        res.writeHead(415, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not a previewable image" }));
        return;
      }
      try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) throw new Error("Not a file");
        res.writeHead(200, { "Content-Type": mimeType, "Cache-Control": "max-age=60" });
        fs.createReadStream(filePath).pipe(res);
      } catch (err: any) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    if (urlPath === "/api/instances") {
      res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
      res.end(JSON.stringify({
        instances: getRunningInstances(),
        sessions: [...runtime.sessions.values()].map(sessionDescriptor),
      }));
      return;
    }

    if (urlPath === "/api/projects" && req.method === "GET") {
      serveProjectsList(res);
      return;
    }

    if (urlPath === "/api/projects/launch" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      req.on("end", () => {
        try {
          const { path: projectPath } = JSON.parse(body);
          if (!projectPath || typeof projectPath !== "string") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "path required" }));
            return;
          }
          // Resolve ~ in path
          const resolved = projectPath.startsWith("~")
            ? path.join(process.env.HOME || "", projectPath.slice(1))
            : projectPath;
          if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Directory not found" }));
            return;
          }
          const { execSync } = require("node:child_process");
          const escaped = resolved.replace(/'/g, "'\\''");
          execSync(`osascript -e 'tell app "iTerm2" to create window with default profile command "cd '"'"'${escaped}'"'"' && pi"'`);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        } catch (e: any) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }

    if (urlPath === "/api/sessions" && req.method === "GET") {
      serveSessionsList(res);
      return;
    }

    // Full-text search across sessions
    if (urlPath.startsWith("/api/search") && req.method === "GET") {
      const searchUrl = new URL(`http://localhost${req.url}`);
      const q = searchUrl.searchParams.get("q") || "";
      serveSearch(res, q);
      return;
    }

    // File browser: list directory
    if (urlPath === "/api/files" || urlPath.startsWith("/api/files?")) {
      if (req.method !== "GET") { res.writeHead(405); res.end(); return; }
      try {
        const filesUrl = new URL(`http://localhost${req.url}`);
        const sessionId = filesUrl.searchParams.get("sessionId");
        const selected = [...runtime.sessions.values()].find(value => value.sessionId === sessionId);
        const workspace = selected?.cwd || runtime.local?.metadata().cwd || process.cwd();
        const explicitPath = filesUrl.searchParams.get("path");
        const directoriesOnly = filesUrl.searchParams.get("directories") === "1";
        let prefix = "";
        let dirPath = explicitPath || workspace;
        if (directoriesOnly) {
          const typed = explicitPath?.trim() || workspace;
          const expanded = typed === "~" ? USER_HOME
            : /^~[/\\]/.test(typed) ? path.join(USER_HOME, typed.slice(2)) : typed;
          dirPath = path.resolve(workspace, /^[A-Za-z]:$/.test(expanded) ? expanded + path.sep : expanded);
          if (!/[/\\]$/.test(typed) && (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory())) {
            prefix = path.basename(dirPath);
            dirPath = path.dirname(dirPath);
          }
        }
        serveFileList(res, dirPath, directoriesOnly, prefix);
      } catch (err: any) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    // File browser: open file natively
    if (urlPath === "/api/open" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      req.on("end", async () => {
        try {
          const { filePath: fp } = JSON.parse(body);
          if (!fp || typeof fp !== "string") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "filePath required" }));
            return;
          }
          const { execFile } = await import("node:child_process");
          if (process.platform === "win32") {
            const { exec } = await import("node:child_process");
            const safe = fp.replace(/'/g, "''").replace(/"/g, '');
            exec(`powershell -NoProfile -WindowStyle Hidden -Command "& { $wsh = New-Object -ComObject WScript.Shell; $wsh.Run('explorer \\"${safe}\\"', 1, $false) }"`, (err) => {
              if (err) console.error("[Mirror] open failed:", err.message);
            });
          } else if (process.platform === "darwin") {
            execFile("open", [fp], (err) => {
              if (err) console.error("[Mirror] open failed:", err.message);
            });
          } else {
            execFile("xdg-open", [fp], (err) => {
              if (err) console.error("[Mirror] open failed:", err.message);
            });
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        } catch (err: any) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    // Session file endpoint: /api/sessions/:dirName/:file
    if ((urlPath === "/api/tool-details" || urlPath === "/api/tool-summaries") && req.method === "POST") {
      void serveToolRequest(req, res, urlPath === "/api/tool-summaries");
      return;
    }

    const sessionMatch = urlPath.match(/^\/api\/sessions\/([^/]+)\/([^/]+)$/);
    if (sessionMatch && req.method === "GET") {
      void serveSessionFile(req, res, sessionMatch[1], sessionMatch[2]);
      return;
    }

    // RPC proxy — handle via WebSocket command handler
    if (urlPath === "/api/rpc" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      req.on("end", async () => {
        try {
          const command: unknown = JSON.parse(body);
          if (!isObject(command) || typeof command.type !== "string") throw new Error("Invalid session command");
          // Only the browser composer sends person input over its WebSocket.
          delete command.origin;
          const response = await routeCommand(command);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(response));
        } catch (e: any) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }

    if (urlPath === "/api/sessions/switch" && req.method === "POST") {
      if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}` &&
          req.headers.origin !== `https://${req.headers.host}`) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Open sessions from the Tau page on this server" }));
        return;
      }
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      req.on("end", async () => {
        try {
          const input: unknown = JSON.parse(body);
          if (!isObject(input) || typeof input.sessionFile !== "string") throw new Error("Choose a session file");
          const session = await openSession(input.sessionFile);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ sessionId: session.sessionId, sessionFile: session.sessionFile, cwd: session.cwd }));
        } catch (error: unknown) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        }
      });
      return;
    }

    // Session delete
    if (urlPath === "/api/sessions/delete" && req.method === "POST") {
      if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}` &&
          req.headers.origin !== `https://${req.headers.host}`) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Delete sessions from the Tau page on this server" }));
        return;
      }
      let body = "";
      req.setEncoding("utf8");
      req.on("data", chunk => { if (body.length <= 65536) body += chunk; });
      req.on("end", async () => {
        try {
          if (body.length > 65536) throw new SessionDeleteError(400, "Request is too large");
          const input: unknown = JSON.parse(body);
          if (!isObject(input) || typeof input.filePath !== "string" || !input.filePath) {
            throw new SessionDeleteError(400, "Choose a session file");
          }
          await deleteSession(input.filePath);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true }));
        } catch (error) {
          const status = error instanceof SessionDeleteError ? error.status : error instanceof SyntaxError ? 400 : 500;
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error instanceof SessionDeleteError ? error.message : "Could not delete session" }));
        }
      });
      return;
    }

    // Memoryd check
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  }

  // ═══════════════════════════════════════
  // Sessions list endpoint
  // ═══════════════════════════════════════
  function getTmuxSessionFiles(): Set<string> {
    if (process.platform === "win32") return new Set();
    try {
      const { execSync } = require("node:child_process");
      // Get tmux pane PIDs
      const paneOutput = execSync("tmux list-panes -a -F '#{pane_pid}' 2>/dev/null", { encoding: "utf8" });
      const tmuxFiles = new Set<string>();

      for (const shellPid of paneOutput.trim().split("\n").filter(Boolean)) {
        try {
          // Find Pi (node) processes that are children of tmux shells
          const children = execSync(`pgrep -P ${shellPid} 2>/dev/null`, { encoding: "utf8" });
          for (const pid of children.trim().split("\n").filter(Boolean)) {
            // Check what .jsonl files this process has open
            const lsofOut = execSync(`lsof -p ${pid} 2>/dev/null | grep '\\.jsonl'`, { encoding: "utf8" });
            for (const line of lsofOut.trim().split("\n").filter(Boolean)) {
              const match = line.match(/\/.+\.jsonl$/);
              if (match) tmuxFiles.add(match[0]);
            }
          }
        } catch { /* no match */ }
      }
      return tmuxFiles;
    } catch {
      return new Set();
    }
  }

  function serveProjectsList(res: http.ServerResponse) {
    const projectsDir = TAU_SETTINGS.projectsDir;
    if (!projectsDir) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ projects: [] }));
      return;
    }

    const resolved = projectsDir.startsWith("~")
      ? path.join(process.env.HOME || "", projectsDir.slice(1))
      : projectsDir;

    if (!fs.existsSync(resolved)) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ projects: [], error: "Directory not found" }));
      return;
    }

    try {
      const entries = fs.readdirSync(resolved, { withFileTypes: true });
      const instances = getRunningInstances();

      // Build session count + recency map from session history
      const sessionInfo = new Map<string, { count: number; lastActive: number }>();
      if (fs.existsSync(SESSIONS_DIR)) {
        for (const dir of fs.readdirSync(SESSIONS_DIR, { withFileTypes: true })) {
          if (!dir.isDirectory()) continue;
          const decodedPath = dir.name.replace(/^--/, "/").replace(/--$/, "").replace(/-/g, "/");
          // Check if this session dir maps to a subdirectory of the projects folder
          if (!decodedPath.startsWith(resolved + "/") && !decodedPath.startsWith(resolved)) continue;

          const sessionDir = path.join(SESSIONS_DIR, dir.name);
          const files = fs.readdirSync(sessionDir).filter(f => f.endsWith(".jsonl"));
          let lastMtime = 0;
          for (const f of files) {
            try {
              const stat = fs.statSync(path.join(sessionDir, f));
              if (stat.mtimeMs > lastMtime) lastMtime = stat.mtimeMs;
            } catch {}
          }
          sessionInfo.set(decodedPath, { count: files.length, lastActive: lastMtime });
        }
      }

      const projects = entries
        .filter(e => e.isDirectory() && !e.name.startsWith("."))
        .map(e => {
          const fullPath = path.join(resolved, e.name);
          const info = sessionInfo.get(fullPath) || { count: 0, lastActive: 0 };
          const isActive = instances.some(i => i.cwd === fullPath);
          return {
            name: e.name,
            path: fullPath,
            sessionCount: info.count,
            lastActive: info.lastActive || null,
            active: isActive,
          };
        });

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ projects }));
    } catch (e: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
    }
  }

  const sessionList = new SessionListIndex();
  async function serveSessionsList(res: http.ServerResponse) {
    try {
      const live = [...runtime.sessions.values()].map(sessionDescriptor).filter(instance => instance.sessionFile &&
        path.dirname(path.dirname(instance.sessionFile)) === path.resolve(SESSIONS_DIR));
      const tmuxFiles = getTmuxSessionFiles();
      const liveFiles = new Set(live.map(instance => instance.sessionFile));
      const listed = new Set<string>();
      const dirEntries = fs.existsSync(SESSIONS_DIR)
        ? fs.readdirSync(SESSIONS_DIR, { withFileTypes: true }) : [];
      const projects: any[] = [];

      for (const dir of dirEntries) {
        if (!dir.isDirectory()) continue;

        const projectDir = path.join(SESSIONS_DIR, dir.name);
        const files = fs.readdirSync(projectDir).filter(f => f.endsWith(".jsonl"));
        const decodedPath = dir.name.replace(/^--/, "/").replace(/--$/, "").replace(/-/g, "/");

        const sessions: any[] = [];

        for (const file of files) {
          try {
            const filePath = path.join(projectDir, file);
            listed.add(filePath);
            const parsed = await sessionList.lookup(filePath, liveFiles.has(filePath));
            if (parsed) {
              const isTmux = tmuxFiles.has(filePath);
              sessions.push({ ...parsed, file, filePath, ...(isTmux && { tmux: true }) });
            }
          } catch { /* skip */ }
        }

        sessions.sort((a, b) => b.mtime - a.mtime);

        if (sessions.length > 0) {
          projects.push({ path: sessions[0].cwd || decodedPath, dirName: dir.name, sessions });
        }
      }

      sessionList.retain(listed);
      for (const instance of live) {
        const dirName = path.basename(path.dirname(instance.sessionFile));
        let project = projects.find(project => project.dirName === dirName);
        if (!project) {
          project = { path: instance.cwd, dirName, sessions: [] };
          projects.push(project);
        }
        if (project.sessions.some((session: { filePath: string }) => session.filePath === instance.sessionFile)) continue;
        project.sessions.unshift({
          file: path.basename(instance.sessionFile), filePath: instance.sessionFile,
          cwd: instance.cwd, name: "New chat", timestamp: instance.startedAt,
          mtime: Date.parse(instance.startedAt),
        });
      }

      projects.sort((a, b) => {
        const aTime = a.sessions[0]?.mtime || 0;
        const bTime = b.sessions[0]?.mtime || 0;
        return bTime - aTime;
      });

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ projects }));
    } catch (e: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
    }
  }

  // ═══════════════════════════════════════
  // Session file endpoint
  // ═══════════════════════════════════════
  async function serveSessionFile(req: http.IncomingMessage, res: http.ServerResponse, dirName: string, file: string) {
    const params = new URL(req.url || "/", "http://localhost").searchParams;
    const beforeParam = params.get("before");
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once("close", cancel);
    try {
      const filePath = fs.realpathSync(path.join(SESSIONS_DIR, decodeURIComponent(dirName), decodeURIComponent(file)));
      const relative = path.relative(fs.realpathSync(SESSIONS_DIR), filePath);
      if (relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative) ||
          path.extname(filePath) !== ".jsonl") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Choose a session from the session history" }));
        return;
      }
      const handle = await fs.promises.open(filePath, "r");
      let page;
      try {
        page = params.get("view") === CONVERSATION_VIEW
          ? runtime.toolAuthority.seal(await readConversationPage(handle, { filePath,
            ...(beforeParam !== null ? { before: beforeParam } : {}), signal: controller.signal }))
          : await readHistoryPage(handle, beforeParam ?? undefined, controller.signal);
      } finally {
        await handle.close();
      }
      if (isObject(page)) page = await pastePage(page, pasteFile(PASTES_DIR, fileKey(filePath)));
      if (res.destroyed) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(page));
    } catch (error: unknown) {
      if (res.destroyed) return;
      const missing = isObject(error) && error.code === "ENOENT";
      res.writeHead(error instanceof HistoryCursorError ? error.status : missing ? 404 : 500,
        { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    } finally {
      res.removeListener("close", cancel);
    }
  }


  // ═══════════════════════════════════════
  // File browser
  // ═══════════════════════════════════════

  const IGNORED_NAMES = new Set([
    "node_modules", ".git", "__pycache__", ".DS_Store", ".Trash",
    ".next", ".nuxt", "dist", "build", ".cache", ".turbo",
    "venv", ".venv", "env", ".env.local",
    ".omo", "coverage", ".nyc_output", ".parcel-cache",
  ]);

  function serveFileList(res: http.ServerResponse, dirPath: string, directoriesOnly = false, prefix = "") {
    try {
      if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not a directory" }));
        return;
      }

      const entries = fs.readdirSync(dirPath, { withFileTypes: true });
      const items: any[] = [];

      for (const entry of entries) {
        if (!directoriesOnly && entry.name.startsWith(".") && entry.name !== ".env") continue;
        if (!directoriesOnly && IGNORED_NAMES.has(entry.name)) continue;
        if (directoriesOnly) {
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          const name = process.platform === "win32" ? entry.name.toLowerCase() : entry.name;
          const match = process.platform === "win32" ? prefix.toLowerCase() : prefix;
          if (!name.startsWith(match)) continue;
        }

        try {
          const fullPath = path.join(dirPath, entry.name);
          const stat = fs.statSync(fullPath);
          if (directoriesOnly && !stat.isDirectory()) continue;

          items.push({
            name: entry.name,
            path: fullPath,
            isDirectory: directoriesOnly || entry.isDirectory(),
            size: directoriesOnly || entry.isDirectory() ? null : stat.size,
            mtime: stat.mtimeMs,
          });
        } catch { /* skip inaccessible */ }
      }

      // Directories first, then files, both alphabetical
      items.sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ path: dirPath, parentPath: path.dirname(dirPath), items }));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ═══════════════════════════════════════
  // Full-text search
  // ═══════════════════════════════════════

  async function serveSearch(res: http.ServerResponse, query: string) {
    try {
      if (!query || query.length < 2) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ results: [] }));
        return;
      }

      const q = query.toLowerCase();
      const readline = await import("node:readline");
      const results: any[] = [];
      const MAX_RESULTS = 30;

      if (!fs.existsSync(SESSIONS_DIR)) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ results: [] }));
        return;
      }

      const dirEntries = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true });

      for (const dir of dirEntries) {
        if (!dir.isDirectory()) continue;
        if (results.length >= MAX_RESULTS) break;

        const projectDir = path.join(SESSIONS_DIR, dir.name);
        const decodedPath = dir.name.replace(/^--/, "/").replace(/--$/, "").replace(/-/g, "/");
        const files = fs.readdirSync(projectDir).filter(f => f.endsWith(".jsonl"));

        for (const file of files) {
          if (results.length >= MAX_RESULTS) break;

          try {
            const filePath = path.join(projectDir, file);
            const stream = fs.createReadStream(filePath, { encoding: "utf8" });
            const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

            let sessionId = "";
            let sessionName = "";
            let sessionTimestamp = "";
            let lastUserInputAt: number | undefined;
            let firstMessage = "";
            const matches: any[] = [];

            for await (const line of rl) {
              if (!line.trim()) continue;
              try {
                const entry = JSON.parse(line);

                if (entry.type === "session") {
                  sessionId = entry.id;
                  sessionTimestamp = entry.timestamp || "";
                }
                if (entry.type === "session_info") {
                  sessionName = entry.name?.trim() || "";
                }
                if (entry.type === "message") {
                  const inputTime = userInputTimestamp(entry);
                  if (inputTime !== undefined) lastUserInputAt = Math.max(lastUserInputAt ?? inputTime, inputTime);
                  const content = entry.message?.content;
                  let text = "";
                  if (typeof content === "string") text = content;
                  else if (Array.isArray(content)) {
                    text = content.filter((b: any) => b.type === "text").map((b: any) => b.text).join(" ");
                  }

                  if (!firstMessage && entry.message?.role === "user" && text) {
                    firstMessage = text.substring(0, 120);
                  }

                  if (matches.length < 3 && text && text.toLowerCase().includes(q)) {
                    // Extract a snippet around the match
                    const idx = text.toLowerCase().indexOf(q);
                    const start = Math.max(0, idx - 60);
                    const end = Math.min(text.length, idx + q.length + 60);
                    const snippet = (start > 0 ? "…" : "") + text.substring(start, end) + (end < text.length ? "…" : "");

                    matches.push({
                      role: entry.message?.role || "unknown",
                      snippet: snippet.replace(/\n/g, " "),
                    });
                  }
                }
              } catch { /* skip line */ }
            }

            rl.close();
            stream.destroy();

            if (matches.length > 0) {
              results.push({
                filePath,
                project: decodedPath,
                sessionId,
                sessionName,
                sessionTimestamp,
                lastUserInputAt,
                firstMessage,
                matches,
              });
            }
          } catch { /* skip file */ }
        }
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ results }));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ═══════════════════════════════════════
  // Start server function (reusable)
  // ═══════════════════════════════════════
  function startServer(ctx: ExtensionContext) {
    runtime.stopped = false;
    if (compactionTimer) clearInterval(compactionTimer);
    const sessionId = ctx.sessionManager.getSessionId();
    compactionTimer = runtime.scope.runInAsyncScope(() => setInterval(() => {
      if (runtime.stopped || runtime.local?.epoch !== epoch ||
          latestCtx?.sessionManager.getSessionId() !== sessionId) {
        if (compactionTimer) clearInterval(compactionTimer);
        compactionTimer = null;
        return;
      }
      // Batch native receipts on the existing sampling clock, without reading
      // session history or sending a frame per delta.
      if (pendingCompactionUpdates.size) {
        for (const session of runtime.sessions.values()) {
          if (session.connected && session.snapshot.isCompacting && session.child &&
              pendingCompactionUpdates.has(session.child)) announceSession(session);
        }
        pendingCompactionUpdates.clear();
      }
      const active = hostIsCompacting(latestCtx);
      if (active === undefined || active === hostCompactionActive) return;
      hostCompactionActive = active;
      if (active === compactionActive) return;
      compactionActive = active;
      // A host-state sample carries no completion result or manual RPC outcome.
      broadcast({ type: "session_status" });
    }, 250));
    compactionTimer.unref();
    if (runtime.server || runtime.peer) {
      registerLocal();
      return false;
    }
    const workerPipe = process.env.TAU_GATEWAY_PIPE;
    const workerToken = process.env.TAU_GATEWAY_TOKEN;
    if (workerPipe && workerToken) {
      connectPeer({ pid: Number(process.env.TAU_GATEWAY_PID), pipe: workerPipe, token: workerToken, ready: true });
      return false;
    }
    const discovery = readDiscovery();
    if (discovery && processAlive(discovery.pid)) {
      if (discovery.ready) connectPeer(discovery);
      else waitForGateway();
      return false;
    }
    if (discovery && fs.existsSync(DISCOVERY_FILE)) fs.unlinkSync(DISCOVERY_FILE);
    // A server from before the gateway upgrade still owns its port.
    const existing = getRunningInstances().find(instance => instance.pid !== process.pid);
    if (existing) {
      console.log(`[Mirror] Tau already running on port ${existing.port} (PID ${existing.pid}), skipping startup.`);
      ctx.ui.notify(`Tau already running on port ${existing.port}; no new server started.`, "info");
      return false;
    }
    fs.mkdirSync(INSTANCES_DIR, { recursive: true, mode: 0o700 });
    let lock: number;
    try {
      lock = fs.openSync(DISCOVERY_FILE, "wx", 0o600);
    } catch (error: unknown) {
      if (isObject(error) && error.code === "EEXIST") {
        waitForGateway();
        return false;
      }
      throw error;
    }
    const elected: GatewayDiscovery = { pid: process.pid, pipe: IPC_PATH, token: randomUUID(), ready: false };
    runtime.discovery = elected;
    try { fs.writeFileSync(lock, JSON.stringify(elected)); }
    finally { fs.closeSync(lock); }
    if (process.platform !== "win32" && fs.existsSync(IPC_PATH)) fs.unlinkSync(IPC_PATH);
    runtime.ipcServer = runtime.scope.runInAsyncScope(() => net.createServer(acceptPeer));
    runtime.ipcServer.on("error", error => {
      console.error("[Tau IPC] Could not start gateway:", error.message);
      stopServer();
    });
    runtime.scope.runInAsyncScope(() => runtime.ipcServer?.listen(IPC_PATH, () => {
      if (process.platform !== "win32") fs.chmodSync(IPC_PATH, 0o600);
      elected.ready = true;
      fs.writeFileSync(DISCOVERY_FILE, JSON.stringify(elected), { mode: 0o600 });
      startHttpServer(ctx);
    }));
    return true;
  }

  function waitForGateway() {
    if (runtime.discoveryWatch) return;
    const attach = () => {
      const discovery = readDiscovery();
      if (!discovery?.ready || !processAlive(discovery.pid)) return;
      runtime.discoveryWatch?.close();
      runtime.discoveryWatch = null;
      connectPeer(discovery);
    };
    runtime.discoveryWatch = runtime.scope.runInAsyncScope(() => fs.watch(INSTANCES_DIR, attach));
    attach(); // Subscribe before observing the state to avoid a lost ready edge.
  }

  function startHttpServer(ctx: ExtensionContext) {
    const server = runtime.scope.runInAsyncScope(() => http.createServer(serveStaticFile));
    const wss = runtime.scope.runInAsyncScope(() => new WebSocketServer({ noServer: true }));
    runtime.server = server;
    runtime.wss = wss;

    server.on("upgrade", (request, socket, head) => {
      if (authEnabled && !checkBasicAuth(request)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"Tau\"\r\n\r\n");
        socket.destroy();
        return;
      }
      if (request.url === "/ws") {
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit("connection", ws, request);
        });
      } else {
        socket.destroy();
      }
    });

    wss.on("connection", (ws) => {
      console.log("[Mirror] Browser client connected");
      clients.add(ws);
      const selection: ClientSelection = {
        sessionId: null, pendingSessionId: null, revision: 0, alive: true, buffer: null,
      };
      runtime.selections.set(ws, selection);

      ws.on("pong", () => {
        selection.alive = true;
      });

      const original = [...runtime.sessions.values()].find(session => session.pid === process.pid);
      sendTo(ws, {
        type: "state", isStreaming: false, mode: "gateway",
        defaultSessionId: original?.sessionId, defaultSessionFile: original?.sessionFile,
      });

      ws.on("message", (data) => {
        try {
          const command: unknown = JSON.parse(data.toString());
          if (!isObject(command) || typeof command.type !== "string") throw new Error("Invalid session command");
          if (command.type === "ping") {
            if (typeof command.id !== "string") throw new Error("Invalid connection probe");
            sendTo(ws, { type: "pong", id: command.id });
          } else if (command.type === "select_session") {
            void selectClient(ws, command);
          } else {
            // Tabs opened before person_inputs keep the original composer envelope
            // across reconnects, including queued submissions to background sessions.
            if (command.type === "prompt" && command.origin === undefined &&
                typeof command.clientMessageId === "string" &&
                /^[0-9a-f]{1,8}(?:-[0-9a-f]{1,8}){3}$/.test(command.clientMessageId)) {
              command.origin = "person";
            }
            void routeCommand(command).then(message => sendTo(ws, message)).catch(error => sendTo(ws, {
              type: "response", command: command.type, id: command.id, sessionId: command.sessionId,
              success: false, error: error instanceof Error ? error.message : String(error),
            }));
          }
        } catch (error: unknown) {
          sendTo(ws, { type: "error", message: error instanceof Error ? error.message : String(error) });
        }
      });

      ws.on("close", () => {
        console.log("[Mirror] Browser client disconnected");
        clients.delete(ws);
        runtime.selections.delete(ws);
        for (const session of runtime.sessions.values()) {
          if (session.sessionId === selection.sessionId || session.sessionId === selection.pendingSessionId) {
            reevaluateIdle(session);
            refreshDelivery(session);
          }
        }
      });

      ws.on("error", (e) => {
        console.error("[Mirror] Client error:", e);
        clients.delete(ws);
      });
    });

    // Heartbeat keeps mobile/Tailscale sessions alive and removes stale clients.
    runtime.heartbeat = runtime.scope.runInAsyncScope(() => setInterval(() => {
      for (const client of clients) {
        if (client.readyState !== WebSocket.OPEN) {
          clients.delete(client);
          continue;
        }

        const selection = runtime.selections.get(client);
        if (!selection?.alive) {
          client.terminate();
          clients.delete(client);
          continue;
        }

        selection.alive = false;
        try { client.ping(); } catch {}
      }
    }, 20000));

    const tryListen = (port: number, maxAttempts = 10) => {
      runtime.scope.runInAsyncScope(() => server.listen({ port, host: HOST, exclusive: true }, () => {
        const address = server.address();
        if (address && typeof address === "object") onListening(address.port);
      }));
      server.once("error", (err: Error) => {
        if (isObject(err) && err.code === "EADDRINUSE" && port < PORT + maxAttempts) {
          console.log(`[Mirror] Port ${port} in use, trying ${port + 1}...`);
          server.removeAllListeners("error");
          tryListen(port + 1, maxAttempts);
        } else {
          console.error(`[Mirror] Failed to start server:`, err.message);
          stopServer();
        }
      });
    };

    const onListening = (port: number) => {
      const isLoopback = HOST === "127.0.0.1" || HOST === "::1" || HOST === "localhost";

      let localIp = "localhost";
      let tailscaleIp = "";

      if (!isLoopback) {
        // Get local IP for display — prefer en0/en1 (WiFi/Ethernet) over bridges/VPNs
        const nets = require("node:os").networkInterfaces();
        let fallbackIp = "";
        const preferred = ["en0", "en1"];
        for (const name of preferred) {
          for (const net of nets[name] || []) {
            if (net.family === "IPv4" && !net.internal) {
              localIp = net.address;
              break;
            }
          }
          if (localIp !== "localhost") break;
        }
        if (localIp === "localhost") {
          for (const name of Object.keys(nets)) {
            if (name.startsWith("bridge") || name.startsWith("utun") || name.startsWith("lo")) continue;
            for (const net of nets[name] || []) {
              if (net.family === "IPv4" && !net.internal && (net.address.startsWith("192.168.") || net.address.startsWith("10."))) {
                localIp = net.address;
                break;
              }
            }
            if (localIp !== "localhost") break;
          }
        }
        if (localIp === "localhost" && fallbackIp) localIp = fallbackIp;

        // Detect Tailscale IP (100.x.x.x CGNAT range)
        for (const name of Object.keys(nets)) {
          for (const net of nets[name] || []) {
            if (net.family === "IPv4" && !net.internal && net.address.startsWith("100.")) {
              tailscaleIp = net.address;
              break;
            }
          }
          if (tailscaleIp) break;
        }
      }

      mirrorUrl = `http://${localIp}:${port}`;
      tailscaleUrl = tailscaleIp ? `http://${tailscaleIp}:${port}` : "";
      console.log(`[Mirror] Tau mirror server running on ${mirrorUrl}${tailscaleUrl ? `  •  Tailscale: ${tailscaleUrl}` : ""}`);
      ctx.ui.setStatus("mirror", `Mirror: ${localIp}:${port}${tailscaleIp ? ` • TS: ${tailscaleIp}:${port}` : ""}`);

      // Register this instance
      const sessionFile = ctx.sessionManager.getSessionFile() || "";
      registerInstance(port, sessionFile, ctx.cwd || process.cwd());
      registerLocal(() => {
        ctx.ui.notify(`Tau mirror: ${mirrorUrl}${tailscaleUrl ? `  •  Tailscale: ${tailscaleUrl}` : ""}  •  /qr for QR code`, "info");
      });
    };

    tryListen(PORT);
  }

  // ═══════════════════════════════════════
  // Auto-start on session begin
  // ═══════════════════════════════════════
  pi.on("session_start", async (_event, ctx) => {
    const revision = ++startRevision;
    latestCtx = ctx;

    // Skip mirror startup in subagent child processes
    // (pi-subagents sets PI_SUBAGENT_CHILD=1; child processes loading Tau
    // should not attempt to start their own mirror server)
    if (process.env.PI_SUBAGENT_CHILD === "1") {
      console.log("[Mirror] Subagent child process detected (PI_SUBAGENT_CHILD=1), skipping auto-start.");
      return;
    }

    if (!TAU_AUTO_START) {
      console.log("[Mirror] Tau auto-start disabled (TAU_DISABLED=1). Use /tau-start to start manually.");
      return;
    }

    if ("session" in pi && isObject(pi.session) && typeof pi.session.persistHeaderNow === "function") {
      await pi.session.persistHeaderNow();
    }
    if (revision !== startRevision) return;
    runtime.local = {
      epoch,
      receiveQuestions,
      metadata: () => {
        const current = latestCtx ?? ctx;
        return { cwd: current.cwd, sessionFile: current.sessionManager.getSessionFile() || "",
          model: current.model, thinkingLevel: pi.getThinkingLevel() };
      },
      register: registerLocal,
      disconnect: () => { publication = undefined; },
      execute: handleCommand,
      shutdown: () => (latestCtx ?? ctx).shutdown(),
    };
    questionOwner = { sessionId: ctx.sessionManager.getSessionId(), file: ctx.sessionManager.getSessionFile() || "" };
    questions.clear();
    discovering.clear();
    questionsSupported = false;
    startServer(ctx);
  });

  // ═══════════════════════════════════════
  // Cleanup on shutdown
  // ═══════════════════════════════════════
  pi.on("session_shutdown", async (event) => {
    startRevision++;
    if (compactionTimer) clearInterval(compactionTimer);
    compactionTimer = null;
    agents.shutdown();
    if (finishManualCompaction) endCompaction({ aborted: true });
    compactionSignal = null;
    unsubscribeWakeSources();
    unsubscribeQuestionAsked();
    unsubscribeQuestionClosed();
    questionOwner = null;
    questions.clear();
    discovering.clear();
    if ("reason" in event && event.reason !== "quit") {
      if (runtime.peer) sendFrame(runtime.peer, { type: "unregister" });
      runtime.local = null;
      return;
    }
    await stopServer();
    runtime.local = null;
    console.log("[Mirror] Server shut down");
  });
}
