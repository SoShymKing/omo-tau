import { afterEach, expect, test } from 'bun:test';
import { createStreamingGateway } from './fixtures/streaming-gateway.js';

let gateway;
let view;

const evaluate = (fn, input = null) => view.evaluate(`(${fn.toString()})(${JSON.stringify(input)})`);
const compacted = 'Context compacted';
const summary = 'Synthetic context retained.\n<em>Literal markup</em> & details.';
const tool = id => ({
  type: 'message', id,
  message: { role: 'assistant', content: [{ type: 'toolCall', name: 'read', id, arguments: {} }] },
});
const answer = id => ({
  type: 'message', id,
  message: { role: 'assistant', content: [{ type: 'text', text: id }] },
});
const storedCompaction = {
  type: 'compaction', id: 'saved-compaction', parentId: 'before',
  timestamp: '2026-01-01T00:00:00.000Z', summary, firstKeptEntryId: 'before', tokensBefore: 800,
};

async function open(options = {}) {
  gateway = await createStreamingGateway({ holdSelection: true, ...options });
  gateway.setSnapshot({ contextUsage: { tokens: 400, contextWindow: 1000 } });
  view = new Bun.WebView({ width: 1000, height: 800 });
  await view.navigate(gateway.server.url.href);
  await gateway.nextSelection();
  await evaluate(() => {
    const status = document.querySelector('#session-preview-status');
    window.qaReady = new Promise((resolve, reject) => {
      const observer = new MutationObserver(() => {
        if (!status.classList.contains('hidden')) return;
        clearTimeout(timer);
        observer.disconnect();
        resolve(true);
      });
      const timer = setTimeout(() => {
        observer.disconnect();
        reject(new Error('Session selection was not acknowledged'));
      }, 3000);
      observer.observe(status, { attributes: true, attributeFilter: ['class'] });
    });
  });
  gateway.acknowledge();
  await view.evaluate('window.qaReady');
}

async function deliver(events) {
  await evaluate(id => {
    window.qaDelivered = new Promise((resolve, reject) => {
      const listener = event => {
        if (JSON.parse(event.data).id !== id) return;
        clearTimeout(timer);
        qaSocket.removeEventListener('message', listener);
        resolve(true);
      };
      const timer = setTimeout(() => {
        qaSocket.removeEventListener('message', listener);
        reject(new Error('Event barrier did not arrive'));
      }, 3000);
      qaSocket.addEventListener('message', listener);
    });
  }, gateway.nextBarrier());
  gateway.send(events);
  await view.evaluate('window.qaDelivered');
}

afterEach(async () => {
  try {
    await view?.close();
  } finally {
    gateway?.close();
    view = null;
    gateway = null;
  }
});

async function expectDisclosure(parent) {
  const row = 'details.compaction-history';
  const selector = `${parent} > ${row}`;
  const header = `${selector} > summary:first-child`;
  expect(await evaluate(({ row, selector }) => ({
    total: document.querySelectorAll(row).length,
    targeted: document.querySelectorAll(selector).length,
  }), { row, selector })).toEqual({ total: 1, targeted: 1 });

  const visibleText = () => evaluate(selector => document.querySelector(selector).innerText.trim(), selector);
  expect(await evaluate(selector => document.querySelector(selector).open, selector)).toBe(false);
  expect(await visibleText()).toBe(compacted);
  expect(await evaluate(header => document.querySelector(header)?.innerText.trim(), header)).toBe(compacted);
  await view.click(header);
  expect(await evaluate(selector => {
    const disclosure = document.querySelector(selector);
    const body = disclosure.querySelector('.activity-items');
    return {
      open: disclosure.open,
      visible: body.getBoundingClientRect().height > 0 && body.checkVisibility(),
      text: body.textContent,
      markup: !!body.querySelector('em'),
    };
  }, selector)).toEqual({ open: true, visible: true, text: summary, markup: false });
  await view.click(header);
  expect(await evaluate(selector => document.querySelector(selector).open, selector)).toBe(false);
  expect(await visibleText()).toBe(compacted);
}

test('successful live compaction replaces progress with an initially collapsed Activity', async () => {
  await open({ entries: [tool('before')] });
  await deliver([{ type: 'auto_compaction_start' }]);
  expect(await evaluate(() => document.querySelector('#compaction-indicator')?.innerText))
    .toContain('Compacting context');

  await deliver([
    { type: 'auto_compaction_end', result: { summary } },
    { type: 'tool_execution_start', toolCallId: 'after', toolName: 'read', args: {} },
  ]);

  expect(await evaluate(() => document.querySelector('#messages').innerText))
    .not.toContain('Synthetic context retained.');
  await expectDisclosure('#messages');
  expect(await evaluate(() => {
    const row = document.querySelector('.compaction-history');
    return [row.previousElementSibling, row.nextElementSibling]
      .map(node => node?.querySelector('.tool-card')?.dataset.toolCallId);
  })).toEqual(['before', 'after']);
});

test('conversation-v1 restores a saved compaction between adjacent Activity groups', async () => {
  const instruction = { type: 'message', id: 'instruction',
    message: { role: 'user', content: 'Review synthetic records' } };
  const entries = [instruction, tool('before'), storedCompaction, tool('after')];

  await open({
    entries,
    conversation: {
      entryKeys: entries.map(entry => entry.id),
      entrySetKeys: entries.map(() => 'review'),
      sets: [{ key: 'review', instruction: { entry: instruction, entryKey: instruction.id, offset: null },
        partialBefore: false }],
    },
  });

  const set = '[data-conversation-key="review"]';
  const response = `${set} > .conversation-response`;
  expect(await evaluate(set => document.querySelector(`${set} .conversation-instruction .message-content`)
    ?.innerText, set))
    .toBe('Review synthetic records');
  await expectDisclosure(response);
  expect(await evaluate(response => [...document.querySelector(response).children]
    .map(node => node.matches('.compaction-history') ? 'compaction' :
      node.querySelector('.activity-tools')?.textContent), response))
    .toEqual(['Tools 1', 'compaction', 'Tools 1']);
});

test('one earlier-history click restores a legacy compaction-only page without skipping it', async () => {
  await open({
    entries: [answer('latest-answer')], history: { before: 'compaction-page' },
    historyPages: {
      'compaction-page': { entries: [storedCompaction], history: { before: 'older-page' } },
      'older-page': { entries: [answer('older-answer')], history: { before: null } },
    },
  });
  const usage = await evaluate(() => document.querySelector('#token-usage').textContent);

  await evaluate(() => new Promise((resolve, reject) => {
    const messages = document.querySelector('#messages');
    const button = messages.querySelector('.history-load');
    const finish = error => {
      clearTimeout(timer);
      observer.disconnect();
      error ? reject(error) : resolve(true);
    };
    const observer = new MutationObserver(() => {
      if (!button.isConnected || !button.disabled) finish();
    });
    const timer = setTimeout(() => finish(new Error('Earlier history did not finish loading')), 3000);
    observer.observe(messages, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
    button.click();
  }));

  await expectDisclosure('#messages');
  expect(await evaluate(() => {
    const row = document.querySelector('.compaction-history');
    const load = document.querySelector('.history-load');
    return {
      next: row.nextElementSibling?.dataset.entryId,
      canLoadMore: !!load && !load.disabled,
      skipped: !!document.querySelector('[data-entry-id="older-answer"]'),
      usage: document.querySelector('#token-usage').textContent,
    };
  })).toEqual({ next: 'latest-answer', canLoadMore: true, skipped: false, usage });
});
