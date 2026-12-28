import { MessageRenderer } from './message-renderer.js';
import { mergeActivityGroups } from './activity-group.js';

export function selectConversation(conversation, indices) {
  if (!conversation) return undefined;
  const keys = indices.map(index => conversation.entrySetKeys[index]);
  const visible = new Set(keys);
  return {
    entryKeys: indices.map(index => conversation.entryKeys[index]),
    entrySetKeys: keys,
    sets: conversation.sets.filter(set => visible.has(set.key)),
  };
}

export function joinConversation(previous, page, entries, offsets) {
  if (!page.conversation) return undefined;
  const positioned = new Map();
  const transient = new Map();
  const sets = new Map();
  for (const source of [previous, page]) {
    if (!source?.conversation) continue;
    for (const definition of source.conversation.sets) {
      const known = sets.get(definition.key);
      sets.set(definition.key, {
        ...definition,
        instruction: definition.instruction || known?.instruction || null,
        partialBefore: known ? known.partialBefore && definition.partialBefore : definition.partialBefore,
      });
    }
    source.entries.forEach((entry, index) => {
      const value = [source.conversation.entryKeys[index], source.conversation.entrySetKeys[index]];
      const offset = source.offsets?.[index] ?? source.history?.offsets?.[index];
      if (typeof offset === 'number') positioned.set(offset, value);
      else transient.set(entry, value);
    });
  }
  const values = entries.map((entry, index) => typeof offsets[index] === 'number'
    ? positioned.get(offsets[index]) : transient.get(entry));
  const visible = new Set(values.map(value => value[1]));
  return {
    entryKeys: values.map(value => value[0]),
    entrySetKeys: values.map(value => value[1]),
    sets: [...visible].map(key => sets.get(key)),
  };
}

// Only saved text is independent of the current attachment and tool authorities.
// Position identifies a candidate, not its contents: snapshots can correct a record.
function textRecord(entry) {
  const message = entry?.message;
  if (entry?.type !== 'message' || message?.images?.length) return false;
  // Inline Markdown links can become session-bound file or image actions at readiness.
  const safe = text => typeof text === 'string' && !text.startsWith('Generated image:') && !/\]\s*\(/.test(text);
  if (message?.role === 'user' && typeof message.content === 'string') return safe(message.content);
  return (message?.role === 'user' || message?.role === 'assistant') &&
    Array.isArray(message.content) && message.content.length > 0 &&
    message.content.every(block => block.type === 'text' && safe(block.text));
}

function savedTextBySet(entries, offsets, conversation) {
  const groups = new Map();
  entries.forEach((entry, index) => {
    if (entry.type !== 'message' && entry.type !== 'compaction' &&
        !(entry.type === 'custom' && entry.customType === 'senpi.todo-state')) return;
    const key = conversation.entrySetKeys[index];
    if (!groups.has(key)) groups.set(key, []);
    const offset = offsets[index];
    if (!Number.isSafeInteger(offset) || !textRecord(entry)) groups.set(key, null);
    else groups.get(key)?.push({ offset, key: conversation.entryKeys[index], entry });
  });
  return groups;
}

/** Instructions are sidecars; response chunks retain their physical history positions. */
export class ConversationSets {
  constructor(root, getSessionId) {
    this.root = root;
    this.getSessionId = getSessionId;
    this.sets = new Map();
    this.ordinal = 0;
    this.enabled = false;
  }

  retainedSets(previous, page) {
    const retained = new Map();
    const fileId = previous?.source?.fileId;
    if (!this.enabled || !fileId || fileId !== page.history?.source?.fileId ||
        page.history.source.endByte < previous.source.endByte || !previous.conversation ||
        page.view !== 'conversation-v1' || !page.conversation) return retained;

    const old = savedTextBySet(previous.entries, previous.offsets, previous.conversation);
    const next = savedTextBySet(page.entries, page.history.offsets ?? [], page.conversation);
    const definitions = new Map(previous.conversation.sets.map(set => [set.key, set]));
    for (const definition of page.conversation.sets) {
      const { key, instruction, partialBefore } = definition;
      const set = this.sets.get(key);
      const records = next.get(key);
      const prior = old.get(key);
      if (!set || set.element.parentNode !== this.root || partialBefore || !instruction ||
          !records?.length || records.length !== prior?.length ||
          records[0].entry.message.role !== 'user' || records[0].key !== instruction.entryKey ||
          !textRecord(instruction.entry) || set.instructionKey !== instruction.entryKey ||
          !set.instruction.firstElementChild ||
          JSON.stringify(definitions.get(key)) !== JSON.stringify(definition)) continue;
      // A live answer, pending prompt, or activity may have joined the last saved set.
      if (set.body.childElementCount !== records.length - 1) continue;
      if (records.every(({ entry, offset, key: entryKey }, i) => {
        const priorRecord = prior[i];
        if (offset !== priorRecord.offset || entryKey !== priorRecord.key ||
            (entry !== priorRecord.entry && JSON.stringify(entry) !== JSON.stringify(priorRecord.entry))) return false;
        if (!i) return true;
        const row = set.body.children[i - 1];
        return entry.message.role === 'assistant' && row.matches('.message.assistant.history') &&
          row.dataset.historyKey === `${fileId}:${offset}`;
      })) retained.set(key, set);
    }
    return retained;
  }

  ensure(definition) {
    let set = this.sets.get(definition.key);
    if (!set) {
      const element = document.createElement('section');
      element.className = 'conversation-set';
      element.dataset.conversationKey = definition.key;
      element.setAttribute('aria-label', 'Conversation');
      const instruction = document.createElement('div');
      instruction.className = 'conversation-instruction';
      const partial = document.createElement('p');
      partial.className = 'conversation-partial';
      const status = document.createElement('span');
      status.setAttribute('role', 'status');
      status.textContent = 'Earlier activity is not loaded.';
      const load = document.createElement('button');
      load.className = 'conversation-history-load';
      load.type = 'button';
      load.textContent = 'Load earlier messages';
      partial.append(status, load);
      const body = document.createElement('div');
      body.className = 'conversation-response';
      body.dataset.lazyActivity = 'true';
      element.append(instruction, partial, body);
      set = { element, instruction, partial, body, instructionKey: null };
      this.sets.set(definition.key, set);
    }
    set.partial.hidden = !definition.partialBefore;
    if (definition.instruction && set.instructionKey !== definition.instruction.entryKey) {
      const { entry, entryKey } = definition.instruction;
      const message = entry.message;
      const renderer = new MessageRenderer(set.instruction, () => {}, this.getSessionId);
      set.instruction.replaceChildren();
      renderer.renderUserMessage({
        content: typeof message.content === 'string' ? message.content
          : (message.content || []).filter(block => block.type === 'text').map(block => block.text).join('\n'),
        attachments: Array.isArray(message.content)
          ? message.content.filter(block => ['image', 'file', 'resource_link'].includes(block.type)) : [],
        images: message.images,
        pasteLengths: message.pasteLengths,
        entryId: entry.id,
        clientMessageId: message.clientMessageId,
      }, true);
      set.instruction.lastElementChild.dataset.historyKey = entryKey;
      set.instructionKey = entryKey;
    }
    return set;
  }

  begin(conversation, retained) {
    const chunks = new Map();
    for (const definition of conversation.sets) {
      if (retained?.has(definition.key)) {
        chunks.set(definition.key, null);
        continue;
      }
      this.ensure(definition);
      const chunk = document.createElement('div');
      chunk.dataset.lazyActivity = 'true';
      chunks.set(definition.key, chunk);
    }
    return chunks;
  }

  commit(chunks, prepend) {
    const inserted = document.createDocumentFragment();
    let cursor = this.root.firstElementChild;
    for (const [key, chunk] of chunks) {
      const set = this.sets.get(key);
      if (!chunk) {
        // Flush newly built sets before the next retained one without detaching it.
        if (inserted.childNodes.length) this.root.insertBefore(inserted, cursor);
        if (cursor !== set.element) this.root.insertBefore(set.element, cursor);
        cursor = set.element.nextElementSibling;
        continue;
      }
      if (!set.instruction.hasChildNodes() && !chunk.hasChildNodes() && !set.body.hasChildNodes()) continue;
      if (!set.instruction.hasChildNodes()) {
        const label = document.createElement('p');
        label.className = 'conversation-label';
        label.textContent = 'Activity without an instruction';
        set.instruction.append(label);
      }
      if (!set.element.parentElement) inserted.append(set.element);
      if (prepend) {
        const older = chunk.lastElementChild;
        const newer = set.body.firstElementChild;
        set.body.prepend(...chunk.childNodes);
        mergeActivityGroups(older, newer);
      } else set.body.append(...chunk.childNodes);
    }
    if (prepend) this.root.insertBefore(inserted, this.root.querySelector('.conversation-set'));
    else this.root.append(inserted);
    const last = this.root.querySelector('.conversation-set:last-of-type');
    this.current = last ? this.sets.get(last.dataset.conversationKey) : null;
  }

  user(message) {
    if (message.clientMessageId) {
      for (const set of this.sets.values()) {
        if (set.instruction.querySelector(`[data-client-message-id="${CSS.escape(message.clientMessageId)}"]`)) {
          this.current = set;
          return set.instruction.querySelector('.message.user');
        }
      }
    }
    const key = message.clientMessageId ? `pending:${message.clientMessageId}` : `live-user:${++this.ordinal}`;
    const set = this.ensure({
      key, partialBefore: false,
      instruction: { entry: { type: 'message', message }, entryKey: key, offset: null },
    });
    this.root.querySelector('.welcome')?.remove();
    this.root.append(set.element);
    this.current = set;
    return set.instruction.querySelector('.message.user');
  }

  clear(retained = new Map()) {
    this.sets = new Map(retained);
    this.current = null;
  }
}
