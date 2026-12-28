import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';

describe('fenced code in the real markdown renderer', () => {
  let server;
  let view;

  beforeAll(() => {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === '/') return new Response('<!doctype html><div id="messages"></div>', {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
        const file = Bun.file(new URL(`../public${pathname}`, import.meta.url));
        return await file.exists() ? new Response(file) : new Response('', { status: 404 });
      },
    });
    view = new Bun.WebView({ width: 1000, height: 800 });
  });

  beforeEach(async () => {
    await view.navigate(server.url.href);
    await view.evaluate(`(async () => {
      const { renderMarkdown } = await import('/markdown.js');
      window.renderMarkdown = renderMarkdown;
    })()`);
  });

  afterAll(async () => {
    if (view) await view.close();
    server?.stop(true);
  });

  const fence = '```js\nconsole.log(1);\n```';

  test('message copy preserves raw Markdown for user, history and finalized streaming messages', async () => {
    const user = '> **질문** [링크](https://example.org)\n\n`a_b`  ';
    const heading = '# 답변 &amp; $x_1$\n';
    const streamed = '1. **첫째**\r\n\r\n2. 둘째\n\n' + fence + '\n';
    const copied = await view.evaluate(`(async () => {
      const { MessageRenderer } = await import('/message-renderer.js');
      const root = document.getElementById('messages');
      const renderer = new MessageRenderer(root, () => {});
      const writes = [];
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true, value: { writeText: async text => writes.push(text) },
      });
      renderer.renderUserMessage({ content: ${JSON.stringify(user)} });
      renderer.renderAssistantMessage({ content: [
        { type: 'text', text: ${JSON.stringify(heading)} },
        { type: 'file', name: 'attachment.txt' },
        { type: 'text', text: ${JSON.stringify(fence)} },
      ] }, false, true);
      const row = renderer.renderAssistantMessage({ content: 'partial' }, true);
      renderer.updateStreamingMessage(row, ${JSON.stringify(streamed)});
      renderer.finalizeStreamingMessage(row);
      for (const button of root.querySelectorAll('.message-copy-btn')) button.click();
      return writes;
    })()`);
    expect(copied).toEqual([user, heading + '\n' + fence, streamed]);
  });

  test('expanded skill commands show and copy only the invocation in live and saved messages', async () => {
    const skill = '<skill name="demo" location="skills/demo/SKILL.md">\nPRIVATE_BODY\n</skill>';
    const legacy = 'The user explicitly invoked the "demo" skill. Follow the instructions in <skill-instruction> as binding for this request, while respecting higher-priority instructions.\n\n'
      + '<skill-instruction name="demo" location="skills/demo/SKILL.md">PRIVATE_BODY</skill-instruction>\n\n<user-request>요청</user-request>';
    const example = `Example: \`${skill}\``;
    const inputs = [`${skill}\n\n**요청**\n다음`, legacy, skill, example, '<skill name="demo">literal</skill>'];
    const result = await view.evaluate(`(async () => {
      const { MessageRenderer } = await import('/message-renderer.js');
      const root = document.getElementById('messages');
      const renderer = new MessageRenderer(root, () => {});
      const copied = [];
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true, value: { writeText: async text => copied.push(text) },
      });
      for (const [i, content] of ${JSON.stringify(inputs)}.entries()) {
        renderer.renderUserMessage({ content }, i !== 0);
        root.lastElementChild.querySelector('.message-copy-btn').click();
      }
      return { copied, shown: [...root.querySelectorAll('.message-content')].slice(0, 3).map(el => el.textContent) };
    })()`);
    expect(result.shown).toEqual(['/skill:demo 요청\n다음', '/skill:demo 요청', '/skill:demo']);
    expect(result.copied).toEqual(['/skill:demo **요청**\n다음', '/skill:demo 요청', '/skill:demo', ...inputs.slice(3)]);
  });

  const cases = [
    ['standalone', fence, 'DIV'],
    ['leading spaces', '  ' + fence, 'DIV'],
    ['trailing spaces', fence + '  ', 'DIV'],
    ['fence indentation', '  ```js\n  console.log(1);\n  ```', 'DIV'],
    ['CRLF and tabs', '\t```js\r\n\tconsole.log(1);\r\n\t```\t', 'DIV'],
    ['quote', '> ```js\n> console.log(1);\n> ```', 'BLOCKQUOTE'],
    ['quote without closing space', '> ```js\n> console.log(1);\n>```', 'BLOCKQUOTE'],
    ['nested quote', '> > ```js\n> > console.log(1);\n> > ```', 'BLOCKQUOTE'],
    ['unordered list', '- ' + fence, 'LI'],
    ['ordered list', '1. ' + fence, 'LI'],
    ['task list', '- [ ] ' + fence, 'LI'],
  ];

  test.each(cases)('restores code in %s', async (_name, content, parent) => {
    // Given a completed fence in a supported block context.
    // When the shipped renderer produces the browser DOM.
    const result = await view.evaluate(`(() => {
      const root = document.getElementById('messages');
      root.innerHTML = renderMarkdown(${JSON.stringify(content)});
      return {
        code: [...root.querySelectorAll('.code-block-wrapper code')].map(node => node.textContent),
        parents: [...root.querySelectorAll('.code-block-wrapper')].map(node => node.parentElement.tagName),
      };
    })()`);
    // Then code contents and the block context both survive restoration.
    expect(result).toEqual({ code: ['console.log(1);'], parents: [parent] });
  });

  test('keeps multiple code blocks in order without formatting their contents', async () => {
    // Given code containing HTML, math and emphasis syntax, followed by quoted code.
    const code = '<b>$x_y$</b>\n  **literal** `inline`';
    const content = '```html\n' + code + '\n```\n\n> ```js\n> second();\n> ```';
    // When both blocks pass through the same markdown render.
    const result = await view.evaluate(`(() => {
      const root = document.getElementById('messages');
      root.innerHTML = renderMarkdown(${JSON.stringify(content)});
      return {
        code: [...root.querySelectorAll('.code-block-wrapper code')].map(node => node.textContent),
        formatted: root.querySelectorAll('code b, code em, code strong, code .math').length,
      };
    })()`);
    // Then the renderer preserves text exactly and does not interpret code as markup.
    expect(result).toEqual({ code: [code, 'second();'], formatted: 0 });
  });

  test.each(['%%CODEBLOCK_0%%', '`%%CODEBLOCK_0%%`'])('keeps literal placeholder text %s', async literal => {
    // Given placeholder-shaped user text beside an actual code block.
    const content = literal + '\n\n' + fence;
    // When the text is rendered together.
    const result = await view.evaluate(`(() => {
      const root = document.getElementById('messages');
      root.innerHTML = renderMarkdown(${JSON.stringify(content)});
      return {
        literal: root.querySelector('p')?.textContent,
        code: [...root.querySelectorAll('.code-block-wrapper code')].map(node => node.textContent),
      };
    })()`);
    // Then literal text cannot impersonate the renderer's internal placeholder.
    expect(result).toEqual({ literal: '%%CODEBLOCK_0%%', code: ['console.log(1);'] });
  });

  test('leaves an unfinished fence readable without creating a code block', async () => {
    // Given a fence that has not received its closing delimiter.
    const content = '```js\nconsole.log(1);';
    // When the partial response is rendered.
    const result = await view.evaluate(`(() => {
      const root = document.getElementById('messages');
      root.innerHTML = renderMarkdown(${JSON.stringify(content)});
      return { blocks: root.querySelectorAll('.code-block-wrapper').length, text: root.textContent };
    })()`);
    // Then text remains available without a fabricated completed block.
    expect(result.blocks).toBe(0);
    expect(result.text).toContain('console.log(1);');
  });

  test('restores indented code when a streamed message is finalized', async () => {
    // Given streamed text containing an indented completed fence.
    // When the real message renderer finalizes that stream.
    const result = await view.evaluate(`(async () => {
      const { MessageRenderer } = await import('/message-renderer.js');
      const root = document.getElementById('messages');
      const renderer = new MessageRenderer(root, () => {});
      const row = renderer.renderAssistantMessage({ content: ${JSON.stringify('  ' + fence)} }, true, true);
      renderer.finalizeStreamingMessage(row);
      return {
        code: [...row.querySelectorAll('.code-block-wrapper code')].map(node => node.textContent),
        streaming: row.querySelector('.message-content').classList.contains('streaming'),
      };
    })()`);
    // Then finalization uses the same code restoration as history rendering.
    expect(result).toEqual({ code: ['console.log(1);'], streaming: false });
  });

  test.each(['\n', '\n\n', '\r\n\r\n'])('keeps numbered descriptions together with separator %j', async separator => {
    const content = [
      '1. **Title one**\n   Description one.',
      '2. **Title two**\n   Description two.',
      '3. **Title three**\n   Description three.',
    ].join(separator) + '\n\nFinal paragraph.\n\n3. Later\n4. Last\n\nEnd.\n\n1. Fresh';
    const result = await view.evaluate(`(() => {
      const root = document.getElementById('messages');
      root.innerHTML = renderMarkdown(${JSON.stringify(content)});
      return {
        lists: [...root.querySelectorAll(':scope > ol')].map(list => ({
          start: list.start,
          items: [...list.children].map(item => item.textContent),
        })),
        prose: [...root.querySelectorAll(':scope > p')].map(node => node.textContent),
        titles: [...root.querySelectorAll('li > p > strong, li > strong')].map(node => node.textContent),
      };
    })()`);
    expect(result).toEqual({
      lists: [
        { start: 1, items: ['Title oneDescription one.', 'Title twoDescription two.', 'Title threeDescription three.'] },
        { start: 3, items: ['Later', 'Last'] },
        { start: 1, items: ['Fresh'] },
      ],
      prose: ['Final paragraph.', 'End.'],
      titles: ['Title one', 'Title two', 'Title three'],
    });
  });

  test.each([['no indent', ''], ['spaces', '  '], ['tabs', '\t']])('restores standalone display math with %s', async (_name, indent) => {
    const content = `${indent}$$\n${indent}x_1 = 2\n${indent}$$`;
    const result = await view.evaluate(`(() => {
      const root = document.getElementById('messages');
      root.innerHTML = renderMarkdown(${JSON.stringify(content)});
      return {
        math: [...root.querySelectorAll(':scope > .math-display')].map(node => node.textContent),
        text: root.textContent,
        formatted: root.querySelectorAll('em').length,
      };
    })()`);
    expect(result).toEqual({ math: ['$$x_1 = 2$$'], text: '$$x_1 = 2$$', formatted: 0 });
  });

  test('keeps child lists and protected blocks inside their numbered item', async () => {
    const content = '1. Parent `a_b` $x_y$\n\n   Description.\n\n   3. Child\n   4. Next\n\n   - Bullet\n   - [x] Done\n\n   ```html\n   <b>$x_y$ **literal**</b>\n   ```\n\n   $$\n   x_y * z\n   $$\n\n   | Name | Value |\n   | --- | --- |\n   | **cell** | `a_b` |\n\n2. Sibling\n\nOutside.';
    const result = await view.evaluate(`(() => {
      const root = document.getElementById('messages');
      root.innerHTML = renderMarkdown(${JSON.stringify(content)});
      const item = root.querySelector('ol > li');
      return {
        siblings: root.querySelector('ol').children.length,
        nested: [...item.querySelectorAll('ol > li, ul > li')].map(node => node.textContent.trim()),
        start: item.querySelector('ol').start,
        checked: item.querySelector('input').checked,
        code: item.querySelector('.code-block-wrapper code').textContent,
        math: item.querySelector('.math-display').textContent,
        cells: [...item.querySelectorAll('td')].map(node => node.textContent),
        inline: item.querySelector('p code').textContent,
        outside: root.querySelector(':scope > p').textContent,
      };
    })()`);
    expect(result).toEqual({
      siblings: 2, nested: ['Child', 'Next', 'Bullet', 'Done'], start: 3, checked: true,
      code: '<b>$x_y$ **literal**</b>', math: '$$x_y * z$$',
      cells: ['cell', 'a_b'], inline: 'a_b', outside: 'Outside.',
    });
  });

  test.each([false, true])('keeps list ownership in message history or finalization (streaming %j)', async streaming => {
    const content = '1. First\n   Detail.\n\n2. Second\n   Detail.\n\nOutside.';
    const result = await view.evaluate(`(async () => {
      const { MessageRenderer } = await import('/message-renderer.js');
      const root = document.getElementById('messages');
      const renderer = new MessageRenderer(root, () => {});
      const row = renderer.renderAssistantMessage({ content: ${JSON.stringify(content)} }, ${streaming}, true);
      if (${streaming}) renderer.finalizeStreamingMessage(row);
      return {
        lists: row.querySelectorAll('ol').length,
        items: [...row.querySelectorAll('ol > li')].map(node => node.textContent),
        outside: row.querySelector('ol').nextElementSibling.textContent,
        streaming: row.querySelector('.message-content').classList.contains('streaming'),
      };
    })()`);
    expect(result).toEqual({ lists: 1, items: ['FirstDetail.', 'SecondDetail.'], outside: 'Outside.', streaming: false });
  });
});
