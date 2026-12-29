/**
 * Main App - Ties everything together
 */

import { WebSocketClient } from './websocket-client.js';
import { StateManager } from './state.js';
import { MessageRenderer, pasteCard, rememberPastes, splitPastes } from './message-renderer.js';
import { ToolCardRenderer } from './tool-card.js';
import { LazyToolCardRenderer } from './lazy-tool-card.js';
import { ToolDetailClient } from './tool-details.js';
import { ConversationSets, joinConversation, selectConversation } from './conversation-sets.js';
import { createCompactionHistory, mergeActivityGroups } from './activity-group.js';
import { TodoPanelRenderer, TodoHistoryRenderer } from './todo-panel.js';
import { DialogHandler } from './dialogs.js';
import { QuestionPanel } from './questions.js';
import { SessionSidebar } from './session-sidebar.js';
import { themes, applyTheme, getCurrentTheme } from './themes.js';
import { FileBrowser, getFileIcon } from './file-browser.js';
import { Launcher } from './launcher.js';
import { AgentsPanel } from './agents-panel.js';
import { RightSidebar } from './right-sidebar.js';


// Initialize components
const wsUrl = (location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + '/ws';
const wsClient = new WebSocketClient(wsUrl);
const state = new StateManager();
const messageRenderer = new MessageRenderer(document.getElementById('messages'), requestRenderScroll, () => state.getSession()?.sessionId);
let toolCardRenderer = new ToolCardRenderer(document.getElementById('messages'), requestRenderScroll, () => state.getSession()?.sessionId);
const toolDetails = new ToolDetailClient(() => ({
  sessionFile: state.sessionFile, epoch: wsClient.epoch, generation: selectionGeneration,
}));
const todoHistoryRenderer = new TodoHistoryRenderer();
const todoPanelRenderer = new TodoPanelRenderer(document.getElementById('todo-panel'), expanded => {
  const session = state.getSession();
  if (!session) return;
  session.todoExpanded = expanded;
  todoPanelRenderer.render(state.todoState, session.todoExpanded);
});
let dialogHandler = new DialogHandler(document.getElementById('dialog-container'), wsClient, requestRenderScroll);

// Session sidebar
const sidebar = new SessionSidebar(
  document.getElementById('session-list'),
  handleSessionSelect,
  file => wsClient.forgetSession(file)
);
sidebar.container.addEventListener('animationstart', event => {
  if (event.animationName !== 'pulse' || event.pseudoElement !== '::before' ||
      !(event.target instanceof Element) ||
      !event.target.matches('.session-item.mirror-live .session-title')) return;
  const animation = event.target.getAnimations({ subtree: true }).find(animation =>
    animation instanceof CSSAnimation && animation.animationName === 'pulse' &&
    animation.effect.target === event.target && animation.effect.pseudoElement === '::before');
  // Newly created dots join the same document-timeline epoch without restarting existing dots.
  if (animation) animation.startTime = 0;
});

// UI elements
const messageInput = document.getElementById('message-input');
const chatForm = document.getElementById('chat-form');
const sendBtn = document.getElementById('send-btn');
const abortBtn = document.getElementById('abort-btn');
const statusIndicator = document.getElementById('status-indicator');
const statusText = document.getElementById('status-text');
const streamStatus = document.getElementById('stream-status');
const streamUpdateCount = document.getElementById('stream-update-count');
const streamLastReceived = document.getElementById('stream-last-received');
const streamReceivedTime = document.getElementById('stream-received-time');
const streamReceivedAge = document.getElementById('stream-received-age');
const streamWaiting = document.getElementById('stream-waiting');
const streamClock = new Intl.DateTimeFormat('en-GB', {
  hour: 'numeric', minute: 'numeric', second: 'numeric', hour12: false,
});
const streamTimestamp = new Intl.DateTimeFormat('en-GB', {
  year: 'numeric', month: 'numeric', day: 'numeric',
  hour: 'numeric', minute: 'numeric', second: 'numeric', timeZoneName: 'short',
});
let streamStatusTimer = null;
const sidebarEl = document.getElementById('sidebar');
const sidebarToggle = document.getElementById('sidebar-toggle');
const sidebarOverlay = document.getElementById('sidebar-overlay');

const refreshSessionsBtn = document.getElementById('refresh-sessions-btn');
const sessionSearchInput = document.getElementById('session-search-input');
const sessionSortSelect = document.getElementById('session-sort');
sessionSortSelect.value = sidebar.sortMode;
const typingIndicator = document.getElementById('typing-indicator');

const sessionCostEl = document.getElementById('session-cost');
const tokenUsageEl = document.getElementById('token-usage');
const scrollBottomBtn = document.getElementById('scroll-bottom-btn');
const scrollBottomBadge = document.getElementById('scroll-bottom-badge');
const messagesContainer = document.getElementById('messages');
const conversationSets = new ConversationSets(messagesContainer, () => state.getSession()?.sessionId);
let toolOwnerFile = null;

function clearHistoryRenderers(retained) {
  if (toolOwnerFile && toolCardRenderer.captureDisclosure) {
    state.getSession(toolOwnerFile).toolDisclosure = toolCardRenderer.captureDisclosure();
  }
  toolDetails.cancelAll();
  messageRenderer.container = messagesContainer;
  toolCardRenderer.container = messagesContainer;
  messageRenderer.clear(retained?.size ? new Set([...retained.values()].map(set => set.element)) : null);
  toolCardRenderer.clear();
  conversationSets.clear(retained);
}

function configureHistoryView(page) {
  const projected = page.view === 'conversation-v1';
  if (projected !== conversationSets.enabled) {
    toolCardRenderer.clear();
    toolCardRenderer = projected
      ? new LazyToolCardRenderer(messagesContainer, requestRenderScroll, () => state.getSession()?.sessionId, toolDetails)
      : new ToolCardRenderer(messagesContainer, requestRenderScroll, () => state.getSession()?.sessionId);
  }
  conversationSets.enabled = projected;
  toolOwnerFile = state.sessionFile;
}

function conversationTarget() {
  return conversationSets.enabled && conversationSets.current?.body || messagesContainer;
}

function routeConversation() {
  const target = conversationTarget();
  messageRenderer.container = target;
  toolCardRenderer.container = target;
}

function renderUserMessage(message) {
  if (!conversationSets.enabled) return messageRenderer.renderUserMessage(message);
  conversationSets.user(message);
  routeConversation();
  requestRenderScroll();
}
const questionPanel = new QuestionPanel(document.getElementById('question-panel'), {
  onDraft({ sessionFile, requestId, draft }) {
    state.setQuestionDraft(sessionFile, requestId, draft);
  },
  onSubmit({ sessionFile, requestId, answers, comment, cancelled }) {
    if (!canSend() || sessionFile !== state.sessionFile) return;
    if (!cancelled) state.setQuestionDraft(sessionFile, requestId, { answers, comment: comment || '' });
    const command = state.beginQuestionSubmission(sessionFile, requestId, {
      id: wsClient.nextRequestId(), sessionId: wsClient.sessionId, epoch: wsClient.epoch,
    }, cancelled);
    if (!command) return;
    try {
      if (!wsClient.send(command)) state.failQuestionSubmission(command);
    } catch (error) {
      state.failQuestionSubmission(command, error.message);
    }
  },
});

function renderQuestions() {
  const session = state.getSession();
  questionPanel.render({
    sessionFile: state.sessionFile,
    requests: session ? [...session.questions.values()] : [],
    supported: session?.questionControl.supported === true,
    connected: wsClient.isConnected,
    ready: canSend() && session?.questionsReady === true,
  });
}

// The composer is absolutely positioned; reserve its measured height in history.
const inputArea = document.querySelector('.input-area');
const main = document.querySelector('.main');
function updateHistoryInsets() {
  const scrollTop = messagesContainer.scrollTop;
  main.style.setProperty('--composer-height', `${inputArea.getBoundingClientRect().height}px`);
  main.style.setProperty('--header-height', `${document.querySelector('.header').getBoundingClientRect().height}px`);
  // Exclude this layout correction without discarding a user's scroll movement.
  lastScrollTop += messagesContainer.scrollTop - scrollTop;
}
const composerResizeObserver = new ResizeObserver(() => {
  updateHistoryInsets();
  requestRenderScroll();
});
composerResizeObserver.observe(inputArea, { box: 'border-box' });
composerResizeObserver.observe(document.querySelector('.header'), { box: 'border-box' });
let viewportWidth = window.innerWidth;
window.addEventListener('resize', () => {
  const widthChanged = viewportWidth !== window.innerWidth;
  viewportWidth = window.innerWidth;
  const anchor = historyState?.resizeAnchor;
  if (widthChanged && anchor && !followOutput && !historyState.scrollAnchor) {
    // A breakpoint change can resize the header before ResizeObserver runs.
    updateHistoryInsets();
    const { selector, offset } = anchor;
    const element = messagesContainer.querySelector(selector);
    if (element) alignHistoryElement(element, offset);
  }
  requestRenderScroll();
});

// State tracking
let currentStreamingElement = null;
let currentStreamingText = '';
let sessionTotalCost = 0;
let lastInputTokens = 0;
let contextWindowSize = 0;  // fetched from model info
let originalTitle = document.title;
let hasFocus = true;
let unreadCount = 0;
let isScrolledUp = false;
let hasNewWhileScrolled = false;
let lastUsage = null; // Full usage object for context visualiser
const selectedSessionKey = `tau-selected-session:${location.origin}`;
let sessionStatusRevision = 0;
let currentWorkspace = '';
let pendingDialogRequests = [];
let historyState = null;
let snapshotPreparation = null;
let selectionGeneration = 0;
let sessionPreview = null;
const previewCache = new Map();
let previewCacheBytes = 0;
const previewStatus = document.getElementById('session-preview-status');
const previewMessage = document.getElementById('session-preview-message');
const previewRetry = document.getElementById('session-preview-retry');
previewRetry.addEventListener('click', () => {
  switchSession(state.sessionFile).catch(error => {
    if (error.name !== 'AbortError') console.warn('[Session] Retry failed:', error);
  });
});

function cachePreview(sessionFile, page) {
  const previous = previewCache.get(sessionFile);
  if (previous) {
    previewCacheBytes -= previous.bytes;
    previewCache.delete(sessionFile);
  }
  const bytes = new TextEncoder().encode(JSON.stringify(page)).byteLength;
  if (bytes > 4 * 1024 * 1024) return;
  previewCache.set(sessionFile, { page, bytes });
  previewCacheBytes += bytes;
  while (previewCache.size > 8 || previewCacheBytes > 4 * 1024 * 1024) {
    const oldest = previewCache.keys().next().value;
    previewCacheBytes -= previewCache.get(oldest).bytes;
    previewCache.delete(oldest);
  }
}

function updatePreviewStatus() {
  const active = sessionPreview && sessionPreview.phase !== 'ready';
  previewStatus.classList.toggle('hidden', !active);
  previewRetry.classList.toggle('hidden', sessionPreview?.phase !== 'failed' && !sessionPreview?.historyError);
  if (!active) return;
  previewMessage.textContent = sessionPreview.phase === 'failed'
    ? `Could not prepare this session. ${sessionPreview.error}`
    : sessionPreview.historyError
      ? 'History is unavailable. Preparing session...'
      : historyState?.loaded
        ? 'Showing saved history. Preparing session...'
        : 'Loading saved history. Preparing session...';
}

function showPreviewPage(page) {
  clearHistoryRenderers();
  configureHistoryView(page);
  todoHistoryRenderer.reset();
  historyState.before = page.history?.before ?? null;
  historyState.source = page.history?.source;
  historyState.entries = page.entries || [];
  historyState.offsets = page.history?.offsets || [];
  historyState.view = page.view;
  historyState.conversation = page.conversation;
  renderSessionHistory(historyState.entries, false, historyState.offsets, page.conversation, historyState.sessionFile);
  toolCardRenderer.restoreDisclosure?.(state.getSession().toolDisclosure || new Map());
  renderPendingPrompts();
  if (!page.entries?.length && historyState.before == null && !state.getSession().pendingPrompts.size) {
    messageRenderer.renderWelcome();
  }
  updateHistoryButton();
  historyState.loaded = true;
  updatePreviewStatus();
  if (historyState.before != null && page.view === 'conversation-v1'
      && page.conversation?.sets.some(set => set.partialBefore)) void loadEarlierHistory();
}

async function loadPreview(selection) {
  const selected = historyState;
  try {
    const parts = selection.sessionFile.replace(/\\/g, '/').split('/');
    const file = parts.pop(), dir = parts.pop();
    const response = await fetch(`/api/sessions/${encodeURIComponent(dir)}/${encodeURIComponent(file)}?view=conversation-v1`, {
      signal: selected.controller.signal,
    });
    if (!response.ok) throw new Error(`Could not load history (${response.status})`);
    const page = await response.json();
    if (sessionPreview !== selection || selection.phase === 'ready' || historyState !== selected) return;
    cachePreview(selection.sessionFile, page);
    showPreviewPage(page);
  } catch (error) {
    if (error.name === 'AbortError' || sessionPreview !== selection || selection.phase === 'ready') return;
    selection.historyError = true;
    updatePreviewStatus();
  }
}

const historyLoadButton = document.createElement('button');
historyLoadButton.className = 'history-load';
historyLoadButton.type = 'button';
historyLoadButton.addEventListener('click', () => loadEarlierHistory());
const historyLoadError = document.createElement('p');
historyLoadError.className = 'conversation-label history-load-error';
historyLoadError.setAttribute('role', 'alert');
messagesContainer.addEventListener('click', event => {
  if (event.target.closest('.conversation-history-load')) void loadEarlierHistory();
});

async function fetchHistoryPage(sessionFile, before, signal) {
  const parts = sessionFile.replace(/\\/g, '/').split('/');
  const file = parts.pop(), dir = parts.pop();
  const response = await fetch(`/api/sessions/${encodeURIComponent(dir)}/${encodeURIComponent(file)}?view=conversation-v1&before=${encodeURIComponent(before)}`, {
    signal,
  });
  if (!response.ok) throw new Error(`Could not load history (${response.status})`);
  return response.json();
}

function firstHistoryByte(page) {
  return page.history?.offsets?.find(offset => offset !== null) ?? page.history?.source?.endByte ?? Infinity;
}

function joinHistoryPage(previous, page, prepend = false) {
  const incoming = page.entries || [];
  const offsets = page.history?.offsets || [];
  const source = page.history?.source;
  if (!source || source.fileId !== previous?.source?.fileId ||
      page.view !== previous.view ||
      (!prepend && source.endByte < previous.source.endByte)) return page;
  const first = firstHistoryByte(page);
  const persisted = new Map();
  let keptPrefix = false;
  previous.entries.forEach((entry, index) => {
    const offset = previous.offsets[index];
    if (typeof offset === 'number' && (prepend || offset < first)) {
      persisted.set(offset, entry);
      keptPrefix = true;
    }
  });
  incoming.forEach((entry, index) => {
    if (typeof offsets[index] === 'number') persisted.set(offsets[index], entry);
  });
  const sorted = [...persisted].sort(([left], [right]) => left - right);
  const transient = prepend
    ? previous.entries.filter((_, index) => previous.offsets[index] == null)
    : incoming.filter((_, index) => offsets[index] == null);
  const entries = [...sorted.map(([, entry]) => entry), ...transient];
  const joinedOffsets = [...sorted.map(([offset]) => offset), ...transient.map(() => null)];
  return {
    view: page.view,
    conversation: joinConversation(previous, page, entries, joinedOffsets),
    entries,
    history: {
      ...page.history,
      source: { ...source, endByte: Math.max(source.endByte, previous.source.endByte) },
      before: !prepend && keptPrefix ? previous.before : page.history?.before ?? null,
      offsets: joinedOffsets,
    },
  };
}

function updateHistoryButton() {
  historyLoadButton.remove();
  historyLoadError.remove();
  const available = historyState?.before != null || historyState?.toolBefore != null;
  const label = historyState?.loading ? 'Loading earlier messages...'
    : historyState?.error ? 'Retry'
    : historyState?.loadNotice ? 'Load more earlier messages' : 'Load earlier messages';
  let local = false;
  for (const partial of messagesContainer.querySelectorAll('.conversation-partial')) {
    const key = partial.closest('.conversation-set').dataset.conversationKey;
    partial.hidden = !available || local || !historyState?.conversation?.sets
      .some(set => set.key === key && set.partialBefore);
    if (!partial.hidden) local = true;
    const status = partial.querySelector('[role]');
    status.textContent = historyState?.error || historyState?.loadNotice || 'Earlier activity is not loaded.';
    status.setAttribute('role', historyState?.error ? 'alert' : 'status');
  }
  for (const button of [historyLoadButton, ...messagesContainer.querySelectorAll('.conversation-history-load')]) {
    button.disabled = !available || historyState.loading;
    button.textContent = label;
    button.title = historyState?.error || '';
  }
  if (available && !local) {
    messagesContainer.prepend(historyLoadButton);
    if (historyState.error) {
      historyLoadError.textContent = historyState.error;
      historyLoadButton.before(historyLoadError);
    }
  }
}

async function loadEarlierHistory() {
  const selected = historyState;
  if (!selected || (selected.before == null && selected.toolBefore == null) || selected.loading) return;
  let targetKey = messagesContainer.querySelector('.conversation-partial:not([hidden])')
    ?.closest('.conversation-set').dataset.conversationKey;
  selected.loading = true;
  selected.error = null;
  selected.loadNotice = null;
  updateHistoryButton();
  try {
    if (selected.before == null && selected.toolBefore != null) {
      const before = selected.toolBefore;
      const response = await fetch('/api/tool-summaries', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: wsClient.sessionId, epoch: wsClient.epoch, before }),
        signal: selected.controller.signal,
      });
      if (!response.ok) throw new Error(`Could not load tool summaries (${response.status})`);
      const page = await response.json();
      if (historyState !== selected) return;
      if (page.before === before) throw new Error('Tool cursor did not advance.');
      routeConversation();
      for (const summary of page.toolExecutions) toolCardRenderer.updateToolCard(summary);
      selected.toolBefore = page.before;
    }
    let pages = 0;
    const cursors = new Set();
    while (selected.before != null) {
      const before = selected.before;
      if (cursors.has(before)) throw new Error('History cursor did not advance.');
      cursors.add(before);
      const page = await fetchHistoryPage(selected.sessionFile, before, selected.controller.signal);
      if (historyState !== selected) return;
      if (selected.source && page.history?.source?.fileId !== selected.source.fileId) {
        throw new Error('Session history changed. Reload the session.');
      }
      if (page.history?.before === before) throw new Error('History cursor did not advance.');
      const known = new Set(selected.offsets);
      const offsets = page.history?.offsets || [];
      const fresh = (page.entries || []).map((entry, index) => ({ entry, index, offset: offsets[index] }))
        .filter(item => item.offset == null || !known.has(item.offset));
      const bottomGap = messagesContainer.scrollHeight - messagesContainer.clientHeight - messagesContainer.scrollTop;
      const progress = renderSessionHistory(fresh.map(item => item.entry), true, fresh.map(item => item.offset),
        selectConversation(page.conversation, fresh.map(item => item.index)), selected.sessionFile,
        { measureProgress: selected.view !== 'conversation-v1' });
      const merged = joinHistoryPage(selected, page, true);
      selected.entries = merged.entries;
      selected.offsets = merged.history?.offsets || [];
      selected.source = merged.history?.source;
      selected.before = merged.history?.before ?? null;
      selected.conversation = merged.conversation;
      // Include the load controls in the new layout, then compensate before paint.
      updateHistoryButton();
      if (!selected.scrollAnchor) {
        messagesContainer.scrollTo({
          top: messagesContainer.scrollHeight - messagesContainer.clientHeight - bottomGap,
          behavior: 'instant',
        });
        lastScrollTop = messagesContainer.scrollTop;
      }
      if (selected.view === 'conversation-v1') {
        targetKey ??= page.conversation?.entrySetKeys[0] ?? page.conversation?.sets[0]?.key;
        if (selected.conversation?.sets.some(set => set.key === targetKey && !set.partialBefore)) break;
      } else {
        // Legacy pages stop at visible progress, with a bounded invisible batch.
        if (progress > 0) break;
        if (++pages === 5) {
          if (selected.before != null) selected.loadNotice = 'Loaded earlier activity. More history is available.';
          break;
        }
      }
    }
    selected.loading = false;
    updateHistoryButton();
    if (selected.scrollAnchor) restoreHistoryScrollAnchor();
  } catch (error) {
    if (historyState !== selected || error.name === 'AbortError') return;
    selected.loading = false;
    selected.error = error.message;
    updateHistoryButton();
  }
}

function captureHistoryScrollAnchor() {
  const top = Math.max(messagesContainer.getBoundingClientRect().top,
    document.querySelector('.header').getBoundingClientRect().bottom);
  const elements = [...messagesContainer.querySelectorAll('.message[data-history-key], .message[data-entry-id], .tool-card[data-tool-call-id]')]
    .filter(element => element.getBoundingClientRect().height > 0);
  const anchor = elements.find(element => element.getBoundingClientRect().bottom > top) || elements.at(-1);
  return anchor ? {
    selector: anchor.dataset.historyKey
      ? `[data-history-key="${CSS.escape(anchor.dataset.historyKey)}"]`
      : anchor.dataset.entryId
      ? `.message[data-entry-id="${CSS.escape(anchor.dataset.entryId)}"]`
      : `.tool-card[data-tool-call-id="${CSS.escape(anchor.dataset.toolCallId)}"]`,
    offset: anchor.getBoundingClientRect().top - top,
  } : null;
}

function restoreHistoryScrollAnchor() {
  const selected = historyState;
  if (!selected?.scrollAnchor) return;
  const { selector, offset } = selected.scrollAnchor;
  const element = messagesContainer.querySelector(selector);
  if (!element) {
    if (selected.before != null) void loadEarlierHistory();
    else selected.scrollAnchor = null;
    return;
  }
  alignHistoryElement(element, offset);
  selected.resizeAnchor = selected.scrollAnchor;
  selected.scrollAnchor = null;
}

function alignHistoryElement(element, offset) {
  const top = Math.max(messagesContainer.getBoundingClientRect().top,
    document.querySelector('.header').getBoundingClientRect().bottom);
  messagesContainer.scrollTo({
    top: messagesContainer.scrollTop + element.getBoundingClientRect().top - top - offset,
    behavior: 'instant',
  });
  lastScrollTop = messagesContainer.scrollTop;
}

let renderFrameId = null;
let renderGeneration = 0;
let pendingMessagePaints = new Map();
let pendingToolPaints = new Map();
let pendingStreamStatus = false;
let pendingScroll = false;
let isFlushingRender = false;
let followOutput = true;
let lastScrollTop = 0;
let explicitSmoothScroll = false;

function scheduleRender() {
  if (renderFrameId !== null) return;
  const generation = renderGeneration;
  const frameId = requestAnimationFrame(() => {
    if (generation !== renderGeneration || renderFrameId !== frameId) return;
    flushRender();
  });
  renderFrameId = frameId;
}

function requestRenderScroll() {
  if (!followOutput) return;
  pendingScroll = true;
  if (!explicitSmoothScroll && !isFlushingRender) scheduleRender();
}

// The scrollport can shrink and regrow between paints without a window resize.
// Content renderers request their own corrections; don't follow unrelated DOM edits.
const historyLayout = new MutationObserver(requestRenderScroll);
historyLayout.observe(messagesContainer, { attributeFilter: ['style'] });
messagesContainer.addEventListener('load', requestRenderScroll, true);

function flushMessagePaint(element, batch = pendingMessagePaints) {
  const snapshot = batch.get(element);
  batch.delete(element);
  if (!snapshot || !messagesContainer.contains(element)) return;
  const generation = renderGeneration;
  if (snapshot.thinking) {
    messageRenderer.updateStreamingThinking(element, snapshot.thinking);
  }
  if (generation !== renderGeneration || !messagesContainer.contains(element)) return;
  messageRenderer.updateStreamingMessage(element, snapshot.text);
}

function flushToolPaint(toolCallId, batch = pendingToolPaints) {
  const snapshot = batch.get(toolCallId);
  batch.delete(toolCallId);
  if (snapshot?.projected) {
    toolCardRenderer.paintTool(toolCallId);
  } else if (snapshot && state.getToolExecution(toolCallId)?.status === 'streaming') {
    toolCardRenderer.updateToolCard(snapshot);
  }
}

function flushRender() {
  if (renderFrameId !== null) cancelAnimationFrame(renderFrameId);
  renderFrameId = null;
  const generation = renderGeneration;
  const messages = pendingMessagePaints;
  const tools = pendingToolPaints;
  pendingMessagePaints = new Map();
  pendingToolPaints = new Map();
  isFlushingRender = true;
  try {
    if (pendingStreamStatus) updateStreamStatus();
    for (const element of messages.keys()) {
      if (generation !== renderGeneration) return;
      flushMessagePaint(element, messages);
    }
    for (const toolCallId of tools.keys()) {
      if (generation !== renderGeneration) return;
      flushToolPaint(toolCallId, tools);
    }
    if (generation !== renderGeneration) return;
    if (pendingScroll && followOutput && !explicitSmoothScroll) {
      const behavior = messagesContainer.style.getPropertyValue('scroll-behavior');
      const priority = messagesContainer.style.getPropertyPriority('scroll-behavior');
      messagesContainer.style.setProperty('scroll-behavior', 'auto');
      messagesContainer.scrollTop = messagesContainer.scrollHeight;
      lastScrollTop = messagesContainer.scrollTop;
      messagesContainer.style.setProperty('scroll-behavior', behavior, priority);
      // Don't schedule another frame for our own scroll-behavior changes.
      historyLayout.takeRecords();
    }
    // Keep motion-time demand until native scrollend can consume it.
    if (!explicitSmoothScroll) pendingScroll = false;
  } finally {
    isFlushingRender = false;
  }
}

function invalidateRender(preserveScroll = false) {
  renderGeneration++;
  if (renderFrameId !== null) cancelAnimationFrame(renderFrameId);
  renderFrameId = null;
  pendingMessagePaints.clear();
  pendingToolPaints.clear();
  pendingStreamStatus = false;
  pendingScroll = false;
  explicitSmoothScroll = false;
  if (!preserveScroll) {
    followOutput = true;
    lastScrollTop = 0;
  }
}

function canSend() {
  const session = state.getSession();
  return wsClient.isConnected && wsClient.gatewayReady && wsClient.sessionReady &&
    !wsClient.pendingSelection && (!sessionPreview || sessionPreview.phase === 'ready') &&
    state.sessionFile === wsClient.sessionFile &&
    !!session && session.status !== 'disconnected' && session.status !== 'closed';
}

function isCurrentSelection(generation, sessionId) {
  return generation === selectionGeneration && sessionId === wsClient.sessionId && canSend();
}

function saveDraft() {
  const session = state.getSession();
  if (!session) return;
  session.draft = messageInput.value;
  session.images = pendingImages;
  session.filePaths = pendingFilePaths;
}

function sessionRPC(cmd, sessionId = wsClient.sessionId) {
  const gatewayCommand = cmd.type === 'get_auth' || cmd.type === 'set_auth';
  if (!gatewayCommand && (!canSend() || !sessionId || sessionId !== wsClient.sessionId)) {
    return Promise.reject(new Error('Select a connected session first'));
  }
  return fetch('/api/rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...cmd, ...(sessionId ? { sessionId } : {}) }),
  });
}

// File browser
const fileSidebar = document.getElementById('file-sidebar');
const fileSidebarUp = document.getElementById('file-sidebar-up');
const fileList = document.getElementById('file-list');
const fileSidebarPath = document.getElementById('file-sidebar-path');
const fileBrowser = new FileBrowser(fileList, fileSidebarPath, messageInput, (filePath) => {
  const name = filePath.split(/[/\\]/).pop() || filePath;
  const ext = name.split('.').pop()?.toLowerCase() || '';
  pendingFilePaths.push({ path: filePath, name, ext });
  renderAttachmentPreviews();
}, () => wsClient.sessionReady ? wsClient.sessionId : null);

const agentsPanel = new AgentsPanel(document.getElementById('agents-panel'),
  document.getElementById('agents-running-count'));
const rightSidebar = new RightSidebar(mode => {
  agentsPanel.setVisible(mode === 'agents');
  if (mode === 'files' && canSend() && !fileBrowser.currentPath) fileBrowser.load();
  if (historyState?.scrollAnchor) restoreHistoryScrollAnchor();
  requestRenderScroll();
}, () => {
  if (historyState && !followOutput) historyState.scrollAnchor = captureHistoryScrollAnchor();
});
window.addEventListener('pagehide', () => agentsPanel.setConnected(false));
window.addEventListener('beforeunload', () => agentsPanel.destroy());

fileSidebarUp.addEventListener('click', () => {
  const parent = fileBrowser.getParentPath();
  if (parent) fileBrowser.load(parent);
});

fetch('/api/health').then(r => r.json()).then(data => {
  const names = { win32: 'Explorer', darwin: 'Finder', linux: 'file manager' };
  const name = names[data.platform] || 'file manager';
  document.getElementById('file-sidebar-finder').title = `Open in ${name}`;
}).catch(() => {});

document.getElementById('file-sidebar-finder').addEventListener('click', () => {
  if (fileBrowser.currentPath) {
    fetch('/api/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath: fileBrowser.currentPath }),
    });
  }
});


// ═══════════════════════════════════════
// Focus tracking for tab title notifications
// ═══════════════════════════════════════

window.addEventListener('focus', () => {
  hasFocus = true;
  unreadCount = 0;
  document.title = originalTitle;
});





window.addEventListener('blur', () => {
  hasFocus = false;
});

// An OPEN socket can be stale after suspension or a network change.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    flushRender();
    wsClient.checkConnection();
  }
});
window.addEventListener('online', () => {
  if (document.visibilityState === 'visible') wsClient.checkConnection();
});
window.addEventListener('pageshow', event => {
  if (event.persisted) wsClient.checkConnection();
});

// ═══════════════════════════════════════
// Scroll-to-bottom button + new message indicator
// ═══════════════════════════════════════

let draggingHistory = false;
messagesContainer.addEventListener('scroll', () => {
  const top = messagesContainer.scrollTop;
  // Keep the original fractional offset across rounded, programmatic scrolls.
  if (historyState && top !== lastScrollTop) historyState.resizeAnchor = null;
  const distance = messagesContainer.scrollHeight - top - messagesContainer.clientHeight;
  // A pending layout correction owns a clamp, not a deliberate scroll away.
  if (top < lastScrollTop && distance > 1 && (!pendingScroll || draggingHistory)) {
    followOutput = false;
    explicitSmoothScroll = false;
    pendingScroll = false;
  } else if (!explicitSmoothScroll && top !== lastScrollTop && distance <= 1) {
    followOutput = true;
  }
  lastScrollTop = top;
  const atBottom = distance <= 1;
  isScrolledUp = !atBottom;
  
  if (atBottom) {
    scrollBottomBtn.classList.add('hidden');
    scrollBottomBadge.classList.add('hidden');
    hasNewWhileScrolled = false;
  } else {
    scrollBottomBtn.classList.remove('hidden');
  }
});

function interruptRenderScroll() {
  explicitSmoothScroll = false;
  followOutput = false;
  pendingScroll = false;
  if (historyState) historyState.scrollAnchor = null;
}

messagesContainer.addEventListener('wheel', event => {
  if (event.deltaY < 0 || explicitSmoothScroll || historyState?.scrollAnchor) interruptRenderScroll();
}, { passive: true });
messagesContainer.addEventListener('touchstart', () => {
  draggingHistory = true;
  if (explicitSmoothScroll || historyState?.scrollAnchor) interruptRenderScroll();
}, { passive: true });
messagesContainer.addEventListener('pointerdown', event => {
  if (event.pointerType === 'mouse') draggingHistory = true;
  if (explicitSmoothScroll || historyState?.scrollAnchor) interruptRenderScroll();
});
function endHistoryDrag() {
  draggingHistory = false;
}
window.addEventListener('pointerup', endHistoryDrag);
window.addEventListener('pointercancel', event => {
  // Native touch panning cancels the pointer before the first scroll event.
  if (event.pointerType !== 'touch') endHistoryDrag();
});
window.addEventListener('touchend', endHistoryDrag);
window.addEventListener('touchcancel', endHistoryDrag);
window.addEventListener('blur', endHistoryDrag);
messagesContainer.addEventListener('keydown', event => {
  if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) ||
      ((explicitSmoothScroll || historyState?.scrollAnchor) &&
        ['ArrowDown', 'PageDown', 'End', ' '].includes(event.key))) {
    interruptRenderScroll();
  }
});
messagesContainer.addEventListener('scrollend', () => {
  // A resize event arrives after text reflows. Remember the row while reading,
  // without measuring the entire history on every scroll frame.
  if (historyState && !followOutput && !historyState.scrollAnchor && !historyState.resizeAnchor) {
    historyState.resizeAnchor = captureHistoryScrollAnchor();
  }
  if (!explicitSmoothScroll) return;
  explicitSmoothScroll = false;
  if (pendingScroll && followOutput) scheduleRender();
});

scrollBottomBtn.addEventListener('click', () => {
  if (historyState) historyState.scrollAnchor = null;
  const bottom = messagesContainer.scrollHeight;
  explicitSmoothScroll = bottom - messagesContainer.scrollTop - messagesContainer.clientHeight > 0;
  followOutput = true;
  pendingScroll = false;
  messagesContainer.scrollTo({ top: bottom, behavior: 'smooth' });
  scrollBottomBtn.classList.add('hidden');
  scrollBottomBadge.classList.add('hidden');
  hasNewWhileScrolled = false;
});

function showNewMessageBadge() {
  if (isScrolledUp) {
    hasNewWhileScrolled = true;
    scrollBottomBadge.classList.remove('hidden');
  }
}

// ═══════════════════════════════════════
// WebSocket event handlers
// ═══════════════════════════════════════

wsClient.addEventListener('connected', () => {
  updateConnectionStatus('connected');
  updateUI();
});

wsClient.addEventListener('disconnected', () => {
  agentsPanel.setConnected(false);
  toolDetails.cancelAll();
  finishStreamingMessage();
  state.setStreaming(false);
  state.disconnectQuestions();
  updateConnectionStatus('disconnected');
  updateUI();
});

wsClient.addEventListener('stateUpdate', (e) => {
  const data = e.detail;
  if (data.mode !== 'gateway') {
    updateUI();
    statusText.textContent = 'Session selection is not supported by this server';
    return;
  }
  const sessionFile = state.sessionFile || sessionStorage.getItem(selectedSessionKey) ||
    localStorage.getItem(selectedSessionKey) || data.defaultSessionFile;
  if (!sessionFile) {
    statusText.textContent = 'No session is available';
    return;
  }
  const pending = sessionPreview?.phase === 'waiting' && sessionPreview.sessionFile === sessionFile
    ? selectPreview(sessionPreview)
    : switchSession(sessionFile);
  pending.catch(error => {
    if (error.name !== 'AbortError') messageRenderer.renderError(error.message);
    updateUI();
  });
});

wsClient.addEventListener('sessionStatus', (e) => {
  sessionStatusRevision++;
  updateSessionStatus(e.detail);
});

wsClient.addEventListener('sessionDeleted', ({ detail: file }) => {
  sessionStatusRevision++;
  sidebar.setLive(file, false);
  sidebar.removeSession(file);
  for (const storage of [sessionStorage, localStorage]) {
    if (storage.getItem(selectedSessionKey) === file) storage.removeItem(selectedSessionKey);
  }
  const cached = previewCache.get(file);
  if (cached) {
    previewCacheBytes -= cached.bytes;
    previewCache.delete(file);
  }
  if (toolOwnerFile === file) toolOwnerFile = null;
  if (state.sessionFile === file) {
    // Never redirect a tab that has already moved to a different conversation.
    const fallback = wsClient.defaultSessionFile;
    if (fallback && fallback !== file) {
      switchSession(fallback, { previewOnly: !wsClient.gatewayReady, shareSelection: false }).catch(error => {
        if (error.name !== 'AbortError') messageRenderer.renderError(error.message);
      });
    } else {
      state.sessionFile = null;
      location.reload();
    }
  }
  state.sessions.delete(file);
});

wsClient.addEventListener('response', (e) => {
  // Command completion is a synchronization point for preceding progress.
  if (pendingStreamStatus) updateStreamStatus();
  const response = e.detail;
  state.handleQuestionResponse(response);
  if (response.command === 'answer_question') return;
  if (response.command === 'prompt') {
    const session = [...state.sessions.values()].find(item => item.sessionId === response.sessionId);
    if (session) {
      const prompt = [...session.pendingPrompts.values()].find(command => command.id === response.id);
      if (prompt && response.success === true) prompt.accepted = true;
      if (prompt && response.success === false) prompt.error = response.error || 'Command failed';
      if (response.success === false) {
        session.awaitingPrompt = [...session.pendingPrompts.values()].some(command => !command.error && !command.accepted && !command.deliveryUnknown);
      }
    }
  }
  if (response.success !== false) return;
  if (canSend() && response.sessionId === wsClient.sessionId) {
    messageRenderer.renderError(response.error || 'Command failed');
    updateUI();
  }
});

wsClient.addEventListener('reconnectFailed', () => {
  updateConnectionStatus('disconnected');
  messageRenderer.renderError('Connection lost. Please refresh the page.');
});

function applySessionEvent(event) {
  if (event.type === 'agents_state') {
    agentsPanel.replace(event, wsClient.sessionFile);
    return;
  }
  if (event.streamStats) state.getSession().streamStats = event.streamStats;
  state.applyQuestionEvent({
    sessionFile: wsClient.sessionFile, sessionId: wsClient.sessionId, epoch: wsClient.epoch,
  }, event);
  if (Object.hasOwn(event, 'todoState')) {
    state.todoState = event.todoState;
    todoPanelRenderer.render(state.todoState, state.getSession().todoExpanded);
  }
  handleRPCEvent(event);
  if (event.streamStats) scheduleStreamStatus();
  if (Object.hasOwn(event, 'todoState')) {
    todoHistoryRenderer.render(event.todoState, messagesContainer);
    requestRenderScroll();
  }
}

wsClient.addEventListener('rpcEvent', (e) => {
  if (snapshotPreparation) snapshotPreparation.events.push(e.detail);
  else applySessionEvent(e.detail);
});

wsClient.addEventListener('serverError', (e) => {
  if (canSend() && (!e.detail.sessionId || e.detail.sessionId === wsClient.sessionId)) {
    messageRenderer.renderError(e.detail.message);
  }
});

// Mirror mode: receive full state snapshot on connect
wsClient.addEventListener('mirrorSync', (e) => {
  handleMirrorSync(e.detail);
});

// ═══════════════════════════════════════
// RPC event handlers
// ═══════════════════════════════════════

function handleRPCEvent(event) {
  switch (event.type) {
    case 'agent_start':
      handleAgentStart();
      break;
    case 'agent_end':
      handleAgentEnd();
      break;
    case 'agent_settled':
      handleAgentSettled();
      break;
    case 'message_start':
      handleMessageStart(event.message);
      break;
    case 'message_update':
      handleMessageUpdate(event);
      break;
    case 'message_end':
      handleMessageEnd(event.message);
      break;
    case 'tool_execution_start':
      handleToolExecutionStart(event);
      break;
    case 'tool_execution_update':
      handleToolExecutionUpdate(event);
      break;
    case 'tool_execution_end':
      handleToolExecutionEnd(event);
      break;
    case 'compaction_start':
    case 'auto_compaction_start':
      handleCompactionStart();
      break;
    case 'compaction_end':
    case 'auto_compaction_end':
      handleCompactionEnd(event);
      break;
    case 'extension_ui_request':
      handleExtensionUIRequest(event);
      break;
    case 'extension_error':
      messageRenderer.renderError(`Extension error: ${event.error}`);
      break;
    case 'model_select':
      fetchModelInfo();
      break;
    case 'session_info_changed':
      sidebar.updateSessionName(state.sessionFile, event.name);
      break;
  }
}

function handleCompactionStart() {
  toolDetails.cancelAll();
  state.getSession().isCompacting = true;
  if (document.getElementById('compaction-indicator')) {
    updateUI();
    return;
  }
  const el = document.createElement('div');
  el.className = 'system-message compaction-message';
  el.id = 'compaction-indicator';
  el.innerHTML = '<span class="compaction-spinner">⟳</span> Compacting context…';
  conversationTarget().appendChild(el);
  messageRenderer.scrollToBottom();
  updateUI();
}

function handleCompactionEnd(event) {
  const session = state.getSession();
  session.isCompacting = false;
  session.compactionStats = null;
  const succeeded = !event.aborted && !event.error && !event.skipped && event.accepted !== false;
  const indicator = document.getElementById('compaction-indicator');
  const row = succeeded ? createCompactionHistory(event.summary || event.result?.summary, event.result?.id) : null;
  const id = row?.dataset.compactionId;
  const duplicate = id && messagesContainer.querySelector(`[data-compaction-id="${CSS.escape(id)}"]`);
  if (duplicate) indicator?.remove();
  else if (row) {
    if (indicator) indicator.replaceWith(row);
    else conversationTarget().appendChild(row);
  } else if (indicator) {
    indicator.textContent = event.aborted ? 'Context compaction stopped'
      : event.error ? `Context compaction failed: ${event.error}`
      : !succeeded ? 'Context compaction skipped'
      : 'Context compacted';
    indicator.classList.add('compaction-done');
    indicator.removeAttribute('id');
  }
  // Only a new successful compaction replaces the current context.
  if (succeeded && !duplicate) lastInputTokens = 0;
  updateTokenUsage();
  updateUI();
}

function handleAgentStart() {
  const session = state.getSession();
  session.isStreaming = true;
  session.awaitingPrompt = false;
  state.setStreaming(true);
  showTypingIndicator(true);
  updateUI();
}

function handleAgentEnd() {
  flushRender();
  finishStreamingMessage();
}

function handleAgentSettled() {
  handleAgentEnd();
  const session = state.getSession();
  session.isStreaming = false;
  session.awaitingPrompt = [...session.pendingPrompts.values()].some(command => !command.error && !command.accepted && !command.deliveryUnknown);
  state.setStreaming(false);
  showTypingIndicator(false);
  updateUI();

  // Notify via tab title if unfocused
  if (!hasFocus) {
    unreadCount++;
    document.title = `(${unreadCount}) ● ${originalTitle}`;

  }
}

let currentStreamingThinking = '';

function finishStreamingMessage(message = null) {
  if (currentStreamingElement) {
    const retracted = message && Array.isArray(message.content) && !message.content.length &&
      !!(currentStreamingText || currentStreamingThinking);
    if (message) {
      currentStreamingText = getMessageText(message);
      currentStreamingThinking = Array.isArray(message.content)
        ? message.content.filter(block => block.type === 'thinking').map(block => block.thinking).join('')
        : '';
      pendingMessagePaints.set(currentStreamingElement, {
        text: currentStreamingText,
        thinking: currentStreamingThinking,
      });
    }
    flushMessagePaint(currentStreamingElement);
    messageRenderer.finalizeStreamingMessage(
      currentStreamingElement, message?.usage || null, currentStreamingThinking,
      Array.isArray(message?.content) ? message.content : [], retracted
    );
  }
  currentStreamingElement = null;
  currentStreamingText = '';
  currentStreamingThinking = '';
}

function handleMessageStart(message) {
  if (message.role === 'assistant') {
    finishStreamingMessage();
    currentStreamingElement = messageRenderer.renderAssistantMessage(
      { content: '' },
      true
    );
  } else if (message.role === 'user') {
    const session = state.getSession();
    const clientMessageId = reconcilePrompt(message);
    session.awaitingPrompt = [...session.pendingPrompts.values()].some(command => !command.error && !command.accepted && !command.deliveryUnknown);
    const existing = clientMessageId && messagesContainer.querySelector(
      `.message.user[data-client-message-id="${CSS.escape(clientMessageId)}"]`
    );
    if (!existing) {
      const content = getMessageText(message);
      const attachments = Array.isArray(message.content) ? message.content.filter(block => block.type !== 'text') : [];
      if (content || attachments.length) {
        renderUserMessage({ content, attachments, clientMessageId, pasteLengths: message.pasteLengths });
      }
    } else if (conversationSets.enabled) {
      conversationSets.user({ ...message, clientMessageId });
      routeConversation();
    }
  }
}

function getMessageText(message) {
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
  }
  return '';
}

function reconcilePrompt(message, entry, allowUnidentified = true) {
  const session = state.getSession();
  const entryId = entry?.id;
  sidebar.updateLastUserInput(state.sessionFile, message.timestamp, entry?.timestamp);
  const key = message.timestamp ?? entryId;
  let clientMessageId = message.clientMessageId || session.userMessageIds.get(key);
  // Terminal extension sends have no client identity. Match only a new host
  // message, never an older equal-text entry already observed in history.
  if (!clientMessageId && allowUnidentified && typeof message.timestamp === 'number' &&
      message.timestamp > session.lastMessageTimestamp && !session.userMessageIds.has(key)) {
    clientMessageId = [...session.pendingPrompts.values()]
      .find(command => !command.error && !command.deliveryAcknowledged &&
        command.message === getMessageText(message))?.clientMessageId;
  }
  if (key !== undefined) session.userMessageIds.set(key, clientMessageId || null);
  if (typeof message.timestamp === 'number') {
    session.lastMessageTimestamp = Math.max(session.lastMessageTimestamp, message.timestamp);
  }
  if (clientMessageId && session.pendingPrompts.delete(clientMessageId)) {
    messagesContainer.querySelector(`[data-delivery-unknown="${CSS.escape(clientMessageId)}"]`)?.remove();
    // History will render the committed record in its chronological position.
    if (entryId !== undefined) {
      messagesContainer.querySelector(`.message.user[data-client-message-id="${CSS.escape(clientMessageId)}"]`)?.remove();
    }
  }
  return clientMessageId;
}

function handleMessageUpdate(event) {
  const { assistantMessageEvent } = event;

  if (assistantMessageEvent?.type === 'thinking_delta') {
    currentStreamingThinking += assistantMessageEvent.delta;
  } else if (assistantMessageEvent?.type === 'text_delta') {
    currentStreamingText += assistantMessageEvent.delta;
  } else {
    return;
  }
  if (!currentStreamingElement) {
    currentStreamingElement = messageRenderer.renderAssistantMessage({ content: '' }, true);
  }
  pendingMessagePaints.set(currentStreamingElement, {
    text: currentStreamingText,
    thinking: currentStreamingThinking,
  });
  scheduleRender();
}

function handleMessageEnd(message) {
  if (message?.role === 'user') {
    sidebar.updateLastUserInput(state.sessionFile, message.timestamp);
    return;
  }
  if (conversationSets.enabled && message?.role === 'toolResult' && message.tool) {
    toolCardRenderer.addHistoryResult(message.toolCallId, { tool: message.tool }, message.isError);
    return;
  }
  if (message?.role !== 'assistant') return;
  if (!currentStreamingElement) {
    currentStreamingElement = messageRenderer.renderAssistantMessage({ content: '' }, true);
  }
  finishStreamingMessage(message);
  if (conversationSets.enabled) {
    for (const block of message.content || []) {
      if (block.type === 'toolCall' && block.tool) toolCardRenderer.updateToolCard(block.tool);
    }
  }
  const usage = message.usage;

  // Track session cost and tokens
  if (usage?.cost?.total) {
    sessionTotalCost += usage.cost.total;
  }
  if (usage?.input) {
    lastInputTokens = usage.input + (usage.cacheRead || 0);
    lastUsage = usage;
  }
  updateCostDisplay();
  updateTokenUsage();
  showNewMessageBadge();
}

function handleToolExecutionStart(event) {
  pendingToolPaints.delete(event.toolCallId);
  if (event.tool) {
    state.addToolExecution(event.toolCallId, event.tool);
    toolCardRenderer.createToolCard(event.tool);
    return;
  }
  const { toolCallId, toolName, args } = event;

  state.addToolExecution(toolCallId, {
    toolName,
    args,
    status: 'pending',
  });

  toolCardRenderer.createToolCard(state.getToolExecution(toolCallId));
}

function handleToolExecutionUpdate(event) {
  if (event.tool) {
    state.updateToolExecution(event.toolCallId, event.tool);
    if (conversationSets.enabled && event.tool.status === 'streaming') {
      toolCardRenderer.updateToolCard(event.tool, true);
      pendingToolPaints.set(event.toolCallId, { projected: true });
      scheduleRender();
    } else {
      pendingToolPaints.delete(event.toolCallId);
      toolCardRenderer.updateToolCard(event.tool);
    }
    return;
  }
  const { toolCallId, partialResult } = event;
  const output = formatToolOutput(partialResult);

  state.updateToolExecution(toolCallId, {
    status: 'streaming',
    output,
  });

  pendingToolPaints.set(toolCallId, {
    toolCallId,
    status: 'streaming',
    // Empty partials retain the last nonempty output, including an unpainted one.
    output: output || pendingToolPaints.get(toolCallId)?.output || '',
  });
  scheduleRender();
}

function handleToolExecutionEnd(event) {
  if (event.tool) {
    pendingToolPaints.delete(event.toolCallId);
    state.updateToolExecution(event.toolCallId, event.tool);
    toolCardRenderer.finalizeToolCard(event.toolCallId, { tool: event.tool }, event.tool.status === 'error');
    return;
  }
  const { toolCallId, result, isError } = event;
  const output = formatToolOutput(result);

  flushToolPaint(toolCallId);
  state.updateToolExecution(toolCallId, {
    status: isError ? 'error' : 'complete',
    output,
    isError,
  });

  toolCardRenderer.finalizeToolCard(toolCallId, result, isError);
  requestRenderScroll();
}

function handleExtensionUIRequest(event) {
  if (event.method !== 'notify') {
    if (dialogHandler.currentDialog) {
      pendingDialogRequests.push(event);
      return;
    }
    const sessionId = event.sessionId || wsClient.sessionId;
    const handler = new DialogHandler(document.getElementById('dialog-container'), {
      send: response => {
        wsClient.send({ ...response, sessionId });
        if (dialogHandler === handler && pendingDialogRequests.length) {
          handleExtensionUIRequest(pendingDialogRequests.shift());
        }
      },
    }, requestRenderScroll);
    dialogHandler = handler;
  }
  switch (event.method) {
    case 'select':
      dialogHandler.showSelect(event);
      break;
    case 'confirm':
      dialogHandler.showConfirm(event);
      break;
    case 'input':
      dialogHandler.showInput(event);
      break;
    case 'editor':
      dialogHandler.showEditor(event);
      break;
    case 'notify':
      dialogHandler.showNotification(event);
      break;
    default:
      console.warn('[App] Unknown extension UI method:', event.method);
  }
}

function formatToolOutput(result) {
  if (!result) return '';

  if (result.content && Array.isArray(result.content)) {
    return result.content
      .map((block) => {
        if (block.type === 'text') return block.text;
        return JSON.stringify(block);
      })
      .join('\n');
  }

  return JSON.stringify(result, null, 2);
}

// ═══════════════════════════════════════
// Input handling — textarea with auto-resize
// ═══════════════════════════════════════

const mobileInput = navigator.userAgentData?.mobile
  || /Android|iPhone|iPad|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
messageInput.enterKeyHint = mobileInput ? 'enter' : 'send';

chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  sendMessage();
});

messageInput.addEventListener('keydown', (e) => {
  // Mobile devices use Send; desktop Enter sends, Shift+Enter inserts newline.
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !mobileInput) {
    e.preventDefault();
    sendMessage();
  }
});

// Auto-resize textarea
messageInput.addEventListener('input', () => {
  messageInput.style.height = 'auto';
  messageInput.style.height = Math.min(messageInput.scrollHeight, 200) + 'px';
  saveDraft();
  updateComposerActions();
});

// ═══════════════════════════════════════
// Attachments (images + file browser paths)
// ═══════════════════════════════════════

const attachBtn = document.getElementById('attach-btn');
const imageInput = document.getElementById('image-input');
const imagePreviews = document.getElementById('image-previews');

let pendingImages = [];     // { data: base64, mimeType }
let pendingFilePaths = [];  // { path, name, ext } — from file browser (populated by callback above)

const MAX_IMAGE_DIM = 2048;
const VALID_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico']);

function getFileChipIcon(name) {
  return getFileIcon(name || 'file', false);
}

function processImageFile(file) {
  return new Promise((resolve, reject) => {
    const mimeType = VALID_MIME_TYPES.includes(file.type) ? file.type : 'image/png';

    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (width > MAX_IMAGE_DIM || height > MAX_IMAGE_DIM) {
          const scale = MAX_IMAGE_DIM / Math.max(width, height);
          width = Math.round(width * scale);
          height = Math.round(height * scale);
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);

        const outputMime = (mimeType === 'image/jpeg') ? 'image/jpeg' : 'image/png';
        const quality = (outputMime === 'image/jpeg') ? 0.85 : undefined;
        const dataUrl = canvas.toDataURL(outputMime, quality);
        const base64 = dataUrl.split(',')[1];
        if (!base64) { reject(new Error('Failed to encode image')); return; }
        resolve({ data: base64, mimeType: outputMime });
      };
      img.onerror = () => reject(new Error('Failed to decode image'));
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

async function addAttachments(files) {
  const session = state.getSession();
  const generation = selectionGeneration;
  if (!session || !canSend()) return;
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue;
    try {
      const image = await processImageFile(file);
      if (generation !== selectionGeneration) return;
      session.images.push(image);
    } catch (e) {
      console.error('[Tau] Image processing failed:', e);
    }
  }
  if (generation === selectionGeneration && session === state.getSession()) {
    pendingImages = session.images;
    renderAttachmentPreviews();
  }
}

attachBtn.addEventListener('click', () => imageInput.click());

imageInput.addEventListener('change', () => {
  addAttachments([...imageInput.files]);
  imageInput.value = '';
});

// Drag & drop on input
messageInput.addEventListener('dragover', (e) => { e.preventDefault(); });
messageInput.addEventListener('drop', (e) => {
  e.preventDefault();
  if (e.dataTransfer.files.length > 0) addAttachments(e.dataTransfer.files);
});

// Keep native paste for short edits, inline replacements and slash commands.
messageInput.addEventListener('paste', (e) => {
  const files = [];
  for (const item of e.clipboardData.items) {
    if (!item.type.startsWith('image/')) continue;
    files.push(item.getAsFile());
  }
  if (files.length) {
    addAttachments(files);
    return;
  }
  const text = e.clipboardData.getData('text/plain');
  if (!canSend() || messageInput.selectionStart !== messageInput.value.length ||
      messageInput.value.trimStart().startsWith('/') || text.length < 1000 ||
      Array.from(text).length < 1000 || !text.trim()) return;
  e.preventDefault();
  state.getSession().pastes.push(text);
  renderAttachmentPreviews();
});

function makeRemoveBtn(onClick) {
  const btn = document.createElement('button');
  btn.className = 'image-preview-remove';
  btn.setAttribute('aria-label', 'Remove');
  btn.textContent = '✕';
  btn.addEventListener('click', onClick);
  return btn;
}

function renderAttachmentPreviews() {
  saveDraft();
  updateComposerActions();
  imagePreviews.innerHTML = '';
  const pastes = state.getSession()?.pastes || [];
  const hasAny = pendingImages.length > 0 || pendingFilePaths.length > 0 || pastes.length > 0;
  if (!hasAny) { imagePreviews.classList.add('hidden'); return; }
  imagePreviews.classList.remove('hidden');

  pastes.forEach((text, index) => {
    const card = document.createElement('div');
    card.className = 'paste-preview';
    card.appendChild(pasteCard(text, index));
    const remove = makeRemoveBtn(() => {
      pastes.splice(index, 1);
      renderAttachmentPreviews();
    });
    remove.setAttribute('aria-label', `Remove pasted text ${index + 1}`);
    card.appendChild(remove);
    imagePreviews.appendChild(card);
  });

  // Binary image chips
  pendingImages.forEach((img, i) => {
    const el = document.createElement('div');
    el.className = 'image-preview';
    const thumb = document.createElement('img');
    thumb.src = `data:${img.mimeType};base64,${img.data}`;
    el.appendChild(thumb);
    el.appendChild(makeRemoveBtn(() => { pendingImages.splice(i, 1); renderAttachmentPreviews(); }));
    imagePreviews.appendChild(el);
  });

  // File browser path chips
  pendingFilePaths.forEach((fp, i) => {
    const el = document.createElement('div');
    const removeBtn = makeRemoveBtn(() => {
      const withSpace = fp.path + ' ';
      messageInput.value = messageInput.value.includes(withSpace)
        ? messageInput.value.replace(withSpace, '')
        : messageInput.value.replace(fp.path, '');
      messageInput.dispatchEvent(new Event('input'));
      pendingFilePaths.splice(i, 1);
      renderAttachmentPreviews();
    });

    if (IMAGE_EXTS.has(fp.ext)) {
      el.className = 'image-preview';
      el.title = fp.path;
      const thumb = document.createElement('img');
      thumb.src = `/api/file/preview?path=${encodeURIComponent(fp.path)}`;
      thumb.onerror = () => {
        el.classList.add('file-chip');
        thumb.remove();
        const icon = document.createElement('span');
        icon.className = 'file-chip-icon';
        icon.textContent = getFileChipIcon(fp.name);
        const label = document.createElement('span');
        label.className = 'file-chip-name';
        label.textContent = fp.name;
        el.insertBefore(label, removeBtn);
        el.insertBefore(icon, label);
      };
      el.appendChild(thumb);
    } else {
      el.className = 'image-preview file-chip';
      el.title = fp.path;
      const icon = document.createElement('span');
      icon.className = 'file-chip-icon';
      icon.textContent = getFileChipIcon(fp.ext);
      const label = document.createElement('span');
      label.className = 'file-chip-name';
      label.textContent = fp.name;
      el.appendChild(icon);
      el.appendChild(label);
    }

    el.appendChild(removeBtn);
    imagePreviews.appendChild(el);
  });
}

// ═══════════════════════════════════════
// Send message (with images)
// ═══════════════════════════════════════

function sendMessage() {
  if (!canSend()) return;
  const session = state.getSession();
  const instruction = messageInput.value.trim();
  if (instruction.startsWith('/')) {
    sendSlashCommand(instruction);
    return;
  }
  const message = [instruction, ...session.pastes].filter(Boolean).join('\n\n');
  if (!message && pendingImages.length === 0) return;
  const pasteLengths = session.pastes.map(text => text.length);
  if (session.pastes.length) {
    rememberPastes(session.sessionId, message, session.pastes);
    session.pastes = [];
  }

  messageInput.value = '';
  messageInput.style.height = 'auto';

  const cmd = {
    type: 'prompt', origin: 'person', id: wsClient.nextRequestId(), sessionId: session.sessionId,
    clientMessageId: Array.from(crypto.getRandomValues(new Uint32Array(4)), value => value.toString(16)).join('-'),
    message: message || '(see attached image)',
    ...(pasteLengths.length ? { pasteLengths } : {}),
  };

  if (pendingImages.length > 0) {
    cmd.images = pendingImages.map(img => {
      console.log(`[Tau] Sending image: mimeType=${img.mimeType}, dataLen=${img.data?.length}`);
      return { type: 'image', data: img.data, mimeType: img.mimeType || 'image/png' };
    });
    pendingImages = [];
  }

  pendingFilePaths = [];
  renderAttachmentPreviews();

  followOutput = true;
  explicitSmoothScroll = false;
  requestRenderScroll();

  if (session.isStreaming || session.isCompacting || session.hasPendingMessages ||
      session.awaitingPrompt || hasUnconfirmedDelivery(session)) {
    // Queue it — show as bubble above input
    session.queue.push(cmd);
    renderQueuedMessages();
    return;
  }

  if (wsClient.send(cmd)) {
    session.pendingPrompts.set(cmd.clientMessageId, cmd);
    session.awaitingPrompt = true;
    renderUserMessage({
      content: cmd.message, images: cmd.images, clientMessageId: cmd.clientMessageId, pasteLengths: cmd.pasteLengths,
    });
  }
}

function renderPendingPrompts() {
  const session = state.getSession();
  for (const cmd of session.pendingPrompts.values()) {
    renderUserMessage({
      content: cmd.message, images: cmd.images, clientMessageId: cmd.clientMessageId, pasteLengths: cmd.pasteLengths,
    });
    if (cmd.error) messageRenderer.renderError(cmd.error);
    else if (cmd.deliveryUnknown) {
      const notice = document.createElement('div');
      notice.className = 'system-message delivery-notice';
      notice.dataset.deliveryUnknown = cmd.clientMessageId;
      notice.setAttribute('role', 'status');
      notice.textContent = 'Delivery is not confirmed. Check the conversation before sending this input again.\n';
      if (!cmd.deliveryAcknowledged) {
        const button = document.createElement('button');
        button.className = 'delivery-continue';
        button.textContent = 'Continue without resending';
        button.addEventListener('click', () => {
          cmd.deliveryAcknowledged = true;
          notice.textContent = 'Delivery remains unconfirmed. Continued without resending.';
          flushQueue(session);
        });
        notice.append('Queued messages are paused.\n', button);
      }
      messagesContainer.appendChild(notice);
    }
  }
  session.awaitingPrompt = [...session.pendingPrompts.values()].some(command => !command.error && !command.accepted && !command.deliveryUnknown);
}

const queuedMessagesEl = document.getElementById('queued-messages');

function renderQueuedMessages() {
  const messageQueue = state.getSession()?.queue || [];
  queuedMessagesEl.innerHTML = '';
  if (messageQueue.length === 0) {
    queuedMessagesEl.classList.add('hidden');
    return;
  }
  queuedMessagesEl.classList.remove('hidden');
  messageQueue.forEach((cmd, i) => {
    const { instruction, pastes } = splitPastes(cmd.sessionId, cmd.message, cmd.pasteLengths);
    const preview = [instruction, ...pastes.map(() => 'Pasted text.txt')].filter(Boolean).join(' · ');
    const el = document.createElement('div');
    el.className = 'queued-msg';
    el.innerHTML = `
      <span class="queued-msg-label">Queued</span>
      <span class="queued-msg-text">${escapeHtml(preview)}</span>
      <button class="queued-msg-cancel" title="Cancel">×</button>
    `;
    el.querySelector('.queued-msg-cancel').addEventListener('click', () => {
      messageQueue.splice(i, 1);
      renderQueuedMessages();
    });
    queuedMessagesEl.appendChild(el);
  });
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

function hasUnconfirmedDelivery(session) {
  return [...session.pendingPrompts.values()].some(command =>
    command.deliveryUnknown && !command.deliveryAcknowledged && !command.error);
}

function flushQueue(session = state.getSession()) {
  const background = session !== state.getSession();
  if (!background && !canSend()) return;
  if (!wsClient.isConnected || !wsClient.gatewayReady ||
      !session?.sessionId || session.isStreaming || session.isCompacting ||
      session.hasPendingMessages || session.awaitingPrompt || hasUnconfirmedDelivery(session)) return;
  if (session.status === 'disconnected' || session.status === 'closed') return;
  const cmd = session.queue[0];
  if (cmd && wsClient.send(cmd, { background })) {
    session.queue.shift();
    session.pendingPrompts.set(cmd.clientMessageId, cmd);
    session.awaitingPrompt = true;
    if (session === state.getSession()) {
      renderUserMessage({
        content: cmd.message, images: cmd.images, clientMessageId: cmd.clientMessageId, pasteLengths: cmd.pasteLengths,
      });
      renderQueuedMessages();
    }
  }
}

abortBtn.addEventListener('click', () => {
  if (!canSend() || !wsClient.send({ type: 'abort' })) return;
  messageRenderer.renderError('Aborted by user');
  showTypingIndicator(false);
});

// ═══════════════════════════════════════
// Command Palette
// ═══════════════════════════════════════

const commandBtn = document.getElementById('command-btn');
const commandPalette = document.getElementById('command-palette');
const commandPaletteOverlay = document.getElementById('command-palette-overlay');
const commandList = document.getElementById('command-list');
const commandSearch = document.getElementById('command-search');
const commandStatus = document.getElementById('command-status');
let agentCommands = [];
let commandReturnFocus = null;

const slashCommands = [
  { name: 'help', description: 'Browse available commands', action: () => openCommandPalette() },
  { name: 'name', description: 'Rename this session', args: '<name>', action: async (args) => {
    const generation = selectionGeneration;
    if (!args) throw new Error('Usage: /name <name>');
    const sessionId = wsClient.sessionId;
    const result = await rpcCommand({ type: 'set_session_name', name: args });
    if (!isCurrentSelection(generation, sessionId)) return;
    if (!result?.success) throw new Error(result?.error || 'Rename failed');
    sidebar.updateSessionName(state.sessionFile, args);
    messageRenderer.renderSystemMessage(`Session renamed: ${args}`);
  } },
  { name: 'stats', description: 'Show session statistics', action: () => showSessionStats() },
  { name: 'compact', description: 'Compact context', args: '[instructions]', action: async (args) => {
    if (state.isStreaming) throw new Error('Wait for the current response before compacting.');
    const result = await rpcCommand({ type: 'compact', customInstructions: args || undefined }, 'Compacting...');
    if (!result?.success) throw new Error(result?.error || 'Compaction failed');
  } },
  { name: 'model', description: 'Choose a model', action: () => openModelDropdown() },
  { name: 'settings', description: 'Open settings', action: () => openSettings() },
  { name: 'abort', description: 'Stop the current response', action: async () => {
    const result = await rpcCommand({ type: 'abort' });
    if (!result?.success) throw new Error(result?.error || 'Abort failed');
  } },
  { name: 'export', description: 'Export this session as HTML', action: () => rpcExportHtml() },
];

async function sendSlashCommand(message) {
  const generation = selectionGeneration;
  if (!canSend()) return;
  const session = state.getSession();
  if (session.slashPending) return;
  const sessionId = wsClient.sessionId;
  const draft = messageInput.value;
  try {
    if (pendingImages.length || pendingFilePaths.length || session.pastes.length) throw new Error('Send attachments separately from commands.');
    if (message === '/') { openCommandPalette(); return; }
    const [, name, args = ''] = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(message) || [];
    const local = slashCommands.find(cmd => cmd.name === name);
    session.slashPending = true;
    if (local) {
      if (!local.args && args) throw new Error(`/${name} does not accept arguments.`);
      await local.action(args);
    } else {
      const result = await rpcCommand({ type: 'run_slash_command', message }, 'Submitting command...');
      if (!result?.success) throw new Error(result?.error || 'Command submission failed');
      if (isCurrentSelection(generation, sessionId)) messageRenderer.renderSystemMessage(`Submitted /${name}`);
    }
    // Do not erase text the user entered while the request was in flight.
    if (isCurrentSelection(generation, sessionId) && messageInput.value === draft) {
      messageInput.value = '';
      messageInput.style.height = 'auto';
      saveDraft();
      updateComposerActions();
    } else if (session.draft === draft) {
      session.draft = '';
    }
  } catch (error) {
    if (isCurrentSelection(generation, sessionId)) messageRenderer.renderError(error.message);
  } finally {
    session.slashPending = false;
  }
}

const commands = [
  { icon: '🗜️', label: 'Compact', desc: 'Compact context to save tokens', action: () => rpcCommand({ type: 'compact' }, 'Compacting...') },
  { icon: '📋', label: 'Export HTML', desc: 'Export session as HTML file', action: () => rpcExportHtml() },
  { icon: '📊', label: 'Session Stats', desc: 'Show session statistics', action: () => showSessionStats() },
  { icon: '⬇️', label: 'Expand All Tools', desc: 'Expand all tool cards', action: () => toolCardRenderer.expandAll() },
  { icon: '⬆️', label: 'Collapse All Tools', desc: 'Collapse all tool cards', action: () => toolCardRenderer.collapseAll() },

];

function renderCommandList() {
  commandList.innerHTML = '';
  const query = commandSearch.value.trim().replace(/^\//, '').toLowerCase();
  const choices = commands.concat([
    ...slashCommands.map(cmd => ({ ...cmd, source: 'Tau' })),
    ...agentCommands.filter(cmd => !slashCommands.some(local => local.name === cmd.name)),
  ].map(cmd => ({
    icon: '/',
    label: `/${cmd.name}${cmd.args ? ` ${cmd.args}` : ''}`,
    desc: `${cmd.description || 'Agent command'} · ${cmd.source || 'agent'}`,
    action: () => {
      messageInput.value = `/${cmd.name} `;
      messageInput.dispatchEvent(new Event('input'));
      messageInput.focus();
      messageInput.style.height = 'auto';
    },
  })));
  choices.filter(cmd => `${cmd.label} ${cmd.desc}`.toLowerCase().includes(query)).forEach(cmd => {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'command-item';
    el.innerHTML = `
      <div class="command-icon" aria-hidden="true">${escapeHtml(cmd.icon)}</div>
      <div>
        <div class="command-label">${escapeHtml(cmd.label)}</div>
        <div class="command-desc">${escapeHtml(cmd.desc)}</div>
      </div>
    `;
    el.addEventListener('click', async () => {
      const generation = selectionGeneration;
      const sessionId = wsClient.sessionId;
      closeCommandPalette();
      try {
        await cmd.action();
      } catch (error) {
        if (isCurrentSelection(generation, sessionId)) messageRenderer.renderError(error.message);
      }
    });
    commandList.appendChild(el);
  });
  if (!commandList.children.length) {
    const empty = document.createElement('div');
    empty.className = 'command-hint';
    empty.textContent = 'No matching commands.';
    commandList.appendChild(empty);
  }
}

async function openCommandPalette() {
  const generation = selectionGeneration;
  if (!canSend()) return;
  const sessionId = wsClient.sessionId;
  if (!commandPalette.classList.contains('hidden')) return;
  commandReturnFocus = document.activeElement;
  commandSearch.value = '';
  renderCommandList();
  commandPalette.classList.remove('hidden');
  commandPaletteOverlay.classList.remove('hidden');
  commandSearch.focus();
  commandStatus.textContent = 'Loading agent commands...';
  try {
    const response = await sessionRPC({ type: 'get_commands' }, sessionId);
    const result = await response.json();
    if (!isCurrentSelection(generation, sessionId)) return;
    if (!response.ok || !result.success) throw new Error(result.error || 'Cannot load agent commands');
    agentCommands = result.data.commands;
    commandStatus.textContent = '';
    renderCommandList();
  } catch (error) {
    if (!isCurrentSelection(generation, sessionId)) return;
    agentCommands = [];
    commandStatus.textContent = error.message;
    renderCommandList();
  }
}

function closeCommandPalette() {
  commandPalette.classList.add('hidden');
  commandPaletteOverlay.classList.add('hidden');
  commandReturnFocus?.focus();
}

commandBtn.addEventListener('click', openCommandPalette);
commandPaletteOverlay.addEventListener('click', closeCommandPalette);
document.getElementById('command-close').addEventListener('click', closeCommandPalette);
commandSearch.addEventListener('input', renderCommandList);
commandPalette.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  const items = [...commandList.querySelectorAll('button')];
  const index = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const next = e.key === 'ArrowDown' ? index + 1 : index < 0 ? items.length - 1 : index - 1;
    (items[next] || commandSearch).focus();
  } else if (e.key === 'Enter' && document.activeElement === commandSearch) {
    e.preventDefault();
    items[0]?.click();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeCommandPalette();
  } else if (e.key === 'Tab') {
    const focusable = [...commandPalette.querySelectorAll('button, input')];
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
});

async function rpcCommand(cmd, statusMsg) {
  const generation = selectionGeneration;
  const sessionId = cmd.sessionId || wsClient.sessionId;
  try {
    if (statusMsg) statusText.textContent = statusMsg;
    const resp = await sessionRPC(cmd, sessionId);
    const data = await resp.json();
    if (isCurrentSelection(generation, sessionId)) {
      statusText.textContent = data.success ? 'Done' : data.error || 'Failed';
      setTimeout(() => {
        if (isCurrentSelection(generation, sessionId)) updateUI();
      }, data.success ? 2000 : 3000);
    }
    return data;
  } catch (e) {
    if (isCurrentSelection(generation, sessionId)) {
      statusText.textContent = e.message;
    }
    return { success: false, error: e.message, sessionId };
  }
}

async function rpcExportHtml() {
  const generation = selectionGeneration;
  const sessionId = wsClient.sessionId;
  const data = await rpcCommand({ type: 'export_html' }, 'Exporting...');
  if (!isCurrentSelection(generation, sessionId)) return;
  if (!data?.success) throw new Error(data?.error || 'Export failed');
  if (data?.success && data.data?.path) {
    statusText.textContent = `Exported: ${data.data.path}`;
    setTimeout(() => { if (isCurrentSelection(generation, sessionId)) updateUI(); }, 4000);
  }
}

async function showSessionStats() {
  const generation = selectionGeneration;
  const sessionId = wsClient.sessionId;
  const data = await rpcCommand({ type: 'get_session_stats' }, 'Loading stats...');
  if (!isCurrentSelection(generation, sessionId)) return;
  if (!data?.success) throw new Error(data?.error || 'Cannot load session stats');
  if (data?.success && data.data) {
    const s = data.data;
    const lines = [
      `📊 Session Stats`,
      `Messages: ${s.totalMessages} (${s.userMessages} user, ${s.assistantMessages} assistant)`,
      `Tool calls: ${s.toolCalls}`,
    ];
    if (s.tokens) {
      lines.push(`Context: ~${(s.tokens.input / 1000).toFixed(1)}k tokens`);
    }
    messageRenderer.renderSystemMessage(lines.join('\n'));
  }
}

// ═══════════════════════════════════════
// Model Picker
// ═══════════════════════════════════════

const modelDropdown = document.getElementById('model-dropdown');
const modelDropdownBtn = document.getElementById('model-dropdown-btn');
const modelDropdownLabel = document.getElementById('model-dropdown-label');
const modelDropdownMenu = document.getElementById('model-dropdown-menu');
const thinkingBtn = document.getElementById('thinking-btn');
function updateThinkingBtn() {
  thinkingBtn.textContent = currentThinkingLevel;
  thinkingBtn.classList.toggle('off', currentThinkingLevel === 'off');
}
let currentModelId = '';
let availableModels = [];
let currentThinkingLevel = 'off';

async function fetchModelInfo() {
  const generation = selectionGeneration;
  if (!canSend()) return;
  const sessionId = wsClient.sessionId;
  try {
    const [modelsResp, stateResp] = await Promise.all([
      sessionRPC({ type: 'get_available_models' }, sessionId),
      sessionRPC({ type: 'get_state' }, sessionId),
    ]);
    const modelsData = await modelsResp.json();
    const stateData = await stateResp.json();
    if (!isCurrentSelection(generation, sessionId)) return;

    if (modelsData.success && modelsData.data?.models) {
      availableModels = modelsData.data.models;
    }
    if (stateData.success && stateData.data?.model) {
      currentModelId = stateData.data.model.id || '';
      updateModelLabel();

      const model = availableModels.find(m => m.id === currentModelId);
      if (model?.contextWindow) {
        contextWindowSize = model.contextWindow;
        updateTokenUsage();
      }
    }
    if (stateData.success && stateData.data?.thinkingLevel) {
      currentThinkingLevel = stateData.data.thinkingLevel;
      updateThinkingBtn();
    }
  } catch (e) {
    // ignore
  }
}

function updateModelLabel() {
  const shortName = currentModelId.replace(/^claude-/, '').replace(/-\d{8}$/, '');
  modelDropdownLabel.textContent = shortName || 'model';
}

function toggleModelDropdown() {
  const isOpen = !modelDropdownMenu.classList.contains('hidden');
  if (isOpen) {
    closeModelDropdown();
  } else {
    openModelDropdown();
  }
}

function openModelDropdown() {
  const generation = selectionGeneration;
  if (!canSend()) return;
  const sessionId = wsClient.sessionId;
  modelDropdownMenu.innerHTML = '';

  // Search input
  const search = document.createElement('input');
  search.className = 'model-dropdown-search';
  search.placeholder = 'Search models…';
  search.type = 'text';
  modelDropdownMenu.appendChild(search);

  // Items container
  const itemsContainer = document.createElement('div');
  itemsContainer.className = 'model-dropdown-items';
  modelDropdownMenu.appendChild(itemsContainer);

  function renderItems(filter) {
    itemsContainer.innerHTML = '';
    const query = (filter || '').toLowerCase();
    availableModels.forEach(m => {
      const shortName = m.id.replace(/-\d{8}$/, '');
      const providerStr = m.provider || '';
      if (query && !shortName.toLowerCase().includes(query) && !providerStr.toLowerCase().includes(query)) return;

      const el = document.createElement('div');
      el.className = `model-dropdown-item${m.id === currentModelId ? ' active' : ''}`;
      const ctxK = m.contextWindow ? `${(m.contextWindow / 1000).toFixed(0)}k` : '';
      const providerLabel = m.provider && m.provider !== 'anthropic' ? `<span class="model-dropdown-item-provider">${m.provider}</span>` : '';
      el.innerHTML = `<span>${shortName}${providerLabel}</span><span class="model-dropdown-item-ctx">${ctxK}</span>`;
      el.addEventListener('click', async () => {
        closeModelDropdown();
        const display = m.id.replace(/^claude-/, '').replace(/-\d{8}$/, '');
        const result = await rpcCommand({ type: 'set_model', sessionId, provider: m.provider, modelId: m.id }, `Switching to ${display}...`);
        if (!isCurrentSelection(generation, sessionId) || !result?.success) return;
        currentModelId = m.id;
        updateModelLabel();
        if (m.contextWindow) {
          contextWindowSize = m.contextWindow;
          updateTokenUsage();
        }
      });
      itemsContainer.appendChild(el);
    });
  }

  renderItems('');

  search.addEventListener('input', () => renderItems(search.value));
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeModelDropdown(); e.stopPropagation(); }
    if (e.key === 'Enter') {
      const first = itemsContainer.querySelector('.model-dropdown-item');
      if (first) first.click();
    }
  });

  modelDropdownMenu.classList.remove('hidden');
  modelDropdown.classList.add('open');
  requestAnimationFrame(() => search.focus());
}

function closeModelDropdown() {
  modelDropdownMenu.classList.add('hidden');
  modelDropdown.classList.remove('open');
}

modelDropdownBtn.addEventListener('click', toggleModelDropdown);

// Close dropdown on outside click
document.addEventListener('click', (e) => {
  if (!modelDropdown.contains(e.target)) {
    closeModelDropdown();
  }
});

// Thinking level button — cycles through levels
thinkingBtn.addEventListener('click', async () => {
  const generation = selectionGeneration;
  const sessionId = wsClient.sessionId;
  const data = await rpcCommand({ type: 'cycle_thinking_level' }, 'Cycling thinking...');
  if (!isCurrentSelection(generation, sessionId)) return;
  if (data?.success && data.data?.level) {
    currentThinkingLevel = data.data.level;
    updateThinkingBtn();
  }
});

// ═══════════════════════════════════════
// Keyboard shortcuts
// ═══════════════════════════════════════

document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || dialogHandler.currentDialog || document.querySelector('dialog[open]')) return;
  // Escape — Abort streaming, or close sidebar on mobile
  if (e.key === 'Escape') {
    // Close palettes/panels first
    if (!settingsPanel.classList.contains('hidden')) {
      closeSettings();
      return;
    }
    if (!commandPalette.classList.contains('hidden')) {
      closeCommandPalette();
      return;
    }
    if (!modelDropdownMenu.classList.contains('hidden')) {
      closeModelDropdown();
      return;
    }
    if (rightSidebar.open) {
      e.preventDefault();
      rightSidebar.close();
      return;
    }

    if (canSend() && state.isStreaming && wsClient.send({ type: 'abort' })) {
      messageRenderer.renderError('Aborted by user');
      showTypingIndicator(false);
    } else if (!sidebarEl.classList.contains('collapsed') && window.innerWidth <= 768) {
      toggleSidebar();
    }
  }

  // / — Open commands (when not already in an input)
  if (e.key === '/' && !isInInput()) {
    e.preventDefault();
    openCommandPalette();
  }
});

function isInInput() {
  const tag = document.activeElement?.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement?.isContentEditable;
}

// ═══════════════════════════════════════
// Sidebar
// ═══════════════════════════════════════

function isMobile() {
  return window.innerWidth <= 768;
}

function updateSidebarToggleIcon() {
  sidebarToggle.textContent = '☰';
}

function toggleSidebar() {
  sidebarEl.classList.toggle('collapsed');
  sidebarOverlay.classList.toggle('visible', !sidebarEl.classList.contains('collapsed') && isMobile());
  updateSidebarToggleIcon();
}

sidebarToggle.addEventListener('click', toggleSidebar);

sidebarOverlay.addEventListener('click', () => {
  sidebarEl.classList.add('collapsed');
  sidebarOverlay.classList.remove('visible');
  updateSidebarToggleIcon();
});



const newSessionBtn = document.getElementById('new-session-btn');
const workspaceDialog = document.getElementById('workspace-dialog');
const workspaceDirectory = document.getElementById('workspace-directory');
const workspaceCreateDirectory = document.getElementById('workspace-create-directory');
const workspaceError = document.getElementById('workspace-error');
const workspaceSubmit = document.getElementById('workspace-submit');
const workspaceDirectoryList = document.getElementById('workspace-directory-list');
const workspacePreviewPath = document.getElementById('workspace-preview-path');
const workspacePreviewStatus = document.getElementById('workspace-preview-status');
let workspaceLookup = null;
let workspaceLookupTimer = null;
let creatingWorkspace = false;

function focusWorkspaceDialog() {
  const target = window.matchMedia('(hover: none) and (pointer: coarse)').matches
    ? document.getElementById('workspace-title')
    : workspaceDirectory;
  target.focus();
}

function cancelWorkspaceLookup() {
  clearTimeout(workspaceLookupTimer);
  workspaceLookupTimer = null;
  workspaceLookup?.abort();
  workspaceLookup = null;
  workspaceDirectoryList.replaceChildren();
  workspacePreviewPath.textContent = '';
  workspacePreviewStatus.textContent = '';
}

async function loadWorkspaceDirectories() {
  workspaceLookup?.abort();
  const controller = new AbortController();
  workspaceLookup = controller;
  workspacePreviewStatus.textContent = 'Loading folders...';
  try {
    const url = `/api/files?directories=1&path=${encodeURIComponent(workspaceDirectory.value)}&sessionId=${encodeURIComponent(wsClient.sessionId || '')}`;
    const res = await fetch(url, { signal: controller.signal });
    const data = await res.json();
    if (workspaceLookup !== controller || !workspaceDialog.open) return;
    if (!res.ok) throw new Error(data.error || 'Could not read this path');
    workspacePreviewPath.textContent = data.path;
    workspaceDirectoryList.replaceChildren();
    for (const item of [{ name: '..', path: data.parentPath }, ...data.items]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'workspace-directory-option';
      button.textContent = item.name === '..' ? '..' : `${item.name}/`;
      button.title = item.path;
      button.dataset.path = item.path;
      button.addEventListener('click', () => {
        if (creatingWorkspace) return;
        workspaceDirectory.value = item.path;
        workspaceError.textContent = '';
        focusWorkspaceDialog();
        cancelWorkspaceLookup();
        loadWorkspaceDirectories();
      });
      workspaceDirectoryList.appendChild(button);
    }
    workspacePreviewStatus.textContent = data.items.length ? '' : 'No subfolders found.';
  } catch (error) {
    if (controller.signal.aborted || workspaceLookup !== controller || !workspaceDialog.open) return;
    workspaceDirectoryList.replaceChildren();
    workspacePreviewStatus.textContent = 'Cannot preview this path. You can still create a new folder below.';
  }
}

workspaceDirectory.addEventListener('input', () => {
  cancelWorkspaceLookup();
  workspacePreviewStatus.textContent = 'Loading folders...';
  workspaceLookupTimer = setTimeout(loadWorkspaceDirectories, 150);
});

workspaceDirectory.addEventListener('keydown', (event) => {
  if (event.key === 'ArrowDown' && workspaceDirectoryList.firstElementChild) {
    event.preventDefault();
    workspaceDirectoryList.firstElementChild.focus();
  }
});

workspaceDirectoryList.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  const buttons = [...workspaceDirectoryList.children];
  const index = buttons.indexOf(document.activeElement);
  if (index < 0) return;
  event.preventDefault();
  const next = event.key === 'ArrowDown' ? buttons[index + 1] : buttons[index - 1];
  (next || (event.key === 'ArrowUp' ? workspaceDirectory : buttons[index])).focus();
});

function openWorkspaceDialog(directory = currentWorkspace) {
  cancelWorkspaceLookup();
  workspaceDirectory.value = directory;
  workspaceCreateDirectory.checked = false;
  workspaceError.textContent = '';
  const suggestions = document.getElementById('workspace-suggestions');
  suggestions.replaceChildren();
  const paths = new Set([currentWorkspace, ...sidebar.projects.map(project => project.path)]);
  for (const value of paths) {
    if (!value) continue;
    const option = document.createElement('option');
    option.value = value;
    suggestions.appendChild(option);
  }
  workspaceDialog.showModal();
  focusWorkspaceDialog();
  loadWorkspaceDirectories();
}

newSessionBtn.addEventListener('click', () => openWorkspaceDialog());
document.getElementById('workspace-cancel').addEventListener('click', () => workspaceDialog.close());
workspaceDialog.addEventListener('cancel', (event) => {
  if (creatingWorkspace) event.preventDefault();
});
workspaceDialog.addEventListener('close', () => {
  cancelWorkspaceLookup();
  newSessionBtn.focus();
});

document.getElementById('workspace-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (creatingWorkspace) return;
  creatingWorkspace = true;
  cancelWorkspaceLookup();
  workspaceError.textContent = '';
  workspaceSubmit.disabled = true;
  workspaceSubmit.textContent = 'Creating chat...';
  document.getElementById('workspace-cancel').disabled = true;
  workspaceDirectory.disabled = true;
  workspaceCreateDirectory.disabled = true;
  try {
    await newSession(workspaceDirectory.value, workspaceCreateDirectory.checked);
  } catch (error) {
    workspaceError.textContent = error.message;
  } finally {
    creatingWorkspace = false;
    workspaceSubmit.disabled = false;
    workspaceSubmit.textContent = 'Create chat';
    document.getElementById('workspace-cancel').disabled = false;
    workspaceDirectory.disabled = false;
    workspaceCreateDirectory.disabled = false;
    if (workspaceDialog.open) {
      focusWorkspaceDialog();
      if (workspaceError.textContent) loadWorkspaceDirectories();
    }
  }
});

refreshSessionsBtn.addEventListener('click', () => {
  if (isMobile()) {
    location.reload();
    return;
  }
  refreshSessionsBtn.classList.add('spinning');
  sidebar.loadSessions().then(() => {
    setTimeout(() => refreshSessionsBtn.classList.remove('spinning'), 600);
  });
});

// Swipe from left edge to open sidebar on mobile
(function initSwipeGesture() {
  let touchStartX = 0;
  let touchStartY = 0;
  let tracking = false;

  document.addEventListener('touchstart', (e) => {
    const touch = e.touches[0];
    // Only track swipes starting within 20px of left edge
    if (touch.clientX < 20 && isMobile() && sidebarEl.classList.contains('collapsed')) {
      touchStartX = touch.clientX;
      touchStartY = touch.clientY;
      tracking = true;
    }
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (!tracking) return;
    const touch = e.touches[0];
    const dx = touch.clientX - touchStartX;
    const dy = Math.abs(touch.clientY - touchStartY);
    // If vertical movement dominates, cancel
    if (dy > dx) {
      tracking = false;
    }
  }, { passive: true });

  document.addEventListener('touchend', (e) => {
    if (!tracking) return;
    tracking = false;
    const touch = e.changedTouches[0];
    const dx = touch.clientX - touchStartX;
    if (dx > 60) {
      sidebarEl.classList.remove('collapsed');
      sidebarOverlay.classList.add('visible');
    }
  }, { passive: true });
})();

// Session search
sessionSortSelect.addEventListener('change', () => {
  sidebar.setSortMode(sessionSortSelect.value);
});

sessionSearchInput.addEventListener('input', () => {
  sidebar.setSearchQuery(sessionSearchInput.value);
});

async function newSession(directory, createDirectory = false) {
  const generation = selectionGeneration;
  const res = await fetch('/api/sessions/new', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ directory, createDirectory }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not create chat');
  if (generation !== selectionGeneration) return;
  await switchSession(data.sessionFile);
  workspaceDialog.close();
  hideLauncher();
  await sidebar.loadSessions();
}

async function handleSessionSelect(session, project) {
  if (!session?.filePath) return;
  hideLauncher();
  if (isMobile()) {
    sidebarEl.classList.add('collapsed');
    sidebarOverlay.classList.remove('visible');
  }
  try {
    await switchSession(session.filePath);
  } catch (error) {
    if (error.name !== 'AbortError') console.warn('[Session] Preparation failed:', error);
  }
}

function switchSession(sessionFile, { previewOnly = false, shareSelection = true } = {}) {
  toolDetails.cancelAll();
  const sameSession = state.sessionFile === sessionFile && historyState?.loaded === true;
  const scrollAnchor = sameSession && !followOutput
    ? historyState?.scrollAnchor || captureHistoryScrollAnchor()
    : null;
  saveDraft();
  snapshotPreparation?.controller.abort();
  snapshotPreparation = null;
  invalidateRender(sameSession);
  historyState?.controller.abort();
  const selection = { generation: ++selectionGeneration, sessionFile, shareSelection, phase: previewOnly ? 'waiting' : 'preparing', error: '' };
  rightSidebar.close(false);
  agentsPanel.selectSession(sessionFile);
  sessionPreview = selection;
  const session = state.getSession(sessionFile);
  state.sessionFile = sessionFile;
  state.reset();
  dialogHandler.clearCurrentDialog();
  pendingDialogRequests = [];
  closeModelDropdown();
  closeCommandPalette();
  closeSettings();
  contextViz.classList.add('hidden');
  if (isRecording) {
    isRecording = false;
    recognition?.abort();
    micBtn.classList.remove('recording');
  }
  agentCommands = [];
  currentStreamingElement = null;
  currentStreamingText = '';
  currentStreamingThinking = '';
  currentModelId = '';
  availableModels = [];
  currentWorkspace = '';
  contextWindowSize = 0;
  lastInputTokens = 0;
  lastUsage = null;
  sessionTotalCost = 0;
  showTypingIndicator(false);
  hideCompactButton();
  todoPanelRenderer.render(null, session.todoExpanded);
  messageInput.value = session.draft;
  pendingImages = session.images;
  pendingFilePaths = session.filePaths;
  messageInput.dispatchEvent(new Event('input'));
  renderAttachmentPreviews();
  renderQueuedMessages();
  sidebar.setActive(sessionFile);
  sessionStorage.setItem(selectedSessionKey, sessionFile);
  if (shareSelection) localStorage.setItem(selectedSessionKey, sessionFile);
  fileBrowser.loadId++;
  fileBrowser.currentPath = null;
  fileList.replaceChildren();
  fileSidebarPath.textContent = '';
  historyState = {
    view: sameSession ? historyState?.view : undefined,
    conversation: sameSession ? historyState?.conversation : undefined,
    toolBefore: sameSession ? historyState?.toolBefore : null,
    before: sameSession ? historyState?.before ?? null : null,
    source: sameSession ? historyState?.source : null,
    entries: sameSession ? historyState?.entries || [] : [],
    offsets: sameSession ? historyState?.offsets || [] : [],
    resumeLoading: sameSession && !!(historyState?.loading || historyState?.resumeLoading),
    scrollAnchor,
    sessionFile, controller: new AbortController(), loading: false, loaded: sameSession,
  };
  if (!sameSession) {
    clearHistoryRenderers();
    todoHistoryRenderer.reset();
  }
  const cached = !sameSession && previewCache.get(sessionFile);
  if (cached) {
    previewCache.delete(sessionFile);
    previewCache.set(sessionFile, cached);
    showPreviewPage(cached.page);
  }
  if (!cached && !sameSession) void loadPreview(selection);
  updateModelLabel();
  updateThinkingBtn();
  updateCostDisplay();
  updateTokenUsage();
  if (previewOnly) {
    updateUI();
    return Promise.resolve();
  }
  return selectPreview(selection);
}

function selectPreview(selection) {
  selection.phase = 'preparing';
  const pending = wsClient.selectSession(selection.sessionFile, { view: 'conversation-v1' });
  updateUI();
  pending.catch(error => {
    if (sessionPreview !== selection || error.name === 'AbortError') return;
    selection.phase = 'failed';
    selection.error = error.message;
    updatePreviewStatus();
    updateUI();
  });
  return pending;
}

// Sidebar actions use the same acknowledged selection as the chat controls.
// Keep the existing menu and inline editor while supplying its routing identity.
sidebar.startRename = async (itemEl) => {
  try {
    const selected = await switchSession(itemEl.dataset.filePath);
    const titleEl = itemEl.querySelector('.session-title');
    if (!titleEl) return;
    const currentName = titleEl.textContent;
    const input = document.createElement('input');
    input.className = 'session-rename-input';
    input.value = currentName;
    titleEl.replaceWith(input);
    input.focus();
    input.select();
    let committing = false;
    const commit = async () => {
      if (committing) return;
      committing = true;
      const name = input.value.trim();
      if (name && name !== currentName) {
        const result = await rpcCommand({
          type: 'set_session_name', name, sessionId: selected.sessionId,
        });
        if (result?.success) {
          sidebar.updateSessionName(selected.sessionFile, name);
        }
      }
      const session = sidebar.projects.flatMap(project => project.sessions)
        .find(session => session.filePath === selected.sessionFile);
      const match = sidebar._searchResults?.find(result => result.filePath === selected.sessionFile);
      const title = session?.name || match?.sessionName || session?.firstMessage || match?.firstMessage || currentName;
      const replacement = document.createElement('div');
      replacement.className = 'session-title';
      replacement.title = replacement.textContent = title;
      input.replaceWith(replacement);
      sidebar.applySearch();
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); input.blur(); }
      if (event.key === 'Escape') { input.value = currentName; input.blur(); }
    });
  } catch (error) {
    if (error.name !== 'AbortError') messageRenderer.renderError(error.message);
  }
};

sidebar.exportSession = async (session) => {
  try {
    const selected = await switchSession(session.filePath);
    const result = await rpcCommand({ type: 'export_html', sessionId: selected.sessionId });
    if (!result?.success) throw new Error(result?.error || 'Export failed');
    if (result.data?.path) window.open(`/api/sessions/${encodeURIComponent(result.data.path)}`);
  } catch (error) {
    if (error.name !== 'AbortError') messageRenderer.renderError(error.message);
  }
};

// ═══════════════════════════════════════
// Mirror mode sync
// ═══════════════════════════════════════

function handleMirrorSync(data) {
  if (sessionPreview && data.sessionFile !== sessionPreview.sessionFile) return;
  snapshotPreparation?.controller.abort();
  snapshotPreparation = null;
  const previous = historyState;
  const source = data.history?.source;
  const page = { view: data.view, conversation: data.conversation, entries: data.entries || [], history: data.history };
  const hasPrefix = previous?.offsets.some(offset => typeof offset === 'number');
  if (!source || source.fileId !== previous?.source?.fileId ||
      source.endByte < previous.source.endByte || !hasPrefix ||
      firstHistoryByte(page) <= previous.source.endByte) {
    applyMirrorSync(data);
    return;
  }
  const pending = { controller: new AbortController(), events: [] };
  snapshotPreparation = pending;
  previous.controller.abort();
  if (sessionPreview) sessionPreview.phase = 'preparing';
  updateUI();
  void (async () => {
    try {
      let contiguous = page;
      while (firstHistoryByte(contiguous) > previous.source.endByte) {
        const before = contiguous.history?.before;
        if (before == null) throw new Error('Could not reconnect the loaded history range.');
        const older = await fetchHistoryPage(data.sessionFile, before, pending.controller.signal);
        if (snapshotPreparation !== pending) return;
        if (older.history?.source?.fileId !== source.fileId || older.history?.before === before) {
          throw new Error('Session history changed. Retry preparing the session.');
        }
        contiguous = joinHistoryPage({
          ...contiguous.history, entries: contiguous.entries, view: contiguous.view, conversation: contiguous.conversation,
        }, older, true);
      }
      if (snapshotPreparation !== pending) return;
      snapshotPreparation = null;
      applyMirrorSync({ ...data, entries: contiguous.entries, history: contiguous.history,
        view: contiguous.view, conversation: contiguous.conversation });
      for (const event of pending.events) applySessionEvent(event);
    } catch (error) {
      if (snapshotPreparation !== pending || error.name === 'AbortError') return;
      snapshotPreparation = null;
      previous.loading = false;
      previous.controller = new AbortController();
      if (sessionPreview) {
        sessionPreview.phase = 'failed';
        sessionPreview.error = error.message;
      }
      updateHistoryButton();
      updateUI();
    }
  })();
}

function applyMirrorSync(data) {
  if (sessionPreview && data.sessionFile !== sessionPreview.sessionFile) return;
  const preserveScroll = state.sessionFile === data.sessionFile && !followOutput;
  const scrollTop = messagesContainer.scrollTop;
  const scrollAnchor = preserveScroll
    ? historyState?.scrollAnchor || captureHistoryScrollAnchor()
    : null;
  const resumeHistoryLoad = historyState?.loading || historyState?.resumeLoading;
  const page = joinHistoryPage(historyState, {
    view: data.view, conversation: data.conversation, entries: data.entries || [], history: data.history,
  });
  if (sessionPreview) sessionPreview.phase = 'ready';
  historyState?.controller.abort();
  cachePreview(data.sessionFile, {
    view: data.view, conversation: data.conversation, entries: data.entries || [], history: data.history,
  });
  invalidateRender(preserveScroll);
  console.log('[Mirror] Received state snapshot:', data.entries?.length, 'entries');
  sessionStatusRevision++;
  if (isRecording) {
    isRecording = false;
    recognition?.abort();
    micBtn.classList.remove('recording');
    micBtn.title = 'Voice input';
  }
  saveDraft();
  dialogHandler.clearCurrentDialog();
  pendingDialogRequests = [];
  closeModelDropdown();
  closeCommandPalette();
  closeSettings();
  contextViz.classList.add('hidden');
  agentCommands = [];
  state.reset();
  const session = state.selectSession(data.sessionFile, data.sessionId);
  agentsPanel.replace(data, data.sessionFile);
  state.replaceQuestions(data);
  state.todoState = data.todoState;
  todoPanelRenderer.render(state.todoState, session.todoExpanded);
  session.isStreaming = !!data.isStreaming;
  session.isCompacting = !!data.isCompacting;
  session.compactionStats = data.compactionStats ?? null;
  session.activeWakeSources = !!data.activeWakeSources;
  session.hasPendingMessages = !!data.hasPendingMessages;
  session.waitingForInput = !!data.waitingForInput;
  session.continuationHeld = !!data.continuationHeld;
  session.continuationState = data.continuationState || null;
  session.streamStats = data.streamStats || { count: 0, lastReceivedAt: null };
  sessionStorage.setItem(selectedSessionKey, data.sessionFile);
  if (sessionPreview?.shareSelection !== false) localStorage.setItem(selectedSessionKey, data.sessionFile);
  messageInput.value = session.draft;
  pendingImages = session.images;
  pendingFilePaths = session.filePaths;
  messageInput.dispatchEvent(new Event('input'));
  renderAttachmentPreviews();
  renderQueuedMessages();
  currentWorkspace = data.cwd || '';
  sidebar.setActive(data.sessionFile);
  currentStreamingElement = null;
  currentStreamingThinking = '';
  currentStreamingText = '';
  currentModelId = '';
  currentThinkingLevel = data.thinkingLevel || 'off';
  contextWindowSize = data.contextUsage?.contextWindow || 0;
  availableModels = [];

  // Update model display
  if (data.model) {
    currentModelId = data.model.id || '';
    updateModelLabel();
    if (data.model.contextWindow) {
      contextWindowSize = data.model.contextWindow;
    }
  }

  // Update thinking level
  updateModelLabel();
  updateThinkingBtn();

  // Keep only verified persisted rows. Pending prompt reconciliation can remove
  // an optimistic user node, so it always uses a fresh instruction renderer.
  const retained = historyState?.sessionFile === data.sessionFile && !session.pendingPrompts.size
    ? conversationSets.retainedSets(historyState, page) : undefined;
  historyState?.controller.abort();
  historyState = {
    view: page.view,
    conversation: page.conversation,
    toolBefore: data.toolHistory?.before ?? null,
    before: page.history?.before ?? null,
    source: page.history?.source,
    entries: page.entries || [],
    offsets: page.history?.offsets || [],
    scrollAnchor,
    sessionFile: data.sessionFile,
    controller: new AbortController(),
    loading: false,
    loaded: true,
  };
  clearHistoryRenderers(retained);
  configureHistoryView(page);
  todoHistoryRenderer.reset();
  sessionTotalCost = 0;
  lastInputTokens = 0;
  lastUsage = null;
  hideCompactButton();

  if (historyState.entries.length > 0) {
    renderSessionHistory(historyState.entries, false, historyState.offsets, page.conversation, data.sessionFile,
      { retained });
  } else if (historyState.before == null && !data.streamingMessage && !data.toolExecutions?.length) {
    messageRenderer.renderWelcome();
  }
  renderPendingPrompts();
  if (session.isCompacting) handleCompactionStart();
  updateHistoryButton();
  const initialPartial = data.conversation?.sets.find(set => set.partialBefore);
  const incompleteInitial = page.view === 'conversation-v1' && initialPartial
    && page.conversation?.sets.some(set => set.key === initialPartial.key && set.partialBefore);
  // An individual oversized record travels over HTTP, never a registration frame.
  if ((!historyState.entries.length || resumeHistoryLoad || incompleteInitial)
      && historyState.before != null) void loadEarlierHistory();

  if (data.streamingMessage) {
    const message = data.streamingMessage;
    currentStreamingText = getMessageText(message);
    currentStreamingThinking = Array.isArray(message.content)
      ? message.content.filter(block => block.type === 'thinking').map(block => block.thinking).join('')
      : '';
    currentStreamingElement = messageRenderer.renderAssistantMessage({ content: '' }, true);
    pendingMessagePaints.set(currentStreamingElement, {
      text: currentStreamingText,
      thinking: currentStreamingThinking,
    });
    scheduleRender();
    state.setStreamingMessage(message);
  }
  for (const tool of data.toolExecutions || []) {
    if (data.view === 'conversation-v1') {
      toolCardRenderer.updateToolCard(tool);
      continue;
    }
    const execution = {
      ...tool,
      output: typeof tool.output === 'string' ? tool.output : formatToolOutput(tool.output),
    };
    state.addToolExecution(tool.toolCallId, execution);
    // Committed assistant entries may already contain this tool call.
    toolCardRenderer.updateToolCard(state.getToolExecution(tool.toolCallId));
    if (tool.status === 'complete' || tool.status === 'error') {
      toolCardRenderer.finalizeToolCard(tool.toolCallId, {
        content: [{ type: 'text', text: execution.output }],
      }, tool.isError);
    }
  }
  toolCardRenderer.restoreDisclosure?.(session.toolDisclosure || new Map());
  // A snapshot has no chronological insertion point while older history is missing.
  todoHistoryRenderer.render(data.todoState, historyState.before == null ? messagesContainer : null);
  for (const request of data.pendingDialogs || []) {
    handleExtensionUIRequest({ ...request, sessionId: data.sessionId });
  }
  if (data.contextUsage?.tokens != null) lastInputTokens = data.contextUsage.tokens;
  state.setStreaming(session.isStreaming);
  showTypingIndicator(session.isStreaming);
  updateSessionStatus({ ...data, status: session.isStreaming ? 'working' : 'idle' }, false);
  fileBrowser.currentPath = null;
  if (!fileSidebar.classList.contains('collapsed')) fileBrowser.load();
  rightSidebar.restore();
  fetchContextWindow();
  updateCostDisplay();
  updateTokenUsage();
  updateUI();
  if (preserveScroll) {
    flushRender();
    messagesContainer.scrollTo({ top: scrollTop, behavior: 'instant' });
    lastScrollTop = messagesContainer.scrollTop;
    restoreHistoryScrollAnchor();
  }
}

function updateSessionStatus(data, flush = true) {
  if (!data.sessionId || !data.sessionFile) return;
  if (typeof data.sessionName === 'string') sidebar.updateSessionName(data.sessionFile, data.sessionName);
  if ((!sessionPreview || sessionPreview.phase === 'ready') &&
      data.sessionFile === state.sessionFile && data.sessionId === wsClient.sessionId &&
      data.status !== 'closed' && data.status !== 'disconnected' &&
      (!wsClient.sessionReady || (data.epoch && data.epoch !== wsClient.epoch)) &&
      !wsClient.pendingSelection) {
    switchSession(data.sessionFile).catch(error => {
      if (error.name !== 'AbortError') messageRenderer.renderError(error.message);
    });
  }
  sidebar.setLive(data.sessionFile, data.status !== 'closed' && data.status !== 'disconnected');
  const session = state.updateSessionRoute(data.sessionFile, data.sessionId);
  const continuingStream = state.isStreaming && session.isStreaming && data.isStreaming &&
    !session.isCompacting && !data.isCompacting && session.status === data.status;
  session.status = data.status;
  session.isStreaming = !!data.isStreaming;
  session.isCompacting = !!data.isCompacting;
  session.compactionStats = data.compactionStats ?? null;
  session.activeWakeSources = !!data.activeWakeSources;
  session.hasPendingMessages = !!data.hasPendingMessages;
  session.waitingForInput = !!data.waitingForInput;
  session.continuationHeld = !!data.continuationHeld;
  session.continuationState = data.continuationState || null;
  if (data.streamStats) session.streamStats = data.streamStats;
  if (data.isStreaming) session.awaitingPrompt = false;
  if ((data.status === 'closed' || data.status === 'disconnected') &&
      data.sessionId === wsClient.sessionId) {
    agentsPanel.setConnected(false);
    state.setStreaming(false);
    showTypingIndicator(false);
    updateUI();
  }
  if (session === state.getSession() && data.sessionId === wsClient.sessionId &&
      wsClient.sessionReady && (!sessionPreview || sessionPreview.phase === 'ready')) {
    if (state.isStreaming !== session.isStreaming) {
      state.setStreaming(session.isStreaming);
      showTypingIndicator(session.isStreaming);
    }
    if (continuingStream) scheduleStreamStatus();
    else if (session.isCompacting) handleCompactionStart();
    else {
      // A status update cannot tell us whether compaction succeeded or failed.
      document.getElementById('compaction-indicator')?.remove();
      updateUI();
    }
  }
  if (flush &&
      (session !== state.getSession() || !state.isStreaming)) flushQueue(session);
}

// Poll for running instances to mark all live sessions
async function pollInstances() {
  const socket = wsClient.ws;
  const revision = sessionStatusRevision;
  try {
    const res = await fetch('/api/instances');
    if (res.ok) {
      const data = await res.json();
      if (socket !== wsClient.ws || revision !== sessionStatusRevision) return;
      sessionStatusRevision++;
      const liveSessions = data.sessions || [];
      const current = new Set(liveSessions.map(item => item.sessionFile));
      for (const file of sidebar.liveFiles) {
        if (!current.has(file)) sidebar.setLive(file, false);
      }
      for (const session of liveSessions) updateSessionStatus(session);
    }
  } catch {}
}

// Poll every 5 seconds
setInterval(pollInstances, 5000);
pollInstances();

// ═══════════════════════════════════════
// Session history rendering
// ═══════════════════════════════════════

function renderSessionHistory(entries, prepend = false, offsets = [], conversation, sessionFile,
  { measureProgress = prepend, retained } = {}) {
  console.log(`[History] Rendering ${entries.length} entries`);
  let userCount = 0, assistantCount = 0, toolCardCount = 0, toolResultCount = 0;
  const lastTokens = lastInputTokens;
  const usage = lastUsage;
  let target = prepend ? document.createElement('div') : messagesContainer;
  const chunks = conversation ? conversationSets.begin(conversation, retained) : null;
  const todoHistory = prepend ? new TodoHistoryRenderer() : todoHistoryRenderer;
  const compactionIds = new Set([...messagesContainer.querySelectorAll('[data-compaction-id]')]
    .map(row => row.dataset.compactionId));
  const displayCount = () => [...messagesContainer.querySelectorAll(
    '.message:not([hidden]), .tool-card, .task-history, .thinking-block, .compaction-history'
  )].filter(element => getComputedStyle(element).display !== 'none').length;
  const displayed = measureProgress ? displayCount() : undefined;
  messageRenderer.container = target;
  toolCardRenderer.container = target;

  try {
    for (const [index, entry] of entries.entries()) {
      if (chunks) {
        target = chunks.get(conversation.entrySetKeys[index]);
        if (target) {
          messageRenderer.container = target;
          toolCardRenderer.container = target;
        }
      }
      const historyKey = typeof offsets[index] === 'number' && historyState?.source
        ? `${historyState.source.fileId}:${offsets[index]}` : '';
      if (entry.type === 'custom' && entry.customType === 'senpi.todo-state') {
        todoHistory.render(entry.data, target);
        continue;
      }
      if (entry.type === 'compaction') {
        if (compactionIds.has(entry.id)) continue;
        const row = createCompactionHistory(entry.summary, entry.id);
        if (!row) continue;
        if (row.dataset.compactionId) compactionIds.add(row.dataset.compactionId);
        if (historyKey) row.dataset.historyKey = historyKey;
        target.appendChild(row);
        continue;
      }
      if (entry.type !== 'message') continue;

      const msg = entry.message;
      if (!msg) continue;
      if (msg.role !== 'user' && typeof msg.timestamp === 'number') {
        const session = state.getSession();
        session.lastMessageTimestamp = Math.max(session.lastMessageTimestamp, msg.timestamp);
      }

      if (msg.role === 'user') {
        const clientMessageId = reconcilePrompt(msg, entry, !prepend);
        const content =
          typeof msg.content === 'string'
            ? msg.content
            : (msg.content || [])
                .filter((b) => b.type === 'text')
                .map((b) => b.text)
                .join('\n');
        // Extract images from content blocks
        const attachments = Array.isArray(msg.content)
          ? msg.content
              .filter((b) => ['image', 'file', 'resource_link'].includes(b.type))
          : [];
        if (content || attachments.length > 0) {
          userCount++;
          if (chunks) {
            const set = conversationSets.sets.get(conversation.entrySetKeys[index]);
            const element = set.instruction.querySelector('.message.user');
            if (clientMessageId) element.dataset.clientMessageId = clientMessageId;
          } else {
            messageRenderer.renderUserMessage({
              content: content || '', attachments, entryId: entry.id, clientMessageId, pasteLengths: msg.pasteLengths,
            }, true);
            if (historyKey) target.lastElementChild.dataset.historyKey = historyKey;
          }
        }
      } else if (msg.role === 'assistant') {
        const toolCalls = (msg.content || []).filter((b) => b.type === 'toolCall');

        // Build content blocks for rendering
        const contentBlocks = [];
        for (const block of msg.content || []) {
          if (['text', 'thinking', 'image', 'file', 'resource_link'].includes(block.type)) {
            contentBlocks.push(block);
          }
        }

        if (contentBlocks.length > 0) {
          assistantCount++;
          if (target) {
            const element = messageRenderer.renderAssistantMessage({
              content: contentBlocks, usage: msg.usage, entryId: entry.id,
              history: { sessionFile, offset: offsets[index] },
            }, false, true);
            if (historyKey) element.dataset.historyKey = historyKey;
          }

          // Track cost and tokens from history
          if (msg.usage?.cost?.total) {
            sessionTotalCost += msg.usage.cost.total;
          }
          if (msg.usage?.input) {
            lastInputTokens = msg.usage.input + (msg.usage.cacheRead || 0);
            lastUsage = msg.usage;
          }
        }

        // Show tool calls as compact history cards
        for (const tc of toolCalls) {
          toolCardCount++;
          const card = toolCardRenderer.createHistoryCard({
            ...tc.tool,
            toolCallId: tc.id,
            toolName: tc.name,
            ...(tc.tool ? {} : { args: tc.arguments || {} }),
          });
          if (historyKey) card.dataset.historyKey = `${historyKey}:${tc.id}`;
        }
      } else if (msg.role === 'toolResult') {
        toolResultCount++;
        toolCardRenderer.addHistoryResult(
          msg.toolCallId,
          msg.tool ? { tool: msg.tool } : { content: msg.content || [] },
          msg.isError
        );
      }
    }
  } finally {
    messageRenderer.container = messagesContainer;
    toolCardRenderer.container = messagesContainer;
  }
  if (chunks) {
    conversationSets.commit(chunks, prepend);
    routeConversation();
    if (prepend) {
      lastInputTokens = lastTokens;
      lastUsage = usage;
    }
  } else if (prepend) {
    const older = target.lastElementChild;
    const newer = messagesContainer.querySelector(':scope > :not(.history-load):not(.history-load-error)');
    messagesContainer.prepend(...target.childNodes);
    mergeActivityGroups(older, newer);
    lastInputTokens = lastTokens;
    lastUsage = usage;
  }

  console.log(`[History] Done: ${userCount} users, ${assistantCount} assistants, ${toolCardCount} tools, ${toolResultCount} results`);
  console.log(`[History] DOM tool-card count:`, document.querySelectorAll('.tool-card').length);
  console.log(`[History] DOM thinking-block count:`, document.querySelectorAll('.thinking-block').length);

  updateCostDisplay();
  updateTokenUsage();
  // The shared owner follows replacements only while output following is active.
  if (!prepend) requestRenderScroll();
  if (displayed !== undefined) return displayCount() - displayed;
}

// ═══════════════════════════════════════
// UI helpers
// ═══════════════════════════════════════

function showTypingIndicator(show) {
  typingIndicator.classList.toggle('hidden', !show);
}

function updateCostDisplay() {
  if (sessionTotalCost > 0) {
    sessionCostEl.textContent = `$${sessionTotalCost.toFixed(4)} (sub)`;
    sessionCostEl.classList.add('visible');
  } else {
    sessionCostEl.classList.remove('visible');
  }
}

function updateTokenUsage() {
  if (lastInputTokens > 0 && contextWindowSize > 0) {
    const pct = Math.round((lastInputTokens / contextWindowSize) * 100);
    tokenUsageEl.textContent = pct === 0 ? '<1%' : `${pct}%`;
    tokenUsageEl.classList.add('visible');
    tokenUsageEl.classList.remove('warning', 'critical');
    if (pct >= 80) {
      tokenUsageEl.classList.add('critical');
    } else if (pct >= 60) {
      tokenUsageEl.classList.add('warning');
    }
    tokenUsageEl.title = `Context: ${(lastInputTokens / 1000).toFixed(1)}k / ${(contextWindowSize / 1000).toFixed(0)}k tokens`;
    if (pct >= 80) {
      showCompactButton();
    } else {
      hideCompactButton();
    }
  } else if (lastInputTokens > 0) {
    // No context window info yet, just show raw tokens
    tokenUsageEl.textContent = `${(lastInputTokens / 1000).toFixed(1)}k`;
    tokenUsageEl.classList.add('visible');
    tokenUsageEl.classList.remove('warning', 'critical');
  } else {
    tokenUsageEl.textContent = '';
    tokenUsageEl.classList.remove('visible', 'warning', 'critical');
    hideCompactButton();
  }
}

function showCompactButton() {
  if (document.getElementById('compact-btn')) return;
  const btn = document.createElement('button');
  btn.id = 'compact-btn';
  btn.className = 'compact-btn';
  btn.textContent = 'Compact';
  btn.title = 'Context is over 80% — compact to save tokens';
  btn.addEventListener('click', () => {
    rpcCommand({ type: 'compact' }, 'Compacting...');
    hideCompactButton();
  });
  // Insert next to token usage in header
  tokenUsageEl.parentElement.insertBefore(btn, tokenUsageEl.nextSibling);
}

function hideCompactButton() {
  const btn = document.getElementById('compact-btn');
  if (btn) btn.remove();
}

async function fetchContextWindow() {
  // Delegate to fetchModelInfo which also updates the model button
  await fetchModelInfo();
}

let tailscaleUrl = '';

function updateConnectionStatus(status) {
  statusIndicator.className = `status-indicator ${status}`;

  if (status === 'connected') {
    statusText.textContent = tailscaleUrl ? 'Connected • TS' : 'Connected';
    statusText.title = tailscaleUrl || '';
    // Fetch tailscale info on first connect
    if (!tailscaleUrl) {
      fetch('/api/health').then(r => r.json()).then(data => {
        if (data.tailscaleUrl) {
          tailscaleUrl = data.tailscaleUrl;
          statusText.title = tailscaleUrl;
          updateUI();
        }
      }).catch(() => {});
    }
  } else if (status === 'disconnected') {
    statusText.textContent = 'Disconnected';
  }
}

function updateComposerActions() {
  const ready = canSend();
  const hasContent = messageInput.value.trim().length > 0 || pendingImages.length > 0 ||
    state.getSession()?.pastes.length > 0;
  const showAbort = (state.isStreaming || state.getSession()?.isCompacting) && !hasContent;
  sendBtn.disabled = !ready || !hasContent;
  abortBtn.disabled = !ready;
  sendBtn.classList.toggle('hidden', showAbort);
  abortBtn.classList.toggle('hidden', !showAbort);
}

function scheduleStreamStatus() {
  pendingStreamStatus = true;
  scheduleRender();
}

function updateStreamStatus() {
  pendingStreamStatus = false;
  const session = state.getSession();
  const continuationState = session?.continuationState || (session?.continuationHeld ? 'paused' : null);
  const attention = !state.isStreaming && !session?.isCompacting && (session?.waitingForInput || continuationState);
  // During compaction the previous answer's receipts are not progress.
  const active = canSend() && (session?.isCompacting
    ? !!session.compactionStats : state.isStreaming || session?.activeWakeSources || attention);
  if (streamStatus.hidden !== !active) streamStatus.hidden = !active;
  streamWaiting.classList.toggle('continuation-guidance', !!attention);
  if (!active) {
    clearInterval(streamStatusTimer);
    streamStatusTimer = null;
    return;
  }

  if (streamUpdateCount.hidden !== !!attention) streamUpdateCount.hidden = !!attention;
  if (attention) {
    if (!streamLastReceived.hidden) streamLastReceived.hidden = true;
    if (streamWaiting.hidden) streamWaiting.hidden = false;
    const guidance = session.waitingForInput
      ? 'Session needs your input. Check the latest message.'
      : continuationState === 'paused' && session.continuationHeld
        ? 'Session paused. Send a message to continue.'
        : {
          blocked: 'Goal is blocked. Review the latest message before continuing.',
          interrupted: 'Session was interrupted. Check the latest message.',
          stalled: 'Session has stalled. Check the latest message.',
          paused: 'Session is paused. Check the latest message.',
        }[continuationState];
    if (streamWaiting.textContent !== guidance) streamWaiting.textContent = guidance;
    clearInterval(streamStatusTimer);
    streamStatusTimer = null;
    return;
  }
  const { count, lastReceivedAt } = session.isCompacting ? session.compactionStats : session.streamStats;
  const kind = session.isCompacting ? 'compaction' : 'stream';
  if (streamUpdateCount.dataset.count !== String(count) || streamUpdateCount.dataset.kind !== kind) {
    streamUpdateCount.textContent = `${count.toLocaleString('en-US')} ${kind} update${count === 1 ? '' : 's'}`;
    streamUpdateCount.dataset.count = String(count);
    streamUpdateCount.dataset.kind = kind;
  }
  const waiting = lastReceivedAt === null;
  if (waiting && streamWaiting.textContent !== 'Waiting for first stream update') {
    streamWaiting.textContent = 'Waiting for first stream update';
  }
  if (streamWaiting.hidden !== !waiting) streamWaiting.hidden = !waiting;
  if (streamLastReceived.hidden !== waiting) streamLastReceived.hidden = waiting;
  if (lastReceivedAt !== null) {
    const received = new Date(lastReceivedAt);
    const iso = received.toISOString();
    if (streamReceivedTime.dateTime !== iso) {
      streamReceivedTime.dateTime = iso;
      const time = streamClock.format(received);
      if (streamReceivedTime.textContent !== time) streamReceivedTime.textContent = time;
      const title = streamTimestamp.format(received);
      if (streamReceivedTime.title !== title) streamReceivedTime.title = title;
    }
    const seconds = Math.max(0, Math.floor((Date.now() - received.getTime()) / 1000));
    const age = `(${seconds.toLocaleString('en-US')}s ago)`;
    if (streamReceivedAge.textContent !== age) streamReceivedAge.textContent = age;
  }
  if (streamStatusTimer === null) streamStatusTimer = setInterval(updateStreamStatus, 1000);
}

function updateUI() {
  const isStreaming = state.isStreaming;
  const ready = canSend();
  const session = state.getSession();
  const continuationState = session?.continuationState || (session?.continuationHeld ? 'paused' : null);
  const attention = !isStreaming && !session?.isCompacting && (session?.waitingForInput || continuationState);
  const editingPreview = sessionPreview && sessionPreview.phase !== 'ready';
  updatePreviewStatus();
  updateStreamStatus();
  renderQuestions();
  statusText.classList.toggle('waiting-for-input', !!ready && !!attention);

  if (!ready) {
    statusIndicator.classList.remove('streaming', 'connected');
    statusText.textContent = editingPreview ? 'History preview' : wsClient.isConnected ? 'Select a session' : 'Disconnected';
  } else if (attention) {
    statusIndicator.classList.remove('streaming');
    statusIndicator.classList.add('connected');
    statusText.textContent = session.waitingForInput ? 'Waiting for input' : {
      blocked: 'Blocked', interrupted: 'Interrupted', stalled: 'Stalled', paused: 'Paused',
    }[continuationState];
  } else if (isStreaming || state.getSession()?.isCompacting || state.getSession()?.activeWakeSources) {
    statusIndicator.classList.add('streaming');
    statusIndicator.classList.remove('connected');
    statusText.textContent = state.getSession().isCompacting ? 'Compacting...' : 'Working...';
  } else {
    statusIndicator.classList.remove('streaming');
    statusIndicator.classList.add('connected');
    statusText.textContent = tailscaleUrl ? 'Connected • TS' : 'Connected';
  }

  messageInput.disabled = !(ready || editingPreview);
  attachBtn.disabled = !ready;
  commandBtn.disabled = !ready;
  modelDropdownBtn.disabled = !ready;
  thinkingBtn.disabled = !ready;
  micBtn.disabled = !ready;
  toggleAutoCompact.disabled = !ready || !autoCompactionSupported || autoCompactionRequest !== null;
  btnThinkingLevel.disabled = !ready;
  messageInput.placeholder = editingPreview ? 'Draft a message while the session prepares...' : ready ? 'Message...' : 'Select a connected session';
  document.querySelector('.input-area')?.classList.toggle('mirror-readonly', !(ready || editingPreview));

  updateComposerActions();
  if (!isStreaming) flushQueue();
}

// ═══════════════════════════════════════
// WebSocket session switch handler
// ═══════════════════════════════════════

state.addListener(renderQuestions);

wsClient.addEventListener('sessionSwitch', () => {
  console.log('[App] Session switched');
});

// ═══════════════════════════════════════
// Theme / Settings
// ═══════════════════════════════════════



const settingsBtn = document.getElementById('settings-btn');
const settingsPanel = document.getElementById('settings-panel');
const autoCompactionFeedback = document.getElementById('auto-compaction-feedback');
let autoCompactionSupported = false;
let autoCompactionRequest = null;
const settingsOverlay = document.getElementById('settings-overlay');
const settingsClose = document.getElementById('settings-close');
const themeGrid = document.getElementById('theme-grid');


const toggleAutoCompact = document.getElementById('toggle-auto-compact');
const btnThinkingLevel = document.getElementById('btn-thinking-level');
const toggleShowThinking = document.getElementById('toggle-show-thinking');


function buildThemeGrid() {
  themeGrid.innerHTML = '';
  const current = getCurrentTheme();

  for (const [id, theme] of Object.entries(themes)) {
    const btn = document.createElement('button');
    btn.className = `theme-swatch${current === id ? ' active' : ''}`;
    const dots = (theme.colors || []).map(c => 
      `<span class="swatch-dot" style="background:${c}"></span>`
    ).join('');
    btn.innerHTML = `<span class="swatch-colors">${dots}</span>`;
    btn.addEventListener('click', () => {
      applyTheme(id);
      themeGrid.querySelectorAll('.theme-swatch').forEach(s => s.classList.remove('active'));
      btn.classList.add('active');
    });
    themeGrid.appendChild(btn);
  }
}

async function openSettings() {
  rightSidebar.close(false);
  const generation = selectionGeneration;
  const sessionId = wsClient.sessionId;
  const request = {};
  autoCompactionRequest = request;
  autoCompactionSupported = false;
  toggleAutoCompact.disabled = true;
  autoCompactionFeedback.textContent = 'Loading...';
  buildThemeGrid();
  settingsPanel.classList.remove('hidden');
  settingsOverlay.classList.remove('hidden');

  // Fetch current state for toggles
  try {
    const resp = await sessionRPC({ type: 'get_state' }, sessionId);
    const data = await resp.json();
    if (!isCurrentSelection(generation, sessionId) || autoCompactionRequest !== request) return;
    if (data.success && data.data) {
      const s = data.data;
      // Auto-compaction toggle
      toggleAutoCompact.className = `settings-toggle${s.autoCompactionEnabled ? ' on' : ''}`;
      autoCompactionSupported = s.autoCompactionSupported === true && typeof s.autoCompactionEnabled === 'boolean';
      autoCompactionFeedback.textContent = autoCompactionSupported ? '' : 'Read-only for this session.';
      // Thinking level
      btnThinkingLevel.textContent = s.thinkingLevel || 'off';
      currentThinkingLevel = s.thinkingLevel || 'off';
      updateThinkingBtn();
    } else autoCompactionFeedback.textContent = data.error || 'Could not load automatic compaction settings.';
  } catch (e) {
    if (isCurrentSelection(generation, sessionId) && autoCompactionRequest === request) {
      autoCompactionFeedback.textContent = e.message;
    }
  } finally {
    if (autoCompactionRequest === request) {
      autoCompactionRequest = null;
      toggleAutoCompact.disabled = !canSend() || !autoCompactionSupported;
    }
  }
  if (generation !== selectionGeneration) return;

  // Fetch auth state
  try {
    const authData = await rpcCommand({ type: 'get_auth' });
    if (authData?.success && authData.data?.configured) {
      authSection.style.display = '';
      toggleAuth.className = `settings-toggle${authData.data.enabled ? ' on' : ''}`;
    } else {
      authSection.style.display = 'none';
    }
  } catch {
    authSection.style.display = 'none';
  }
}

function closeSettings() {
  autoCompactionRequest = null;
  autoCompactionSupported = false;
  settingsPanel.classList.add('hidden');
  settingsOverlay.classList.add('hidden');
}

settingsBtn.addEventListener('click', openSettings);
settingsClose.addEventListener('click', closeSettings);
settingsOverlay.addEventListener('click', closeSettings);

// Auto-compaction toggle
toggleAutoCompact.addEventListener('click', async () => {
  if (!canSend() || !autoCompactionSupported || autoCompactionRequest) return;
  const generation = selectionGeneration;
  const sessionId = wsClient.sessionId;
  const request = {};
  autoCompactionRequest = request;
  toggleAutoCompact.disabled = true;
  autoCompactionFeedback.textContent = 'Saving...';
  const isOn = toggleAutoCompact.classList.contains('on');
  const result = await rpcCommand({ type: 'set_auto_compaction', enabled: !isOn });
  if (!isCurrentSelection(generation, sessionId) || autoCompactionRequest !== request) return;
  autoCompactionRequest = null;
  if (result?.success) toggleAutoCompact.classList.toggle('on', !isOn);
  autoCompactionFeedback.textContent = result?.success ? '' : result?.error || 'Could not change automatic compaction.';
  toggleAutoCompact.disabled = !canSend() || !autoCompactionSupported;
});

// Thinking level cycle (settings panel button)
btnThinkingLevel.addEventListener('click', async () => {
  const generation = selectionGeneration;
  const sessionId = wsClient.sessionId;
  const data = await rpcCommand({ type: 'cycle_thinking_level' });
  if (!isCurrentSelection(generation, sessionId)) return;
  if (data?.success && data.data?.level) {
    btnThinkingLevel.textContent = data.data.level;
    currentThinkingLevel = data.data.level;
    updateThinkingBtn();
  }
});

// Show thinking toggle (local pref)
const showThinking = localStorage.getItem('tau-show-thinking') !== 'false';
toggleShowThinking.className = `settings-toggle${showThinking ? ' on' : ''}`;
if (!showThinking) document.body.classList.add('hide-thinking');

toggleShowThinking.addEventListener('click', () => {
  const isOn = toggleShowThinking.classList.contains('on');
  toggleShowThinking.className = `settings-toggle${isOn ? '' : ' on'}`;
  document.body.classList.toggle('hide-thinking', isOn);
  localStorage.setItem('tau-show-thinking', !isOn);
});

// Auth toggle
const toggleAuth = document.getElementById('toggle-auth');
const authSection = document.getElementById('settings-auth-section');

toggleAuth.addEventListener('click', async () => {
  const isOn = toggleAuth.classList.contains('on');
  const data = await rpcCommand({ type: 'set_auth', enabled: !isOn });
  if (data?.success) {
    toggleAuth.className = `settings-toggle${!isOn ? ' on' : ''}`;
  }
});





// Restore saved theme
const savedTheme = getCurrentTheme();
applyTheme(savedTheme);

// ═══════════════════════════════════════
// Context Window Visualiser
// ═══════════════════════════════════════

const contextViz = document.getElementById('context-viz');
const contextBar = document.getElementById('context-bar');
const contextLegend = document.getElementById('context-legend');
const contextVizUsed = document.getElementById('context-viz-used');
const contextVizTotal = document.getElementById('context-viz-total');


function formatTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function updateContextViz() {
  if (!lastUsage || !contextWindowSize) return;

  const input = lastUsage.input || 0;
  const cacheRead = lastUsage.cacheRead || 0;
  const cacheWrite = lastUsage.cacheWrite || 0;
  const output = lastUsage.output || 0;
  const total = contextWindowSize;

  // Input tokens include cache — break it down
  // "input" from API = fresh (uncached) input tokens
  // "cacheRead" = tokens served from cache (system prompt, earlier messages)
  const freshInput = input;
  const totalUsed = freshInput + cacheRead;
  const free = Math.max(0, total - totalUsed);

  const segments = [
    { key: 'cache', label: 'Cached', tokens: cacheRead, color: 'cache' },
    { key: 'messages', label: 'Input', tokens: freshInput, color: 'messages' },
    { key: 'free', label: 'Available', tokens: free, color: 'free' },
  ];

  // Build bar
  contextBar.innerHTML = '';
  for (const seg of segments) {
    if (seg.tokens <= 0) continue;
    const pct = (seg.tokens / total) * 100;
    const el = document.createElement('div');
    el.className = `context-bar-segment ${seg.color}`;
    el.style.width = `${pct}%`;
    el.title = `${seg.label}: ${formatTokens(seg.tokens)}`;
    contextBar.appendChild(el);
  }

  // Build legend
  contextLegend.innerHTML = '';
  for (const seg of segments) {
    const item = document.createElement('div');
    item.className = 'context-legend-item';
    item.innerHTML = `
      <span class="context-legend-left">
        <span class="context-legend-dot ${seg.color}"></span>
        ${seg.label}
      </span>
      <span class="context-legend-value">${formatTokens(seg.tokens)}</span>
    `;
    contextLegend.appendChild(item);
  }

  // Footer
  const pct = Math.round((totalUsed / total) * 100);
  contextVizUsed.textContent = `${pct}% used`;
  contextVizTotal.textContent = `${formatTokens(totalUsed)} / ${formatTokens(total)}`;
}

// Toggle on click
tokenUsageEl.addEventListener('click', (e) => {
  e.stopPropagation();
  const isHidden = contextViz.classList.contains('hidden');
  if (isHidden) {
    updateContextViz();
    contextViz.classList.remove('hidden');
  } else {
    contextViz.classList.add('hidden');
  }
});

// Close on click outside
document.addEventListener('click', (e) => {
  if (!contextViz.contains(e.target) && e.target !== tokenUsageEl) {
    contextViz.classList.add('hidden');
  }
});

// ═══════════════════════════════════════
// Voice Input
// ═══════════════════════════════════════

const micBtn = document.getElementById('mic-btn');
let recognition = null;
let isRecording = false;

if ('webkitSpeechRecognition' in window || 'SpeechRecognition' in window) {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  recognition = new SpeechRecognition();
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.lang = 'en-AU';

  let finalTranscript = '';
  let interimTranscript = '';

  recognition.addEventListener('result', (e) => {
    if (!isRecording || !canSend()) return;
    interimTranscript = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (e.results[i].isFinal) {
        finalTranscript += e.results[i][0].transcript;
      } else {
        interimTranscript += e.results[i][0].transcript;
      }
    }
    // Show live transcription in the input
    messageInput.value = finalTranscript + interimTranscript;
    messageInput.dispatchEvent(new Event('input'));
  });

  recognition.addEventListener('end', () => {
    if (isRecording) {
      // Stopped unexpectedly — clean up
      stopRecording();
    }
  });

  recognition.addEventListener('error', (e) => {
    console.error('[Voice] Error:', e.error);
    stopRecording();
  });

  micBtn.addEventListener('click', () => {
    if (isRecording) {
      stopRecording();
    } else {
      startRecording();
    }
  });

  function startRecording() {
    if (!canSend()) return;
    finalTranscript = messageInput.value; // Append to existing text
    interimTranscript = '';
    isRecording = true;
    micBtn.classList.add('recording');
    micBtn.title = 'Stop recording';
    recognition.start();
    messageInput.focus();
  }

  function stopRecording() {
    isRecording = false;
    micBtn.classList.remove('recording');
    micBtn.title = 'Voice input';
    try { recognition.stop(); } catch {}
    // Commit final transcript
    messageInput.value = finalTranscript;
    messageInput.dispatchEvent(new Event('input'));
    messageInput.focus();
  }
} else {
  // No speech recognition support — hide mic button
  micBtn.style.display = 'none';
}



// ═══════════════════════════════════════
// Initialize
// ═══════════════════════════════════════

// On mobile, move cost + token usage above input
if (isMobile()) {
  sidebarEl.classList.add('collapsed');

  const mobileBar = document.getElementById('mobile-model-bar');
  const sessionCost = document.getElementById('session-cost');
  const tokenUsage = document.getElementById('token-usage');
  if (mobileBar && sessionCost && tokenUsage) {
    mobileBar.appendChild(sessionCost);
    mobileBar.appendChild(tokenUsage);
  }

  // Start collapsed
  mobileBar.classList.add('collapsed');

  // Toggle via chevron
  const contextToggle = document.getElementById('mobile-context-toggle');
  contextToggle.addEventListener('click', () => {
    mobileBar.classList.toggle('collapsed');
    contextToggle.classList.toggle('flipped', !mobileBar.classList.contains('collapsed'));
  });
}

// Launcher
const launcherEl = document.getElementById('launcher');
const launcher = new Launcher(launcherEl, (projectPath) => {
  openWorkspaceDialog(projectPath);
});

// Check if launcher should show (projects configured)
async function initLauncher() {
  try {
    const res = await fetch('/api/projects');
    const data = await res.json();
    if (data.projects && data.projects.length > 0) {
      launcher.projects = data.projects;
      launcher.render();
      // Show launcher by default, add a nav link in the sidebar
      addLauncherNav();
    }
  } catch {}
}

function addLauncherNav() {
  const modeToggle = document.getElementById('mode-toggle');
  if (!modeToggle || modeToggle.querySelector('.mode-link-launcher')) return;

  const launcherLink = document.createElement('span');
  launcherLink.className = 'mode-link mode-link-launcher';
  launcherLink.title = 'Projects';
  launcherLink.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>';
  launcherLink.addEventListener('click', () => {
    showLauncher();
  });
  modeToggle.appendChild(launcherLink);
}

function showLauncher() {
  launcherEl.classList.remove('hidden');
  messagesContainer.style.display = 'none';
  document.querySelector('.input-area').style.display = 'none';
  document.querySelector('.welcome')?.remove();

  // Update nav state
  document.querySelectorAll('.mode-link').forEach(l => l.classList.remove('active'));
  document.querySelector('.mode-link-launcher')?.classList.add('active');

  launcher.load();
}

function hideLauncher() {
  launcherEl.classList.add('hidden');
  messagesContainer.style.display = '';
  document.querySelector('.input-area').style.display = '';

  // Update nav state
  document.querySelectorAll('.mode-link').forEach(l => l.classList.remove('active'));
  document.querySelector('.mode-link:first-child')?.classList.add('active');
}

// Make the tau icon in sidebar switch back to chat
document.querySelector('.mode-link:first-child')?.addEventListener('click', () => {
  hideLauncher();
});

updateUI();
messageRenderer.renderWelcome();
const initialSessionFile = sessionStorage.getItem(selectedSessionKey) || localStorage.getItem(selectedSessionKey);
if (initialSessionFile) void switchSession(initialSessionFile, { previewOnly: true });
wsClient.connect();
sidebar.loadSessions();
initLauncher();

// Register service worker for PWA
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

// Dismiss mobile splash screen
const splash = document.getElementById('mobile-splash');
if (splash) {
  requestAnimationFrame(() => {
    splash.classList.add('hidden');
    setTimeout(() => splash.remove(), 300);
  });
}

console.log('🚀 Tau initialized');
