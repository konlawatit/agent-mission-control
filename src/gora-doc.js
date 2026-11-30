/**
 * Gora stores descriptions and comments as ProseMirror documents (a JSON string). This turns one
 * into Markdown-like text (for prompts) or escaped HTML (for the dashboard), and turns the Markdown
 * a person confirmed into a ProseMirror document (for posting a comment). Pure, no I/O.
 */

/** A ProseMirror doc object from a value Gora sent: a JSON string, an object, or null. */
function parseDoc(value) {
  if (value && typeof value === 'object') return value.type === 'doc' ? value : null;
  if (typeof value !== 'string' || !value.trimStart().startsWith('{')) return null;
  try {
    const doc = JSON.parse(value);
    return doc && doc.type === 'doc' ? doc : null;
  } catch {
    return null;
  }
}

// Outermost first: a link around bold around code reads [**`x`**](href).
const MARK_WRAP = {
  code: (t) => `\`${t}\``,
  em: (t) => `_${t}_`,
  strong: (t) => `**${t}**`,
};

function inlineText(nodes) {
  return (nodes || []).map(inlineNode).join('');
}

const attr = (node, name) => (node && node.attrs && typeof node.attrs[name] === 'string' ? node.attrs[name] : '');

function inlineNode(node) {
  if (!node) return '';
  if (node.type === 'hard_break') return '\n';
  if (node.type === 'image') return '[image]';
  if (node.type === 'media') return `[ไฟล์แนบ: ${attr(node, 'fileName') || 'ไม่มีชื่อ'}]`;
  if (node.type === 'mention') return `@${attr(node, 'text').replace(/^@/, '')}`;
  if (node.type !== 'text') return inlineText(node.content);
  const marks = Array.isArray(node.marks) ? node.marks : [];
  let text = String(node.text || '');
  for (const type of ['code', 'em', 'strong']) {
    if (marks.some((m) => m && m.type === type)) text = MARK_WRAP[type](text);
  }
  const link = marks.find((m) => m && m.type === 'link' && m.attrs && m.attrs.href);
  if (!link) return text;
  return text === link.attrs.href ? text : `[${text}](${link.attrs.href})`;
}

function indent(text, pad) {
  return text
    .split('\n')
    .map((line) => (line ? pad + line : line))
    .join('\n');
}

function listText(node, ordered) {
  let n = ordered && Number.isInteger(node.attrs && node.attrs.order) ? node.attrs.order : 1;
  return (node.content || [])
    .map((item) => {
      const marker = ordered ? `${n++}. ` : '- ';
      const body = (item.content || []).map(blockText).filter(Boolean).join('\n');
      const [first = '', ...rest] = body.split('\n');
      return [marker + first, ...rest.map((line) => (line ? ' '.repeat(marker.length) + line : line))].join('\n');
    })
    .join('\n');
}

function blockText(node) {
  if (!node) return '';
  switch (node.type) {
    case 'paragraph':
      return inlineText(node.content);
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(node.attrs && node.attrs.level) || 1));
      return `${'#'.repeat(level)} ${inlineText(node.content)}`;
    }
    case 'bullet_list':
      return listText(node, false);
    case 'ordered_list':
      return listText(node, true);
    case 'code_block': {
      const lang = (node.attrs && node.attrs.language) || '';
      return `\`\`\`${lang}\n${inlineText(node.content)}\n\`\`\``;
    }
    case 'blockquote':
      return indent((node.content || []).map(blockText).filter(Boolean).join('\n'), '> ');
    case 'horizontal_rule':
      return '---';
    case 'table':
      return (node.content || []).map(blockText).join('\n');
    case 'table_row':
      return `| ${(node.content || []).map(blockText).join(' | ')} |`;
    case 'table_header':
    case 'table_cell':
      return (node.content || []).map(blockText).filter(Boolean).join(' ').replace(/\n/g, ' ');
    case 'image':
    case 'media':
    case 'mention':
    case 'hard_break':
    case 'text':
      return inlineNode(node);
    default:
      // A node this does not know: its text still counts.
      return Array.isArray(node.content) ? (node.content || []).map(blockText).filter(Boolean).join('\n') : '';
  }
}

/**
 * Readable text for a description or a comment body: a ProseMirror doc (object or JSON string)
 * as Markdown-like text, a plain string as it is, anything else as ''.
 */
function docToText(value) {
  const doc = parseDoc(value);
  if (!doc) return typeof value === 'string' ? value.trim() : '';
  return (doc.content || [])
    .map(blockText)
    .filter((t) => t.trim())
    .join('\n\n')
    .trim();
}

// ---------- ProseMirror to HTML ----------
// Gora's own nodes become the same elements Gora draws (real tables, lists, quotes), so a comment
// reads as it does on the card. Every text is escaped; a link keeps only an http(s) or mailto href.

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function safeHref(href) {
  const h = typeof href === 'string' ? href.trim() : '';
  return /^(https?:\/\/|mailto:)/i.test(h) ? h : '';
}

// Innermost first: code inside bold inside a link reads <a><strong><code>.
const MARK_TAGS = [
  ['code', '<code>', '</code>'],
  ['em', '<em>', '</em>'],
  ['strong', '<strong>', '</strong>'],
];

function inlineHtml(nodes) {
  return (nodes || []).map(inlineNodeHtml).join('');
}

function inlineNodeHtml(node) {
  if (!node) return '';
  switch (node.type) {
    case 'hard_break':
      return '<br>';
    case 'mention':
      return `<span class="gd-mention">@${escapeHtml(attr(node, 'text').replace(/^@/, ''))}</span>`;
    case 'image':
    case 'media':
      return `<span class="gd-file">ไฟล์แนบ: ${escapeHtml(attr(node, 'fileName') || attr(node, 'alt') || 'ไม่มีชื่อ')}</span>`;
    case 'text': {
      const marks = Array.isArray(node.marks) ? node.marks.filter(Boolean) : [];
      let html = escapeHtml(node.text || '');
      for (const [type, open, close] of MARK_TAGS) if (marks.some((m) => m.type === type)) html = open + html + close;
      const link = marks.find((m) => m.type === 'link');
      const href = link ? safeHref(link.attrs && link.attrs.href) : '';
      return href ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${html}</a>` : html;
    }
    default:
      return inlineHtml(node.content);
  }
}

/** A table cell's spans, only when they are small whole numbers. */
function spanAttrs(node) {
  const out = [];
  for (const name of ['colspan', 'rowspan']) {
    const n = Number(node.attrs && node.attrs[name]);
    if (Number.isInteger(n) && n > 1 && n <= 50) out.push(` ${name}="${n}"`);
  }
  return out.join('');
}

function blocksHtml(nodes) {
  return (nodes || []).map(blockHtml).join('');
}

function blockHtml(node) {
  if (!node) return '';
  switch (node.type) {
    case 'paragraph': {
      const html = inlineHtml(node.content);
      return html ? `<p>${html}</p>` : '';
    }
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(node.attrs && node.attrs.level) || 1));
      return `<h${level}>${inlineHtml(node.content)}</h${level}>`;
    }
    case 'bullet_list':
      return `<ul>${blocksHtml(node.content)}</ul>`;
    case 'ordered_list': {
      const start = Number(node.attrs && node.attrs.order);
      return `<ol${Number.isInteger(start) && start !== 1 && start >= 0 ? ` start="${start}"` : ''}>${blocksHtml(node.content)}</ol>`;
    }
    case 'list_item':
      return `<li>${blocksHtml(node.content)}</li>`;
    case 'code_block':
      return `<pre><code>${escapeHtml((node.content || []).map((n) => (n && n.text) || '').join(''))}</code></pre>`;
    case 'blockquote':
      return `<blockquote>${blocksHtml(node.content)}</blockquote>`;
    case 'horizontal_rule':
      return '<hr>';
    case 'table':
      return `<div class="gd-table"><table>${blocksHtml(node.content)}</table></div>`;
    case 'table_row':
      return `<tr>${blocksHtml(node.content)}</tr>`;
    case 'table_header':
      return `<th${spanAttrs(node)}>${blocksHtml(node.content)}</th>`;
    case 'table_cell':
      return `<td${spanAttrs(node)}>${blocksHtml(node.content)}</td>`;
    case 'image':
    case 'media':
      return `<p>${inlineNodeHtml(node)}</p>`;
    case 'text':
    case 'hard_break':
    case 'mention':
      return inlineNodeHtml(node);
    default:
      // A node this does not know: its content still shows.
      return blocksHtml(node.content);
  }
}

/** HTML for a ProseMirror doc (object or JSON string); null when the value is not a doc. */
function docToHtml(value) {
  const doc = parseDoc(value);
  return doc ? blocksHtml(doc.content) : null;
}

// ---------- Markdown to ProseMirror ----------

const INLINE_RULES = [
  { type: 'code', re: /`([^`\n]+)`/ },
  { type: 'link', re: /\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)/ },
  { type: 'strong', re: /\*\*([^\n]+?)\*\*/ },
  { type: 'url', re: /https?:\/\/[^\s<>()\]]+[^\s<>()\].,;:!?'"]/ },
];

function textNode(text, marks) {
  const node = { type: 'text', text };
  if (marks.length) node.marks = marks.map((m) => ({ ...m }));
  return node;
}

/** Inline Markdown (one line) as ProseMirror text nodes: bold, inline code, links, bare URLs. */
function inlineNodes(text, marks = []) {
  const out = [];
  let rest = text;
  while (rest) {
    let best = null;
    for (const rule of INLINE_RULES) {
      const m = rule.re.exec(rest);
      if (m && (!best || m.index < best.m.index)) best = { rule, m };
    }
    if (!best) {
      out.push(textNode(rest, marks));
      break;
    }
    const { rule, m } = best;
    if (m.index > 0) out.push(textNode(rest.slice(0, m.index), marks));
    if (rule.type === 'code') out.push(textNode(m[1], [...marks, { type: 'code' }]));
    else if (rule.type === 'url') out.push(textNode(m[0], [...marks, { type: 'link', attrs: { href: m[0] } }]));
    else if (rule.type === 'link') out.push(...inlineNodes(m[1], [...marks, { type: 'link', attrs: { href: m[2] } }]));
    else out.push(...inlineNodes(m[1], [...marks, { type: 'strong' }]));
    rest = rest.slice(m.index + m[0].length);
  }
  return out;
}

/** Lines of a paragraph, with a hard break where the person broke the line. */
function paragraph(lines) {
  const content = [];
  lines.forEach((line, i) => {
    if (i > 0) content.push({ type: 'hard_break' });
    content.push(...inlineNodes(line));
  });
  return content.length ? { type: 'paragraph', content } : { type: 'paragraph' };
}

const LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const FENCE_RE = /^\s*```\s*([\w+#.-]*)\s*$/;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

/** Items as [{ indent, ordered, number, text, children: lines }], from consecutive list lines. */
function parseList(lines, start) {
  const items = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    const m = LIST_RE.exec(line);
    if (m && (!items.length || m[1].length <= items[0].indent)) {
      if (items.length && /\d/.test(m[2]) !== items[0].ordered) break; // another kind of list
      items.push({ indent: m[1].length, ordered: /\d/.test(m[2]), number: parseInt(m[2], 10), text: m[3], children: [] });
      i += 1;
      continue;
    }
    // A blank line between two items of the same list does not end it.
    if (items.length && !line.trim()) {
      const ahead = LIST_RE.exec(lines[i + 1] || '');
      if (ahead && ahead[1].length <= items[0].indent && /\d/.test(ahead[2]) === items[0].ordered) {
        i += 1;
        continue;
      }
      break;
    }
    // Deeper lines (a nested list, or a continuation) belong to the item above.
    if (items.length && line.trim() && /^\s+/.test(line) && line.match(/^\s*/)[0].length > items[0].indent) {
      items[items.length - 1].children.push(line);
      i += 1;
      continue;
    }
    break;
  }
  const first = items[0];
  const list = {
    type: first.ordered ? 'ordered_list' : 'bullet_list',
    content: items.map((item) => {
      const nested = item.children.length ? blocks(dedent(item.children)) : [];
      return { type: 'list_item', content: [paragraph([item.text]), ...nested] };
    }),
  };
  if (first.ordered && first.number !== 1) list.attrs = { order: first.number };
  return { node: list, next: i };
}

function dedent(lines) {
  const pad = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^\s*/)[0].length));
  return lines.map((l) => l.slice(pad));
}

function blocks(lines) {
  const out = [];
  let para = [];
  const flush = () => {
    if (para.length) out.push(paragraph(para));
    para = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = FENCE_RE.exec(line);
    if (fence) {
      flush();
      const code = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i++]);
      i += 1; // the closing fence (or the end)
      const node = { type: 'code_block' };
      if (fence[1]) node.attrs = { language: fence[1] };
      if (code.length && code.join('\n')) node.content = [{ type: 'text', text: code.join('\n') }];
      out.push(node);
      continue;
    }
    if (!line.trim()) {
      flush();
      i += 1;
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      flush();
      out.push({ type: 'heading', attrs: { level: heading[1].length }, content: inlineNodes(heading[2]) });
      i += 1;
      continue;
    }
    if (LIST_RE.test(line)) {
      flush();
      const { node, next } = parseList(lines, i);
      out.push(node);
      i = next;
      continue;
    }
    para.push(line.trim());
    i += 1;
  }
  flush();
  return out;
}

/** A ProseMirror doc object for Markdown text. */
function markdownToDoc(markdown) {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  const content = blocks(lines);
  return { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] };
}

/** What Gora stores as a comment body: the doc as a JSON string. */
function markdownToDocString(markdown) {
  return JSON.stringify(markdownToDoc(markdown));
}

module.exports = { parseDoc, docToText, docToHtml, markdownToDoc, markdownToDocString };
