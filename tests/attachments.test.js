import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';

describe('chat attachments in the real browser renderer', () => {
  let server;
  let view;
  let slowStarted;
  let releaseSlow;
  const requests = [];
  const generatedRequests = [];
  const png = 'iVBORw0KGgoAAAANSUhEUgAAADAAAAAYCAIAAAAzn+mLAAAAMklEQVR4nO3OQQ0AMAgEMAyhES9TOhccjyYV0Oo3p1R8ICQkJJQeCAkJCaUHQkJCvRv6pzDfTA2O4ucAAAAASUVORK5CYII=';
  const evaluate = script => view.evaluate(`(${script.toString()})()`);

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request) {
        const url = new URL(request.url);
        const pathname = url.pathname;
        if (pathname === '/api/generated-image') {
          generatedRequests.push({ method: request.method, ...Object.fromEntries(url.searchParams) });
          return new Response(request.method === 'HEAD' ? null : Uint8Array.fromBase64(png), {
            headers: { 'Content-Type': 'image/png' },
          });
        }
        if (pathname === '/api/file') {
          const path = url.searchParams.get('path');
          requests.push({ method: request.method, path, sessionId: url.searchParams.get('sessionId') });
          if (path === 'generated-images/ig_live.png') {
            return new Response(Uint8Array.fromBase64(png), { headers: { 'Content-Type': 'image/png' } });
          }
          if (path === './slow.txt') {
            slowStarted?.();
            await new Promise(resolve => { releaseSlow = resolve; });
          }
          if (path === './missing.txt') return new Response('', { status: 404 });
          const type = path.endsWith('.pdf') ? 'application/pdf'
            : path.endsWith('.html') ? 'text/html'
            : path.endsWith('.zip') ? 'application/octet-stream' : 'text/plain; charset=utf-8';
          const body = '<script>window.fileExecuted = true</script>\nPreview text.';
          return new Response(request.method === 'HEAD' ? null : body, {
            headers: { 'Content-Type': type,
              'Content-Length': String(path === './large.txt' ? 2 * 1024 * 1024 : body.length) },
          });
        }
        if (pathname === '/') {
          return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/style.css"><div class="messages" id="messages"></div>', {
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
        const file = Bun.file(new URL(`../public${pathname}`, import.meta.url));
        return await file.exists() ? new Response(file) : new Response('', { status: 404 });
      },
    });
    view = new Bun.WebView({ width: 1000, height: 800 });
  });

  beforeEach(async () => {
    requests.length = 0;
    generatedRequests.length = 0;
    await view.navigate(server.url.href);
    await evaluate(async () => {
      const { MessageRenderer } = await import('/message-renderer.js');
      const { ToolCardRenderer } = await import('/tool-card.js');
      const { localFileUrl } = await import('/attachments.js');
      window.fileUrl = localFileUrl;
      window.container = document.getElementById('messages');
      window.messages = new MessageRenderer(container, () => {}, () => 'session-one');
      window.tools = new ToolCardRenderer(container, () => {}, () => 'session-one');
      window.waitForAttachment = selector => {
        if (document.querySelector(selector)) return Promise.resolve();
        return new Promise((resolve, reject) => {
          const observer = new MutationObserver(() => {
            if (document.querySelector(selector)) {
              clearTimeout(timer);
              observer.disconnect();
              resolve();
            }
          });
          const timer = setTimeout(() => {
            observer.disconnect();
            reject(new Error(`Missing attachment state: ${selector}`));
          }, 3000);
          observer.observe(document.body, { childList: true, subtree: true, attributes: true });
        });
      };
      window.imageBlock = {
        type: 'image', mimeType: 'image/png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/csAAAAASUVORK5CYII=',
      };
    });
  });

  afterAll(async () => {
    if (view) await view.close();
    server?.stop(true);
  });

  test('local links retain spaces, underscores, parentheses and session ownership', async () => {
    // Given a response referring to a local file.
    const result = await evaluate(async () => {
      const row = messages.renderAssistantMessage({
        content: '[report](<C:/work/my_report (final).pdf>)',
      }, false, true);
      // When the renderer is later used by another session.
      messages.getSessionId = () => 'session-two';
      const open = row.querySelector('.attachment-file button');
      const inlineDownloads = row.querySelectorAll('a[download]').length;
      open.click();
      await waitForAttachment('.attachment-file-details');
      const download = document.querySelector('.attachment-viewer a[download]');
      // Then the original session and exact path remain in both URLs.
      return {
        path: new URL(download.href).searchParams.get('path'),
        session: new URL(download.href).searchParams.get('sessionId'),
        download: new URL(download.href).searchParams.get('download'),
        label: open.textContent,
        inlineDownloads,
      };
    });
    expect(result).toEqual({
      path: 'C:/work/my_report (final).pdf', session: 'session-one', download: '1', label: 'report', inlineDownloads: 0,
    });
  });

  test('keeps cold-preview attachment names without borrowing an acknowledged file route', async () => {
    // Given a history preview with no runtime identity yet.
    const result = await evaluate(async () => {
      const { MessageRenderer } = await import('/message-renderer.js');
      const preview = new MessageRenderer(container, () => {}, () => null);
      // When local structured files, images and links are rendered.
      preview.renderAssistantMessage({ content: [
        { type: 'text', text: '[cold-link.txt](./cold-link.txt) [Remote](https://example.com/)' },
        { type: 'file', path: './cold-summary.txt', name: 'cold-summary.txt' },
        { type: 'image', url: './cold-image.png', name: 'cold-image.png' },
      ] }, false);
      // Then names stay readable, but only the remote link is actionable.
      return {
        fileShown: container.textContent.includes('cold-summary.txt'),
        imageShown: container.textContent.includes('cold-image.png'),
        links: [...container.querySelectorAll('a')].map(link => link.getAttribute('href')),
      };
    });
    expect(result).toEqual({ fileShown: true, imageShown: true, links: ['https://example.com/'] });
  });

  test('base64 images in user, assistant and live/history tool results become downloadable previews', async () => {
    // Given all four renderer paths.
    const result = await evaluate(() => {
      messages.renderUserMessage({ content: '', images: [imageBlock] }, true);
      messages.renderAssistantMessage({ content: [imageBlock] }, false, true);
      tools.createToolCard({ toolCallId: 'live', toolName: 'image', args: {}, status: 'pending' });
      tools.finalizeToolCard('live', { content: [imageBlock] }, false);
      tools.createHistoryCard({ toolCallId: 'past', toolName: 'image', args: {} });
      // When a history result uses the alternative source format.
      tools.addHistoryResult('past', { content: [{
        type: 'image', source: { data: imageBlock.data, media_type: 'image/png' },
      }] }, false);
      // Then none dumps image bytes as text.
      return {
        previews: container.querySelectorAll('.attachment-thumbnail').length,
        downloads: container.querySelectorAll('a[download]').length,
        rawBytes: container.textContent.includes(imageBlock.data),
      };
    });
    expect(result).toEqual({ previews: 4, downloads: 0, rawBytes: false });
  });

  test('image-only streaming completions survive finalization outside activity groups', async () => {
    // Given an assistant stream with no text.
    const result = await evaluate(() => {
      const row = messages.renderAssistantMessage({ content: '' }, true);
      // When an image arrives in the completed message.
      messages.finalizeStreamingMessage(row, null, '', [imageBlock]);
      // Then the image is visible outside collapsed activity.
      return { connected: row.isConnected, grouped: !!row.closest('.activity-group'),
        images: row.querySelectorAll('.attachment-thumbnail').length };
    });
    expect(result).toEqual({ connected: true, grouped: false, images: 1 });
  });

  test.each([1000, 390, 320])('native generated-image history keeps its saved byte owner and fits at %ipx', async width => {
    await view.cdp('Emulation.setDeviceMetricsOverride', {
      width, height: 800, deviceScaleFactor: 1, mobile: false,
    });
    try {
      const result = await evaluate(async () => {
        messages.getSessionId = () => innerWidth === 1000 ? null : 'ready-live-session';
        const source = 'Generated image: generated-images\\ig_live.png\r\nRevised prompt: [Example](./private.txt)\r\nSecond line';
        const row = messages.renderAssistantMessage({
          content: [{ type: 'text', text: source }, { type: 'text', text: '**Diagram.**' }],
          history: { sessionFile: 'C:\\sessions\\project & work\\saved.jsonl', offset: 123 },
        }, false, true);
        const thumbnail = row.querySelector('.attachment-thumbnail');
        const image = thumbnail?.querySelector('img');
        await image?.decode();
        const card = thumbnail?.getBoundingClientRect();
        const content = row.querySelector('.message-content');
        const text = content.querySelector('strong');
        messages.getSessionId = () => 'unrelated-live-session';
        thumbnail?.click();
        const dialog = document.querySelector('.attachment-viewer');
        const dialogImage = dialog?.querySelector('img');
        await dialogImage?.decode();
        const modal = dialog?.getBoundingClientRect();
        let copied;
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { copied = value; } } });
        row.querySelector('.message-copy-btn').click();
        return {
          preview: image?.getAttribute('src'),
          modal: dialog?.matches(':modal'),
          dialogPreview: dialogImage?.getAttribute('src'),
          download: dialog?.querySelector('a[download]').getAttribute('href'),
          name: dialog?.querySelector('a[download]').download,
          text: content.textContent,
          markdown: text?.textContent,
          rowLinks: row.querySelectorAll('a').length,
          copyPreserved: copied === `${source}\n**Diagram.**`,
          thumbnailFits: card && card.left >= 0 && card.right <= innerWidth &&
            card.bottom <= text.getBoundingClientRect().top && content.scrollWidth <= content.clientWidth,
          dialogFits: modal && modal.left >= 0 && modal.right <= innerWidth && dialog.scrollWidth <= dialog.clientWidth,
        };
      });
      const preview = '/api/generated-image?dir=project+%26+work&file=saved.jsonl&offset=123&name=ig_live.png';
      expect(result).toEqual({ preview, modal: true, dialogPreview: preview, download: `${preview}&download=1`,
        name: 'ig_live.png', text: 'Diagram.', markdown: 'Diagram.', rowLinks: 0, copyPreserved: true,
        thumbnailFits: true, dialogFits: true });
      expect(requests).toEqual([]);
      expect(generatedRequests.length).toBeGreaterThan(0);
      for (const request of generatedRequests) {
        expect(request).toEqual({ method: 'GET', dir: 'project & work', file: 'saved.jsonl', offset: '123', name: 'ig_live.png' });
      }
    } finally {
      await view.cdp('Emulation.clearDeviceMetricsOverride');
    }
  });

  test('native generated-image streaming finalization uses the exact live runtime and keeps the answer', async () => {
    const result = await evaluate(async () => {
      const row = messages.renderAssistantMessage({ content: '' }, true);
      const content = [
        { type: 'text', text: 'Generated image: generated-images/ig_live.png\nRevised prompt: Example' },
        { type: 'text', text: 'Diagram.' },
      ];
      messages.updateStreamingMessage(row, content.map(block => block.text).join('\n'));
      const before = row.querySelectorAll('.attachment-thumbnail').length;
      messages.finalizeStreamingMessage(row, null, '', [...content, content[0]]);
      const thumbnail = row.querySelector('.attachment-thumbnail');
      const image = thumbnail?.querySelector('img');
      await image?.decode();
      const preview = image?.getAttribute('src');
      messages.getSessionId = () => 'session-two';
      thumbnail?.click();
      await document.querySelector('.attachment-viewer img')?.decode();
      const download = document.querySelector('.attachment-viewer a[download]');
      return { before, preview, download: download?.getAttribute('href'), name: download?.download,
        cards: row.querySelectorAll('.attachment-thumbnail').length,
        text: row.querySelector('.message-content').textContent,
        inlineDownloads: row.querySelectorAll('a[download]').length };
    });
    const preview = '/api/file?sessionId=session-one&path=generated-images%2Fig_live.png';
    expect(result).toEqual({ before: 0, preview, download: `${preview}&download=1`, name: 'ig_live.png',
      cards: 1, text: 'Diagram.', inlineDownloads: 0 });
    expect(generatedRequests).toEqual([]);
    expect(requests).toContainEqual({ method: 'GET', path: 'generated-images/ig_live.png', sessionId: 'session-one' });
  });

  test('native generated-image matching rejects other roles, prose, fences, and unsafe marker shapes', async () => {
    const result = await evaluate(() => {
      const marker = 'Generated image: generated-images/ig_rejected.png';
      const bad = [
        `Before ${marker}`,
        `Comment\n${marker}`,
        `\`\`\`text\n${marker}\n\`\`\``,
        `${marker} more prose`,
        `${marker}\nNot a revised prompt.`,
        `${marker}\n`,
        `${marker}\nRevised prompt: `,
        `${marker}\r\nRevised prompt: `,
        [marker],
        'Generated image: generated-images/../ig_rejected.png',
        'Generated image: generated-images/extra/ig_rejected.png',
        'Generated image: generated-images//ig_rejected.png',
        'Generated image: generated-images/ig_rejected.gif',
        'Generated image: generated-images/ig_rejected.PNG',
        'generated image: generated-images/ig_rejected.png',
      ];
      for (const text of bad) messages.renderAssistantMessage({ content: [{ type: 'text', text }] });
      messages.renderAssistantMessage({ content: marker });
      messages.renderUserMessage({ content: marker });
      tools.createToolCard({ toolCallId: 'generated-text', toolName: 'image', args: {} });
      tools.finalizeToolCard('generated-text', { content: [{ type: 'text', text: marker }] }, false);
      return { cards: container.querySelectorAll('.attachment-thumbnail').length,
        fence: container.querySelector('pre code')?.textContent };
    });
    expect(result).toEqual({ cards: 0, fence: 'Generated image: generated-images/ig_rejected.png' });
    expect(requests).toEqual([]);
    expect(generatedRequests).toEqual([]);
  });

  test('native generated-image rendering skips malformed text without changing raw string copy', async () => {
    const result = await evaluate(() => {
      const text = '**Keep this answer.**';
      const row = messages.renderAssistantMessage({ content: [
        { type: 'text', text: 42 },
        { type: 'text', text: {} },
        { type: 'text', text },
      ] });
      let copied;
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { copied = value; } } });
      row.querySelector('.message-copy-btn').click();
      return { markdown: row.querySelector('.message-content').textContent, copied };
    });
    expect(result).toEqual({ markdown: 'Keep this answer.', copied: '**Keep this answer.**' });
  });

  test('native generated-image cold history rejects unusable file owners and offsets', async () => {
    const result = await evaluate(() => {
      messages.getSessionId = () => null;
      const content = [{ type: 'text', text: 'Generated image: generated-images/ig_live.png' }];
      const invalid = [
        { sessionFile: 'saved.jsonl', offset: 123 },
        { sessionFile: 'project/saved.jsonl', offset: 0 },
        { sessionFile: 'project/saved.jsonl', offset: null },
        { sessionFile: 'project/saved.jsonl', offset: -1 },
        { sessionFile: 'project/saved.jsonl', offset: 1.5 },
        { sessionFile: 'project/saved.jsonl', offset: '0' },
        { sessionFile: 'project/saved.jsonl', offset: Number.MAX_SAFE_INTEGER + 1 },
        { sessionFile: 'C:\\sessions\\project:other\\saved.jsonl', offset: 123 },
        { sessionFile: 'C:\\sessions\\project\\saved:other.jsonl', offset: 123 },
        { sessionFile: 'project./saved.jsonl', offset: 123 },
        { sessionFile: 'project /saved.jsonl', offset: 123 },
        { sessionFile: 'project?/saved.jsonl', offset: 123 },
        { sessionFile: 'project/saved\x1f.jsonl', offset: 123 },
        { sessionFile: 'project/.jsonl', offset: 123 },
      ];
      return invalid.map(history => {
        const row = messages.renderAssistantMessage({ content, history }, false, true);
        return { name: row.querySelector('.attachment-status')?.textContent,
          actionable: !!row.querySelector('img, a, .attachment-thumbnail') };
      });
    });
    expect(result).toEqual(Array(14).fill({ name: 'ig_live.png', actionable: false }));
    expect(requests).toEqual([]);
    expect(generatedRequests).toEqual([]);
  });

  test.each([1000, 390, 320])('photos stay in compact natural-ratio cards inside the message at %ipx', async width => {
    // Given a photo much wider than the chat viewport.
    await view.cdp('Emulation.setDeviceMetricsOverride', {
      width, height: 800, deviceScaleFactor: 1, mobile: false,
    });
    try {
      const bounds = await evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 6000;
        canvas.height = 1200;
        const image = { type: 'image', mimeType: 'image/png', data: canvas.toDataURL('image/png') };
        // When the photo is shown in user and assistant messages.
        messages.renderUserMessage({ content: '', images: [image] }, true);
        messages.renderAssistantMessage({ content: [image] }, false, true);
        await Promise.all([...container.querySelectorAll('img')].map(image => image.decode()));
        return [...container.querySelectorAll('.attachment-thumbnail')].map(button => {
          const content = button.closest('.message-content');
          const image = button.querySelector('img');
          const rect = image.getBoundingClientRect();
          const bubble = content.getBoundingClientRect();
          return {
            buttonWidth: button.getBoundingClientRect().width,
            buttonHeight: button.getBoundingClientRect().height,
            imageWidth: rect.width,
            imageHeight: rect.height,
            fit: getComputedStyle(image).objectFit,
            imageInside: rect.left >= bubble.left && rect.right <= bubble.right,
            overflowing: content.scrollWidth > content.clientWidth,
          };
        });
      });
      // Then the original image width cannot inflate the preview or bubble.
      expect(bounds).toHaveLength(2);
      for (const bound of bounds) {
        expect(bound.buttonWidth).toBeLessThanOrEqual(178);
        expect(bound.buttonWidth).toBeGreaterThanOrEqual(44);
        expect(Math.abs(bound.imageHeight - bound.imageWidth / 5)).toBeLessThan(0.02);
        expect(bound.imageWidth).toBeLessThan(bound.buttonWidth);
        expect(bound.fit).toBe('contain');
        expect(bound.imageInside).toBe(true);
        expect(bound.overflowing).toBe(false);
      }
    } finally {
      await view.cdp('Emulation.clearDeviceMetricsOverride');
    }
  });

  test.each([1000, 390, 320])('short image messages size the bubble to the contents at %ipx', async width => {
    await view.cdp('Emulation.setDeviceMetricsOverride', {
      width, height: 800, deviceScaleFactor: 1, mobile: false,
    });
    try {
      const result = await evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 1600;
        canvas.height = 64;
        const image = { type: 'image', mimeType: 'image/png', data: canvas.toDataURL() };
        messages.renderUserMessage({ content: 'Short question', images: [image] }, true);
        const user = container.querySelector('.message.user');
        const assistant = messages.renderAssistantMessage({
          content: [{ type: 'text', text: 'Short answer' }, image],
        }, false, true);
        await Promise.all([...container.querySelectorAll('img')].map(image => image.decode()));
        return [user, assistant].map(row => {
          const content = row.querySelector('.message-content');
          const button = content.querySelector('.attachment-thumbnail');
          const image = button.querySelector('img').getBoundingClientRect();
          const card = button.getBoundingClientRect();
          const bubble = content.getBoundingClientRect();
          const text = [...content.childNodes].find(node =>
            node.nodeType === Node.TEXT_NODE && node.textContent.trim() || node.tagName === 'P');
          const range = document.createRange();
          range.selectNodeContents(text);
          const label = range.getBoundingClientRect();
          return {
            compact: bubble.width <= Math.max(card.width, label.width) + 36,
            shallow: card.height <= 60,
            ratioPreserved: Math.abs(image.height - image.width / 25) < 0.02,
            above: !!content.querySelector('.attachment-list') && card.bottom <= label.top,
            inside: bubble.left >= 0 && bubble.right <= innerWidth && content.scrollWidth <= content.clientWidth,
            downloads: row.querySelectorAll('a[download]').length,
          };
        });
      });
      for (const row of result) {
        expect(row).toEqual({ compact: true, shallow: true, ratioPreserved: true,
          above: true, inside: true, downloads: 0 });
      }
    } finally {
      await view.cdp('Emulation.clearDeviceMetricsOverride');
    }
  });

  test('image previews open a native dialog and Close returns focus', async () => {
    // Given a preview.
    await evaluate(() => messages.renderAssistantMessage({ content: [imageBlock] }, false, true));
    // When the user opens it.
    await view.click('.attachment-thumbnail');
    const opened = await evaluate(() => {
      const dialog = document.querySelector('dialog');
      return { modal: dialog.matches(':modal'), images: dialog.querySelectorAll('img').length,
        download: !!dialog.querySelector('a[download]'), focused: dialog.contains(document.activeElement) };
    });
    expect(opened).toEqual({ modal: true, images: 1, download: true, focused: true });
    await evaluate(() => {
      window.viewerClosed = new Promise(resolve => {
        document.querySelector('dialog').addEventListener('close', resolve, { once: true });
      });
    });
    await view.click('.attachment-viewer button');
    expect(await evaluate(async () => {
      await viewerClosed;
      return { dialogs: document.querySelectorAll('dialog').length, focused: document.activeElement.className };
    })).toEqual({ dialogs: 0, focused: 'attachment-thumbnail' });
  });

  test.each([1000, 390, 320])('mixed image shapes wrap in order and long text stays inside at %ipx', async width => {
    await view.cdp('Emulation.setDeviceMetricsOverride', {
      width, height: 800, deviceScaleFactor: 1, mobile: false,
    });
    try {
      const result = await evaluate(async () => {
        const images = [[800, 500], [400, 800], [40, 24]].map(([width, height], index) => {
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          return { type: 'image', name: `shape-${index}`, mimeType: 'image/png', data: canvas.toDataURL() };
        });
        messages.renderUserMessage({ content: 'Images', images }, true);
        const row = container.querySelector('.message.user');
        const long = messages.renderAssistantMessage({
          content: [{ type: 'text', text: 'Long text should wrap inside the message. '.repeat(30) }, images[0]],
        }, false, true);
        await Promise.all([...container.querySelectorAll('img')].map(image => image.decode()));
        const list = row.querySelector('.attachment-list');
        const cards = [...list.querySelectorAll('button')].map(card => card.getBoundingClientRect());
        return {
          order: [...list.querySelectorAll('img')].map(image => image.alt),
          wrapped: cards[1].top > cards[0].top,
          natural: [...list.querySelectorAll('img')].every(image => {
            const rect = image.getBoundingClientRect();
            return Math.abs(rect.height - rect.width * image.naturalHeight / image.naturalWidth) < 0.02 &&
              rect.width <= image.naturalWidth && rect.height <= image.naturalHeight;
          }),
          contained: [row, long].every(row => {
            const content = row.querySelector('.message-content');
            const rect = content.getBoundingClientRect();
            return rect.left >= 0 && rect.right <= innerWidth && content.scrollWidth <= content.clientWidth;
          }),
        };
      });
      expect(result.order).toEqual(['shape-0', 'shape-1', 'shape-2']);
      expect(result.wrapped).toBe(width !== 1000);
      expect(result.natural).toBe(true);
      expect(result.contained).toBe(true);
    } finally {
      await view.cdp('Emulation.clearDeviceMetricsOverride');
    }
  });

  test('local markdown images and structured file blocks use the selected session API', async () => {
    // Given local image markdown and a structured file.
    const result = await evaluate(() => {
      const row = messages.renderAssistantMessage({ content: [
        { type: 'text', text: '![plot](./output/plot_one.png)' },
        { type: 'file', path: './output/report.pdf', name: 'Report' },
      ] }, false, true);
      // When attachments are rendered.
      const image = row.querySelector('img');
      const file = row.querySelector('.attachment-file button');
      // Then the file is actionable without a chat download control.
      return { image: new URL(image.src).searchParams.get('path'),
        file: file.textContent,
        downloads: row.querySelectorAll('a[download]').length };
    });
    expect(result).toEqual({ image: './output/plot_one.png', file: 'Report', downloads: 0 });
  });

  test('mixed images and files keep their source order above the text', async () => {
    const result = await evaluate(async () => {
      messages.renderUserMessage({ content: 'Question below the images', attachments: [
        { ...imageBlock, name: 'first' },
        { type: 'file', path: './notes.txt', name: 'notes' },
        { ...imageBlock, name: 'last' },
      ] }, true);
      const content = container.querySelector('.message-content');
      const list = content.querySelector('.attachment-list');
      const range = document.createRange();
      range.selectNode([...content.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim()));
      const rects = [...list.children].map(node => node.getBoundingClientRect());
      return {
        first: content.firstElementChild === list,
        order: [...list.children].map(node => node.querySelector('img')?.alt || node.textContent),
        vertical: rects.every((rect, index) => index === 0 || rect.top >= rects[index - 1].bottom),
        textBelow: range.getBoundingClientRect().top >= list.getBoundingClientRect().bottom,
        downloads: container.querySelectorAll('a[download]').length,
      };
    });
    expect(result).toEqual({ first: true, order: ['first', 'notes', 'last'],
      vertical: true, textBelow: true, downloads: 0 });
  });

  test.each([1000, 390, 320])('landscape and portrait cards wrap without cropping at %ipx', async width => {
    await view.cdp('Emulation.setDeviceMetricsOverride', {
      width, height: 800, deviceScaleFactor: 1, mobile: false,
    });
    try {
      const result = await evaluate(async () => {
        const images = [[1200, 800], [700, 1000], [900, 900], [32, 24]].map(([width, height], i) => {
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          return { type: 'image', name: `image-${i}`, mimeType: 'image/png', data: canvas.toDataURL() };
        });
        messages.renderUserMessage({ content: 'Text after cards', attachments: images }, true);
        await Promise.all([...container.querySelectorAll('img')].map(image => image.decode()));
        const list = container.querySelector('.attachment-list');
        const cards = [...list.querySelectorAll('button')];
        const rects = cards.map(card => card.getBoundingClientRect());
        const content = list.parentElement;
        const range = document.createRange();
        range.selectNode([...content.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim()));
        return {
          order: cards.map(card => card.querySelector('img').alt),
          firstRow: rects[0].top === rects[1].top,
          wrapped: rects[3].top > rects[0].top,
          textBelow: range.getBoundingClientRect().top >= list.getBoundingClientRect().bottom,
          inside: rects.every(rect => rect.left >= 0 && rect.right <= innerWidth),
          contained: cards.every(card => {
            const image = card.querySelector('img');
            const style = getComputedStyle(image);
            return style.objectFit === 'contain' && image.naturalWidth > 0 &&
              image.clientWidth <= card.clientWidth && image.clientHeight <= card.clientHeight;
          }),
        };
      });
      expect(result).toEqual({ order: ['image-0', 'image-1', 'image-2', 'image-3'],
        firstRow: width === 1000, wrapped: width !== 1000, textBelow: true, inside: true, contained: true });
    } finally {
      await view.cdp('Emulation.clearDeviceMetricsOverride');
    }
  });

  test('composer images stay compact, natural and wrapping with visible Remove', async () => {
    const result = await evaluate(async () => {
      const previews = document.createElement('div');
      previews.className = 'image-previews';
      previews.style.width = '280px';
      for (const [width, height] of [[1600, 64], [400, 800], [40, 24]]) {
        const card = document.createElement('div');
        card.className = 'image-preview';
        const image = document.createElement('img');
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        image.src = canvas.toDataURL();
        const remove = document.createElement('button');
        remove.className = 'image-preview-remove';
        remove.setAttribute('aria-label', 'Remove');
        remove.addEventListener('click', () => card.remove());
        card.append(image, remove);
        previews.appendChild(card);
      }
      document.body.appendChild(previews);
      await Promise.all([...previews.querySelectorAll('img')].map(image => image.decode()));
      const cards = [...previews.children].map(card => card.getBoundingClientRect());
      const remove = previews.querySelector('button');
      const style = getComputedStyle(remove);
      const result = {
        compact: cards.every(card => card.height === 80),
        natural: [...previews.querySelectorAll('img')].every(image => {
          const rect = image.getBoundingClientRect();
          return rect.width <= image.naturalWidth && rect.height <= image.naturalHeight
            && Math.abs(rect.width - rect.height * image.naturalWidth / image.naturalHeight) < 1;
        }),
        wraps: cards[2].top > cards[0].top,
        fits: previews.scrollWidth <= previews.clientWidth,
        contain: getComputedStyle(previews.querySelector('img')).objectFit,
        removeVisible: style.opacity === '1' && remove.offsetWidth >= 44 && remove.offsetHeight >= 44,
        smallBacking: getComputedStyle(remove, '::before').width === '20px',
      };
      remove.click();
      return { ...result, remaining: previews.children.length };
    });
    expect(result).toEqual({ compact: true, natural: true, wraps: true, fits: true, contain: 'contain',
      removeVisible: true, smallBacking: true, remaining: 2 });
  });

  test('text files show their contents as text and expose downloads only in the viewer', async () => {
    await evaluate(() => messages.renderAssistantMessage({ content: [
      { type: 'file', path: './notes.txt', name: 'Notes' },
    ] }, false, true));
    await view.click('.attachment-file button');
    const result = await evaluate(async () => {
      await waitForAttachment('.attachment-text-preview');
      const dialog = document.querySelector('.attachment-viewer');
      return { text: dialog.querySelector('pre').textContent, scripts: dialog.querySelectorAll('script').length,
        executed: window.fileExecuted === true, details: !!dialog.querySelector('.attachment-file-details'),
        download: new URL(dialog.querySelector('a[download]').href).searchParams.get('download'),
        chatDownloads: container.querySelectorAll('a[download]').length };
    });
    expect(result).toEqual({ text: '<script>window.fileExecuted = true</script>\nPreview text.',
      scripts: 0, executed: false, details: true, download: '1', chatDownloads: 0 });
    expect(requests.map(request => request.method)).toEqual(['HEAD', 'GET']);
  });

  test.each(['./archive.zip', './active.html', './large.txt'])('%s shows details without loading unsupported content', async path => {
    await view.evaluate(`messages.renderAssistantMessage({content:[{type:'file',path:${JSON.stringify(path)}}]},false,true)`);
    await view.click('.attachment-file button');
    const result = await evaluate(async () => {
      await waitForAttachment('.attachment-file-details');
      const dialog = document.querySelector('.attachment-viewer');
      return { details: !!dialog.querySelector('.attachment-file-details'), download: !!dialog.querySelector('a[download]'),
        preview: !!dialog.querySelector('pre, iframe, img'), visibleStatus: !dialog.querySelector('[role="status"]').hidden };
    });
    expect(result).toEqual({ details: true, download: true, preview: false, visibleStatus: true });
    expect(requests.map(request => request.method)).toEqual(['HEAD']);
  });

  test('PDF files use the local preview URL inside the viewer', async () => {
    await evaluate(() => messages.renderAssistantMessage({ content: [{ type: 'file', path: './report.pdf' }] }, false, true));
    await view.click('.attachment-file button');
    const result = await evaluate(async () => {
      await waitForAttachment('.attachment-document');
      const frame = document.querySelector('.attachment-document');
      return { path: new URL(frame.src).searchParams.get('path'), title: frame.title,
        download: !!document.querySelector('.attachment-viewer a[download]') };
    });
    expect(result).toEqual({ path: './report.pdf', title: 'report.pdf', download: true });
  });

  test('missing files keep an announced error and the explicit download action', async () => {
    await evaluate(() => messages.renderAssistantMessage({ content: [{ type: 'file', path: './missing.txt' }] }, false, true));
    await view.click('.attachment-file button');
    expect(await evaluate(async () => {
      await waitForAttachment('.attachment-viewer [role="alert"]');
      return { download: !!document.querySelector('.attachment-viewer a[download]'),
        preview: !!document.querySelector('.attachment-viewer pre, .attachment-document') };
    })).toEqual({ download: true, preview: false });
  });

  test('closing a file viewer during metadata loading does not reopen it', async () => {
    const started = Promise.withResolvers();
    slowStarted = started.resolve;
    await evaluate(() => messages.renderAssistantMessage({ content: [{ type: 'file', path: './slow.txt' }] }, false, true));
    await view.click('.attachment-file button');
    await started.promise;
    await evaluate(() => {
      window.fileViewerClosed = new Promise(resolve => {
        document.querySelector('.attachment-viewer').addEventListener('close', resolve, { once: true });
      });
    });
    await view.click('.attachment-viewer button');
    expect(await evaluate(async () => {
      await fileViewerClosed;
      return { dialogs: document.querySelectorAll('.attachment-viewer').length,
        focus: document.activeElement.closest('.attachment-file') !== null };
    })).toEqual({ dialogs: 0, focus: true });
    releaseSlow();
    slowStarted = undefined;
  });

  test('Escape closes the image viewer without reaching chat keyboard shortcuts', async () => {
    // Given an open image viewer and the ordinary chat keyboard handler.
    await evaluate(() => {
      messages.renderAssistantMessage({ content: [imageBlock] }, false, true);
      window.chatEscapeCount = 0;
      document.addEventListener('keydown', event => {
        if (event.key === 'Escape') chatEscapeCount++;
      });
    });
    await view.click('.attachment-thumbnail');
    await evaluate(() => {
      window.viewerClosed = new Promise(resolve => {
        document.querySelector('dialog').addEventListener('close', resolve, { once: true });
      });
    });
    // When Escape is pressed through the real browser input channel.
    await view.cdp('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
    });
    // Then the viewer closes without aborting chat.
    expect(await evaluate(async () => {
      await viewerClosed;
      return { closed: !document.querySelector('dialog'), chatEscapeCount };
    })).toEqual({ closed: true, chatEscapeCount: 0 });
  });

  test('external URLs stay external while unsafe schemes and network paths are rejected', async () => {
    // Given mixed local and external paths.
    const result = await evaluate(() => {
      messages.renderAssistantMessage({ content: '[web](https://example.com/my_file.pdf)' }, false, true);
      // When paths are classified.
      return {
        href: container.querySelector('a').getAttribute('href'),
        external: fileUrl('https://example.com/image.png', 'one'),
        unsafe: fileUrl('javascript:alert(1)', 'one'),
        network: fileUrl('file://server/share/file.pdf', 'one'),
        unc: fileUrl('\\\\server\\share\\file.pdf', 'one'),
        noSession: fileUrl('./report.pdf', null),
        windows: new URL(fileUrl('file:///C:/work/report.pdf', 'one'), location.origin).searchParams.get('path'),
      };
    });
    expect(result).toEqual({ href: 'https://example.com/my_file.pdf', external: null,
      unsafe: null, network: null, unc: null, noSession: null, windows: 'C:/work/report.pdf' });
  });
});
