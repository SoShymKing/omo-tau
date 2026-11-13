// Consume one indentation-owned list; render item blocks in the caller's context.
export function renderList(lines, index, renderBlocks) {
  const marker = /^([ \t]*)(?:(\d+)\.|([*+-]))[ \t]+(.+)$/;
  const first = lines[index].match(marker);
  if (!first) return null;
  const indent = first[1].length;
  const ordered = first[2] !== undefined;
  const tag = ordered ? 'ol' : 'ul';
  const taskList = !ordered && /^\[([ xX])\]\s+/.test(first[4]);
  const start = ordered && Number(first[2]) !== 1 ? ` start="${Number(first[2])}"` : '';
  let html = `<${tag}${start}${taskList ? ' class="task-list"' : ''}>`;
  let cursor = index;
  while (cursor < lines.length) {
    const item = lines[cursor].match(marker);
    if (!item || item[1].length !== indent || (item[2] !== undefined) !== ordered) break;
    const width = item[0].length - item[4].length;
    const task = !ordered && item[4].match(/^\[([ xX])\]\s+(.+)$/);
    const body = [task ? task[2] : item[4]];
    cursor++;
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (!line.trim()) {
        let next = cursor + 1;
        while (next < lines.length && !lines[next].trim()) next++;
        const sibling = lines[next]?.match(marker);
        const continuation = next < lines.length && /^[ \t]*/.exec(lines[next])[0].length >= width;
        if (sibling && sibling[1].length === indent && (sibling[2] !== undefined) === ordered) {
          cursor = next;
          break;
        }
        if (!continuation) break;
        body.push('');
        cursor++;
        continue;
      }
      if (/^[ \t]*/.exec(line)[0].length < width) break;
      body.push(line.slice(width));
      cursor++;
    }
    let content = renderBlocks(body);
    // Tight single-line items keep block wrappers directly beneath li.
    if (body.length === 1) content = content.replace(/^<p>([\s\S]*)<\/p>$/, '$1');
    html += task
      ? `<li class="task-list-item"><input type="checkbox" disabled ${task[1] !== ' ' ? 'checked' : ''}> ${content}</li>`
      : `<li>${content}</li>`;
  }
  return { html: html + `</${tag}>`, next: cursor };
}
