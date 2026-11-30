/**
 * Which words in a chat message become a clickable file path, and — just as important — which
 * ones are left exactly as they were. The rules are pure blocks inside public/app.js; this loads
 * exactly those blocks in a sandbox, so the test and the page cannot drift apart.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
function block(from, to) {
  const start = src.indexOf(from);
  const end = src.indexOf(to, start + 1);
  assert.ok(start !== -1 && end > start, `${from} found in app.js`);
  return src.slice(start, end);
}
const sandbox = {};
vm.runInNewContext(
  `${block('function escapeHtml(str) {', '/** Runs a whitelisted action')}
   ${block('/* ---------- File paths in chat: rules', 'const USER_MARK')}
   this.escapeHtml = escapeHtml;
   this.parseFileRef = parseFileRef;
   this.fileRefFor = fileRefFor;
   this.formatInline = formatInline;`,
  sandbox
);
const { escapeHtml, parseFileRef, fileRefFor, formatInline } = sandbox;

const ROOM = { sessionId: 'room-1' };
const NO_ROOM = { sessionId: null };
const md = (text, ctx = ROOM) => formatInline(escapeHtml(text), ctx);
const buttons = (html) => [...html.matchAll(/data-args="([^"]*)"/g)].map((m) => JSON.parse(m[1].replace(/&quot;/g, '"')));
/** The words a reader actually sees, with the markup taken back off. */
const plain = (html) =>
  html
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

const tests = {
  'the shapes Claude writes a path in'() {
    const cases = [
      ['src/server.js:946', 'src/server.js', 946, 0],
      ['public/app.js:4120:7', 'public/app.js', 4120, 7],
      ['src\\server.js', 'src\\server.js', 0, 0],
      ['./src/a.js', './src/a.js', 0, 0],
      ['../shared/a.js', '../shared/a.js', 0, 0],
      ['.claude/settings.json', '.claude/settings.json', 0, 0],
      ['src/server.js#L10', 'src/server.js', 10, 0],
      ['C:\\Users\\me\\scratchpad\\shots\\1-board.png', 'C:\\Users\\me\\scratchpad\\shots\\1-board.png', 0, 0],
      ['C:\\Users\\me\\.agent-mission-control\\gora-cards\\CPT-1.md', 'C:\\Users\\me\\.agent-mission-control\\gora-cards\\CPT-1.md', 0, 0],
      ['C:/Users/me/a.md:3', 'C:/Users/me/a.md', 3, 0],
      ['/home/me/x/a.js', '/home/me/x/a.js', 0, 0],
      ['app.js:120', 'app.js', 120, 0], // a line number is enough to tell a file from a word
    ];
    for (const [token, p, line, col] of cases) {
      const ref = parseFileRef(token);
      assert.ok(ref, `${token} is a path`);
      assert.strictEqual(ref.path, p, token);
      assert.strictEqual(ref.line, line, token);
      assert.strictEqual(ref.col, col, token);
      assert.strictEqual(ref.head + ref.text + ref.tail, token, 'nothing of the token is lost');
    }
  },
  'what is not a path'() {
    for (const token of [
      'Next.js', 'Node.js', 'app.js', 'package.json', // a bare name is a word as often as a file
      '1.2.3', 'v5.5', '2/3', 'และ/หรือ',
      'example.com/a/b.js', 'www.example.com/x.js', 'cdn.jsdelivr.net/npm/react.js',
      'https://example.com/a/b.js', 'vscode://file/C:/x/a.js',
      '/api/session/open-vscode', 'src/', 'src/node_modules',
      '\\\\server\\share\\x.js', '//server/share/x.js', // UNC never opens
      'C:\\x\\a.exe:not-a-line', 'a:b/c.js', '...', '',
    ]) {
      assert.strictEqual(parseFileRef(token), null, `${token} must stay plain text`);
    }
  },
  'prose punctuation is trimmed back off, not swallowed'() {
    const stop = parseFileRef('src/app.js.');
    assert.strictEqual(stop.path, 'src/app.js');
    assert.strictEqual(stop.tail, '.');
    const colon = parseFileRef('src/app.js:');
    assert.strictEqual(colon.path, 'src/app.js');
    assert.strictEqual(colon.tail, ':');
    const ell = parseFileRef('...src/app.js');
    assert.strictEqual(ell.head, '...');
    assert.strictEqual(ell.path, 'src/app.js');
  },
  'a relative path needs a room; an absolute one speaks for itself'() {
    assert.ok(fileRefFor('src/a.js', ROOM), 'inside a room it resolves against its folder');
    assert.strictEqual(fileRefFor('src/a.js', NO_ROOM), null, 'with no room it stays text');
    assert.ok(fileRefFor('C:\\x\\a.js', NO_ROOM), 'a full path needs no room');
    assert.strictEqual(fileRefFor('C:\\x\\a.js', null), null, 'no context at all: nothing links');
  },
  'a path in a sentence becomes one button, and the sentence still reads the same'() {
    const line = 'แก้ที่ src/server.js:946 แล้วดู public/app.js:4120:7 ด้วย';
    const html = md(line);
    assert.strictEqual(plain(html), line, 'not a character of the text changed');
    assert.deepStrictEqual(buttons(html), [
      ['room-1', 'src/server.js', 946, 1],
      ['room-1', 'public/app.js', 4120, 7],
    ]);
    assert.ok(html.includes('<button type="button" class="md-path"'), html);
    assert.ok(html.includes('data-act="openInVsCode"'), html);
  },
  'a Windows path survives being put in an attribute'() {
    const p = 'C:\\Users\\me\\scratchpad\\shots\\1-board.png';
    const html = md(`ดู ${p} นะ`);
    assert.deepStrictEqual(buttons(html), [['room-1', p, 1, 1]]);
    assert.strictEqual(plain(html), `ดู ${p} นะ`);
  },
  'links and code fences keep what they had'() {
    const url = 'https://example.com/a/b.js';
    const html = md(`ดู ${url} กับ [ตัวอย่าง](${url})`);
    assert.strictEqual(buttons(html).length, 0, 'a URL never becomes a file');
    assert.strictEqual((html.match(/class="md-link"/g) || []).length, 2);
    assert.ok(html.includes(`href="${url}"`), html);
    const raw = md('ค่า &lt;a href="x"&gt; กับ src/a.js');
    assert.strictEqual(buttons(raw).length, 1, 'entities are walls, not path characters');
  },
  'a code span that is nothing but a path is clickable; anything else is still code'() {
    const one = md('ที่ `C:\\Program Files\\app\\run.ps1` ครับ');
    assert.deepStrictEqual(buttons(one), [['room-1', 'C:\\Program Files\\app\\run.ps1', 1, 1]]);
    assert.ok(one.includes('class="md-inline-code"'), 'it still looks like code');
    for (const span of ['`npm test`', '`git diff -- src/a.js`', '`/api/session/open-vscode`', '`Next.js`']) {
      const html = md(`ลอง ${span} ดู`);
      assert.strictEqual(buttons(html).length, 0, `${span} is not a path`);
      assert.ok(html.includes('md-inline-code'), span);
    }
  },
  'a markdown link to a file on this machine opens it'() {
    const html = md('[server.js](src/server.js#L10) อยู่ตรงนั้น');
    assert.deepStrictEqual(buttons(html), [['room-1', 'src/server.js', 10, 1]]);
    assert.strictEqual(plain(html), 'server.js อยู่ตรงนั้น');
    assert.strictEqual(buttons(md('[ทั่วไป](ไม่ใช่ path)')).length, 0);
  },
  'outside a room chat (a card, a TL;DR) nothing becomes a button'() {
    // Those places draw inside a card that is itself a button, where a nested one would not work.
    const lines = [
      ['แก้ที่ src/server.js:946 นะ', 'แก้ที่ src/server.js:946 นะ'],
      ['ดู `app.js` กับ **ตัวหนา** และ https://example.com/a.js', 'ดู app.js กับ ตัวหนา และ https://example.com/a.js'],
      ['[ลิงก์](https://example.com) กับ [ไฟล์](src/a.js)', 'ลิงก์ กับ [ไฟล์](src/a.js)'],
      ['ดู C:\\x\\a.js', 'ดู C:\\x\\a.js'],
    ];
    for (const [line, reads] of lines) {
      const before = formatInline(escapeHtml(line));
      assert.strictEqual(before.includes('md-path'), false, `no buttons outside a chat: ${line}`);
      assert.strictEqual(plain(before), reads, line);
    }
  },
  'bold, headings and tables still read the same with paths in them'() {
    const html = md('**ดู src/a.js** และ *src/b.js*');
    assert.strictEqual(buttons(html).length, 2);
    assert.ok(html.includes('<strong class="md-bold">'), html);
    assert.strictEqual(plain(html), '**ดู src/a.js** และ *src/b.js*'.replace(/\*\*/g, ''));
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try {
    fn();
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${name}\n${err.stack}`);
  }
}
if (failed) {
  console.error(`❌ chat file link checks failed: ${failed}`);
  process.exitCode = 1;
} else {
  console.log('✅ chat file link checks passed!');
}
