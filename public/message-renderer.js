/**
 * Message Renderer - Renders chat messages with markdown support
 */

import { renderMarkdown, renderUserMarkdown } from './markdown.js';
import { appendActivity, removeActivity } from './activity-group.js';
import { appendAttachments, appendGeneratedImages } from './attachments.js';

const generatedImageMarker = /^Generated image: generated-images[/\\](ig_[A-Za-z0-9_-]+\.(?:png|jpeg|jpg|webp))(?:\r?\nRevised prompt: .+)?$/s;

// Hosts store expanded skill instructions in the user text. Only shorten the
// display/copy value, never the message used for delivery or reconciliation.
function userDisplayText(text) {
  if (!text) return '';
  const commands = [];
  let rest = text;
  const skill = /^<skill name="([\w:-]+)" (?:location|path)="[^"]+">[\s\S]*?<\/skill>(?=\s|$)/;
  for (let match; (match = skill.exec(rest));) {
    commands.push(`/skill:${match[1]}`);
    rest = rest.slice(match[0].length).trimStart();
  }
  if (commands.length) return [...commands, rest].filter(Boolean).join(' ');

  // Older sessions wrap the arguments separately after an invocation notice.
  const legacy = /^The user explicitly invoked the "([\w:-]+)" skill\.[^\n]*\n\s*<skill-instruction name="\1" location="[^"]+">[\s\S]*?<\/skill-instruction>\s*<user-request>([\s\S]*)<\/user-request>\s*$/.exec(text);
  if (!legacy) return text;
  return [`/skill:${legacy[1]}`, legacy[2].trim()].filter(Boolean).join(' ');
}

function assistantText(content) {
  const textParts = [];
  const markdownParts = [];
  const generatedImages = new Set();
  if (typeof content === 'string') {
    textParts.push(content);
    markdownParts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (block.type !== 'text' || typeof block.text !== 'string') continue;
      textParts.push(block.text);
      const name = generatedImageMarker.exec(block.text)?.[1];
      if (name) generatedImages.add(name);
      else markdownParts.push(block.text);
    }
  }
  return { rawText: textParts.join('\n'), markdownParts, generatedImages };
}

// Older gateways return plain prompts. Retain the tab layout as a fallback.
const pasteKey = 'tau-paste-layouts';
const layouts = new Map();
try {
  for (const [key, lengths] of JSON.parse(sessionStorage.getItem(pasteKey) || '[]')) {
    if (Array.isArray(lengths) && lengths.every(n => Number.isSafeInteger(n) && n >= 1000)) {
      layouts.set(key, lengths);
    }
  }
} catch { /* Storage can be unavailable. Live cards still work. */ }

function layoutKey(sessionId, text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  }
  return `${sessionId}:${text.length}:${hash}`;
}

export function rememberPastes(sessionId, text, pastes) {
  const key = layoutKey(sessionId, text);
  layouts.delete(key);
  layouts.set(key, pastes.map(paste => paste.length));
  if (layouts.size > 200) layouts.delete(layouts.keys().next().value);
  try { sessionStorage.setItem(pasteKey, JSON.stringify([...layouts])); }
  catch { /* Keep the in-memory layout. */ }
}

export function splitPastes(sessionId, text, savedLengths) {
  const plain = { instruction: text, pastes: [] };
  if (!text || text.length < 1000) return plain;
  const lengths = savedLengths ?? (layouts.size && layouts.get(layoutKey(sessionId, text)));
  if (!Array.isArray(lengths)) return plain;
  const pastes = [];
  let end = text.length;
  for (let i = lengths.length - 1; i >= 0; i--) {
    if (!Number.isSafeInteger(lengths[i]) || lengths[i] < 1000) return plain;
    const start = end - lengths[i];
    if (start < 0 || (start && text.slice(start - 2, start) !== '\n\n')) return plain;
    pastes.push(text.slice(start, end));
    end = start ? start - 2 : 0;
  }
  return { instruction: text.slice(0, end), pastes: pastes.reverse() };
}

export function pasteCard(text, index) {
  const card = document.createElement('details');
  card.className = 'paste-card';
  const summary = document.createElement('summary');
  summary.textContent = `Pasted text${index ? ` ${index + 1}` : ''}.txt`;
  const size = document.createElement('span');
  size.textContent = `${Array.from(text).length.toLocaleString()} chars`;
  summary.appendChild(size);
  const body = document.createElement('pre');
  body.textContent = text;
  card.append(summary, body);
  return card;
}

export class MessageRenderer {
  constructor(container, requestScroll, getSessionId = () => null) {
    this.container = container;
    this.requestScroll = requestScroll;
    this.thinkingBlocks = new WeakMap();
    this.getSessionId = getSessionId;
  }

  clear(retained) {
    this.retractedReply = null;
    if (!retained?.size) {
      this.container.replaceChildren();
      return;
    }
    for (const row of [...this.container.children]) {
      if (!retained.has(row)) row.remove();
    }
  }

  /**
   * Render KaTeX math in the given element if the library is loaded.
   * Safe to call on streaming/escaped content — KaTeX only processes $...$ patterns.
   */
  _renderMath(element) {
    if (typeof renderMathInElement !== 'undefined') {
      try {
        renderMathInElement(element, {
          delimiters: [
            { left: '$$', right: '$$', display: true },
            { left: '$', right: '$', display: false },
          ],
          throwOnError: false,
        });
      } catch (e) {
        // KaTeX not loaded or rendering failed — math stays as raw TeX
      }
    }
  }

  renderWelcome() {
    this.container.innerHTML = `
      <div class="welcome">
        <div class="welcome-icon"><img src="icons/tau-192.png" alt="τ" class="tau-icon-welcome"></div>
        <p>Welcome to Tau</p>
        <p class="hint">Type a message below to start chatting with Pi, or select a session from the sidebar.</p>
        <div class="shortcuts-hint">
          <span>/ Focus input</span>
          <span>Esc Abort</span>
        </div>
      </div>
    `;
  }

  renderUserMessage(message, isHistory = false) {
    // Remove welcome message if present
    const welcome = this.container.querySelector('.welcome');
    if (welcome) welcome.remove();

    const div = document.createElement('div');
    div.className = `message user${isHistory ? ' history' : ''}`;
    const { instruction, pastes } = splitPastes(this.getSessionId(), message.content, message.pasteLengths);
    const text = userDisplayText(instruction);
    if (message.entryId) div.dataset.entryId = message.entryId;
    if (message.clientMessageId) div.dataset.clientMessageId = message.clientMessageId;

    div.innerHTML = `
      <div class="message-content">${renderUserMarkdown(text)}</div>
      <button class="message-copy-btn" aria-label="Copy message"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button>
    `;
    const content = div.querySelector('.message-content');
    content.prepend(...pastes.map(pasteCard));
    appendAttachments(content, [...(message.images || []), ...(message.attachments || [])], this.getSessionId());
    this._setupCopyBtn(div, pastes.length ? message.content : text);
    this.container.appendChild(div);
    this._renderMath(div);
    if (!isHistory) this.scrollToBottom();
  }

  renderAssistantMessage(message, isStreaming = false, isHistory = false) {
    if (isStreaming && this.retractedReply) {
      this.retractedReply.remove();
      this.retractedReply = null;
    }
    // Remove welcome message if present
    const welcome = this.container.querySelector('.welcome');
    if (welcome) welcome.remove();

    const div = document.createElement('div');
    div.className = `message assistant${isHistory ? ' history' : ''}`;
    div.dataset.messageId = message.id || 'streaming';
    if (message.entryId) div.dataset.entryId = message.entryId;

    const blocks = Array.isArray(message.content) ? message.content : [];
    const { rawText, markdownParts, generatedImages } = assistantText(message.content);
    const thinkingParts = blocks.filter(block => block.type === 'thinking').map(block => block.thinking);
    let usageHtml = '';

    // Usage/cost info
    if (message.usage && message.usage.cost) {
      const cost = message.usage.cost.total;
      if (cost > 0) {
        usageHtml = `<span class="message-usage">$${cost.toFixed(4)}</span>`;
      }
    }

    const contentHtml = isStreaming ? '' : markdownParts.map(renderMarkdown).join('');
    const streamingClass = isStreaming ? ' streaming' : '';

    div.innerHTML = `
      <div class="message-content${streamingClass}">${contentHtml}</div>
      ${usageHtml}
      ${!isStreaming ? '<button class="message-copy-btn" aria-label="Copy message"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button>' : ''}
    `;

    const content = div.querySelector('.message-content');
    if (isStreaming) {
      content.textContent = rawText;
    } else {
      const sessionId = this.getSessionId();
      appendAttachments(content, blocks, sessionId);
      appendGeneratedImages(content, generatedImages, sessionId, isHistory ? message.history : null);
      this._setupCopyBtn(div, rawText);
    }
    div.hidden = !rawText.trim() && !div.querySelector('.chat-attachment');
    this.container.appendChild(div);
    if (thinkingParts.length) this._updateThinking(div, thinkingParts.join('\n\n'), isStreaming);
    if (!isStreaming && div.hidden) div.remove();
    if (!isStreaming) this._renderMath(div);
    if (!isHistory) this.scrollToBottom();

    return div;
  }

  renderThinkingBlock(thinking) {
    const id = 'thinking-' + Math.random().toString(36).slice(2, 8);
    return `<div class="thinking-block">
<div class="thinking-toggle" onclick="var c=document.getElementById('${id}');c.classList.toggle('expanded');this.classList.toggle('expanded')">
<span class="chevron"><svg width="8" height="8" viewBox="0 0 8 8" fill="currentColor"><path d="M2 1l4 3-4 3z"/></svg></span>
<span class="thinking-label"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1px"><path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/><path d="M12 5v13"/><path d="M6.5 9h11"/><path d="M7 13h10"/></svg> Thinking</span>
</div>
<div class="thinking-content" id="${id}">${this.escapeHtml(thinking)}</div>
</div>`;
  }

  _updateThinking(messageElement, thinking, isStreaming = false) {
    let thinkingDiv = this.thinkingBlocks.get(messageElement);
    if (!thinkingDiv) {
      const wrapper = document.createElement('div');
      wrapper.innerHTML = this.renderThinkingBlock(thinking);
      thinkingDiv = wrapper.firstElementChild;
      const container = messageElement.parentElement;
      container.insertBefore(thinkingDiv, messageElement);
      appendActivity(container, thinkingDiv);
      this.thinkingBlocks.set(messageElement, thinkingDiv);
    }
    thinkingDiv.classList.toggle('streaming-thinking', isStreaming);
    const content = thinkingDiv.querySelector('.thinking-content');
    if (content.textContent !== thinking) content.textContent = thinking;
  }

  updateStreamingThinking(messageElement, thinking) {
    this._updateThinking(messageElement, thinking, true);
    this.scrollToBottom();
  }

  updateStreamingMessage(messageElement, content) {
    const contentDiv = messageElement.querySelector('.message-content');
    if (contentDiv) {
      contentDiv.textContent = content;
      messageElement.hidden = !content.trim();
      this.scrollToBottom();
    }
  }

  finalizeStreamingMessage(messageElement, usage = null, thinking = '', blocks = [], retracted = false) {
    const contentDiv = messageElement.querySelector('.message-content');
    const text = assistantText(blocks);
    const hasGeneratedImages = text.generatedImages.size > 0;
    const rawText = hasGeneratedImages ? text.rawText : (contentDiv?.textContent ?? '');
    if (contentDiv) {
      contentDiv.classList.remove('streaming');
      if (thinking) this._updateThinking(messageElement, thinking);
      else if (this.thinkingBlocks.has(messageElement)) {
        removeActivity(this.thinkingBlocks.get(messageElement));
        this.thinkingBlocks.delete(messageElement);
      }
      const hasAttachments = blocks.some(block => ['image', 'file', 'resource_link'].includes(block.type));
      if (!rawText.trim() && !hasAttachments) {
        // A retraction clears the existing reply in place until the next stream.
        // Tool-only completions never need a placeholder.
        if (retracted) {
          messageElement.hidden = true;
          this.retractedReply = messageElement;
        } else messageElement.remove();
        this.scrollToBottom();
        return;
      }
      messageElement.hidden = false;
      contentDiv.innerHTML = renderMarkdown(hasGeneratedImages ? text.markdownParts.join('\n') : rawText);
      const sessionId = this.getSessionId();
      appendAttachments(contentDiv, blocks, sessionId);
      appendGeneratedImages(contentDiv, text.generatedImages, sessionId);
      // Render math after markdown is applied
      this._renderMath(contentDiv);
    }

    // Add copy button after streaming finishes
    if (!messageElement.querySelector('.message-copy-btn')) {
      const btn = document.createElement('button');
      btn.className = 'message-copy-btn';
      btn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
      messageElement.appendChild(btn);
      this._setupCopyBtn(messageElement, rawText);
    }

    // Add usage info if available
    if (usage && usage.cost && usage.cost.total > 0) {
      if (!messageElement.querySelector('.message-usage')) {
        const span = document.createElement('span');
        span.className = 'message-usage';
        span.textContent = `$${usage.cost.total.toFixed(4)}`;
        messageElement.appendChild(span);
      }
    }
    this.scrollToBottom();
  }

  renderSystemMessage(text) {
    const div = document.createElement('div');
    div.className = 'system-message';
    div.textContent = text;
    this.container.appendChild(div);
    this.scrollToBottom();
  }

  renderError(errorMessage) {
    const div = document.createElement('div');
    div.className = 'error-message';
    div.textContent = `⚠️ ${errorMessage}`;
    this.container.appendChild(div);
    this.scrollToBottom();
  }

  _setupCopyBtn(messageEl, text) {
    const btn = messageEl.querySelector('.message-copy-btn');
    if (!btn) return;
    if (!text) {
      btn.remove();
      return;
    }
    btn.addEventListener('click', () => {
      // Fallback for non-HTTPS (LAN access)
      const copyText = (t) => {
        if (navigator.clipboard) return navigator.clipboard.writeText(t);
        const ta = document.createElement('textarea');
        ta.value = t;
        ta.style.cssText = 'position:fixed;left:-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        return Promise.resolve();
      };
      copyText(text).then(() => {
        btn.classList.add('copied');
        setTimeout(() => {
          btn.classList.remove('copied');
        }, 1500);
      });
    });
  }

  escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  scrollToBottom() {
    this.requestScroll();
  }
}
