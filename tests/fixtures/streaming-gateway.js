export async function createStreamingGateway({
  holdSelection = false, entries = [], history = { before: null }, earlierEntries = [], historyPages = null,
  projects = [], todoState = null, historyGate = null, rpcHandler = null, previewGate = null,
  holdState = false, initialSessionFile = null, previewFailures = 0,
  conversation = null, pagesBySession = null, detailHandler = null,
  filesHandler = null, newSessionHandler = null,
} = {}) {
  const index = await Bun.file(new URL('../../public/index.html', import.meta.url)).text();
  const session = {
    sessionId: 'streaming-test', sessionFile: 'streaming-test.jsonl',
    epoch: 'streaming-test-epoch', cwd: 'C:/streaming-test',
    status: 'ready', isStreaming: false,
    streamStats: { count: 0, lastReceivedAt: null },
  };
  let socket;
  let seq = 0;
  let barrier = 0;
  let pendingSelection = null;
  const commands = [];
  const historyRequests = [];
  const detailRequests = [];
  const selectionWaiters = new Set();
  const commandWaiters = new Set();
  const positions = new WeakMap();
  // Leave virtual prefix space for records revealed before the initial window.
  let endByte = 2 ** 32;
  function position(entry) {
    if (!positions.has(entry)) {
      positions.set(entry, endByte);
      endByte += new TextEncoder().encode(JSON.stringify(entry)).length + 1;
    }
    return positions.get(entry);
  }
  for (const entry of [
    ...earlierEntries, ...Object.values(historyPages || {}).flatMap(page => page.entries), ...entries,
  ]) position(entry);
  function historyPage(pageEntries, pageHistory, sets = conversation, fileId = session.sessionFile) {
    const firstKnown = pageEntries.findIndex(entry => positions.has(entry));
    if (firstKnown > 0) {
      let beforeByte = positions.get(pageEntries[firstKnown]);
      for (let index = firstKnown - 1; index >= 0; index--) {
        const entry = pageEntries[index];
        beforeByte -= new TextEncoder().encode(JSON.stringify(entry)).length + 1;
        positions.set(entry, beforeByte);
      }
    }
    const offsets = pageHistory.offsets ?? pageEntries.map(position);
    return {
      entries: pageEntries,
      history: { ...pageHistory, source: pageHistory.source ?? { fileId, endByte }, offsets },
      ...(sets ? { view: 'conversation-v1', conversation: sets } : {}),
    };
  }
  function acknowledge() {
    if (!pendingSelection) throw new Error('No held selection');
    const selected = pagesBySession?.[pendingSelection.sessionFile];
    if (selected) Object.assign(session, {
      sessionFile: pendingSelection.sessionFile, sessionId: pendingSelection.sessionFile,
      epoch: pendingSelection.sessionFile,
    });
    for (const entry of earlierEntries) position(entry);
    socket.send(JSON.stringify({
      ...session, type: 'mirror_sync', id: pendingSelection.id, seq,
      ...historyPage(selected?.entries ?? entries, selected?.history ?? history,
        selected?.conversation ?? conversation), todoState,
      pendingQuestions: [], questionControl: { supported: false },
    }));
    pendingSelection = null;
  }
  function sendState() {
    socket.send(JSON.stringify({
      type: 'state', mode: 'gateway', defaultSessionFile: session.sessionFile,
    }));
  }
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request, server) {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/ws') {
        if (server.upgrade(request)) return;
        return new Response('', { status: 400 });
      }
      if (pathname === '/') {
        const instrumentation = `<script>
          window.qaErrors = [];
          window.addEventListener('error', event => qaErrors.push(event.message));
          if (${JSON.stringify(initialSessionFile)} !== null) {
            sessionStorage.setItem('tau-selected-session:' + location.origin, ${JSON.stringify(initialSessionFile)});
          }
          window.WebSocket = class extends WebSocket {
            constructor(...args) { super(...args); window.qaSocket = this; }
          };
        </script>`;
        return new Response(index
          .replace(/<link\b[^>]*href="https:[^"]*"[^>]*>/g, '')
          .replace(/<script\b[^>]*src="https:[^"]*"[^>]*><\/script>/g, '')
          .replace('<head>', '<head>' + instrumentation), {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      if (pathname === '/api/health') return Response.json({ mode: 'mirror' });
      if (pathname === '/api/instances') return Response.json({ sessions: [session] });
      if (pathname === '/api/sessions') return Response.json({ projects });
      if (pathname === '/api/files' && filesHandler) return filesHandler(request);
      if (pathname === '/api/sessions/new' && newSessionHandler) return newSessionHandler(request);
      if (pathname === '/api/tool-details') {
        const body = await request.json();
        detailRequests.push(body);
        return detailHandler ? detailHandler(body, request) : Response.json({
          args: {}, argsText: '', output: 'Tool detail', isError: false,
          argsTruncated: false, outputTruncated: false, revision: 1, attachments: [],
        });
      }
      if (pathname.startsWith('/api/sessions/')) {
        const before = new URL(request.url).searchParams.get('before');
        historyRequests.push({ pathname, before });
        if (before === null && previewFailures > 0) {
          previewFailures--;
          return Response.json({ error: 'fixture-history-failure' }, { status: 503 });
        }
        if (before === null && previewGate) await previewGate(request);
        if (before !== null && historyGate) {
          const response = await historyGate(before, request.signal);
          if (response instanceof Response) return response;
        }
        const targetFile = decodeURIComponent(pathname.split('/').pop());
        const selected = pagesBySession?.[targetFile];
        const page = before !== null
          ? historyPages?.[before] || { entries: earlierEntries, history: { before: null } }
          : selected || { entries, history, conversation };
        return Response.json(historyPage(page.entries, page.history, page.conversation ?? null,
          selected ? targetFile : session.sessionFile));
      }
      if (pathname === '/api/rpc') return Response.json(rpcHandler
        ? await rpcHandler(await request.json()) : { success: true, data: {} });
      if (pathname === '/sw.js') {
        return new Response('', { headers: { 'Content-Type': 'text/javascript' } });
      }
      const file = Bun.file(new URL(`../../public${pathname}`, import.meta.url));
      return await file.exists() ? new Response(file) : new Response('', { status: 404 });
    },
    websocket: {
      open(ws) {
        socket = ws;
        if (!holdState) sendState();
      },
      message(ws, raw) {
        const command = JSON.parse(String(raw));
        commands.push(command);
        for (const waiter of commandWaiters) {
          if (waiter.type === command.type) waiter.resolve(command);
        }
        if (command.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', id: command.id }));
        } else if (command.type === 'select_session') {
          pendingSelection = command;
          for (const notify of selectionWaiters) notify(command);
          selectionWaiters.clear();
          if (!holdSelection) acknowledge();
        }
      },
    },
  });
  return {
    server,
    commands,
    historyRequests,
    detailRequests,
    acknowledge,
    releaseState() { holdState = false; sendState(); },
    nextCommand(type) {
      return new Promise((resolve, reject) => {
        const waiter = { type, resolve: command => {
          clearTimeout(timeout);
          commandWaiters.delete(waiter);
          resolve(command);
        } };
        const timeout = setTimeout(() => {
          commandWaiters.delete(waiter);
          reject(new Error(`${type} command did not arrive`));
        }, 3000);
        commandWaiters.add(waiter);
      });
    },
    setSnapshot(data) { Object.assign(session, data); },
    nextSelection() {
      if (pendingSelection) return Promise.resolve(pendingSelection);
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          selectionWaiters.delete(notify);
          reject(new Error('Selection did not arrive'));
        }, 3000);
        const notify = command => { clearTimeout(timeout); resolve(command); };
        selectionWaiters.add(notify);
      });
    },
    failSelection() {
      if (!pendingSelection) throw new Error('No held selection');
      socket.send(JSON.stringify({ type: 'response', command: 'select_session',
        id: pendingSelection.id, success: false, error: 'fixture-startup-failure' }));
      pendingSelection = null;
    },
    send(events, { settled = true } = {}) {
      const id = `barrier-${++barrier}`;
      for (const event of events) {
        if (event.type === 'agent_start') session.isStreaming = true;
        if (event.type === 'agent_settled' || (event.type === 'agent_end' && settled)) session.isStreaming = false;
        if (event.type === 'compaction_start' || event.type === 'auto_compaction_start') session.isCompacting = true;
        if (event.type === 'compaction_end' || event.type === 'auto_compaction_end') session.isCompacting = false;
        if (event.streamStats) session.streamStats = event.streamStats;
        socket.send(JSON.stringify({ ...session, type: 'event', seq: ++seq, event }));
        socket.send(JSON.stringify({ ...session, type: 'session_status' }));
      }
      socket.send(JSON.stringify({
        type: 'response', command: 'qa_barrier', id, success: true,
      }));
      return id;
    },
    nextBarrier() { return `barrier-${barrier + 1}`; },
    sendStatus(status) {
      socket.send(JSON.stringify({ ...session, ...status, type: 'session_status' }));
    },
    deleteSession(sessionFile) {
      socket.send(JSON.stringify({ type: 'session_deleted', sessionFile }));
    },
    respond(response) {
      socket.send(JSON.stringify({ ...session, type: 'response', ...response }));
    },
    disconnect() { socket.close(); },
    close() {
      socket?.close();
      server.stop(true);
    },
  };
}
