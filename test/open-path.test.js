/**
 * Which paths may become a `vscode://file/...` link (src/open-path.js). The paths come from chat
 * text, so these are the rules that stand between a steered model reply and the reader's machine.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { resolveOpenTarget, vscodeFileUri, MAX_PATH_LEN } = require('../src/open-path');

// realpath: on Windows os.tmpdir() is the 8.3 short name, and the module answers in long names.
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'amc-open-path-')));
const room = path.join(tmp, 'room');
const deep = path.join(room, 'src');
fs.mkdirSync(deep, { recursive: true });
const inside = path.join(deep, 'server.js');
const spaced = path.join(room, 'my file.ts');
const outside = path.join(tmp, 'shot 1.png');
fs.writeFileSync(inside, 'one\ntwo\n');
fs.writeFileSync(spaced, 'x\n');
fs.writeFileSync(outside, 'png\n');

const open = (file, cwd = room) => resolveOpenTarget({ cwd, file });
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

const tests = {
  'a file inside the room resolves, and says it is inside'() {
    const r = open('src/server.js');
    assert.strictEqual(r.ok, true, r.error);
    assert.ok(same(r.targetPath, inside), r.targetPath);
    assert.strictEqual(r.isFile, true);
    assert.strictEqual(r.inWorkspace, true);
    assert.strictEqual(open('src\\server.js').ok, true, 'backslashes too');
    assert.strictEqual(open('my file.ts').ok, true, 'a space in the name is fine');
  },
  'no file named means the room folder itself'() {
    const r = open('');
    assert.strictEqual(r.ok, true, r.error);
    assert.strictEqual(r.isFile, false);
    assert.ok(same(r.targetPath, room));
    assert.strictEqual(vscodeFileUri(r.targetPath, { isFile: false }).includes(':1:1'), false, 'a folder has no line');
  },
  'a real file outside the room opens, and says it is outside'() {
    const r = open(outside);
    assert.strictEqual(r.ok, true, r.error);
    assert.strictEqual(r.inWorkspace, false);
    assert.ok(same(r.targetPath, outside));
    const up = open('../shot 1.png');
    assert.strictEqual(up.ok, true, 'reached with .. as well');
    assert.strictEqual(up.inWorkspace, false);
  },
  'a path that is not a file on this machine never opens'() {
    const missing = open('src/nope.js');
    assert.strictEqual(missing.ok, false);
    assert.strictEqual(missing.status, 404);
    assert.ok(/[฀-๿]/.test(missing.error), missing.error);
    const dir = open('src');
    assert.strictEqual(dir.status, 403, 'a folder is not a regular file');
    assert.ok(/[฀-๿]/.test(dir.error), dir.error);
  },
  'network and device paths are refused, wherever they appear'() {
    for (const p of [
      '\\\\attacker\\share\\x.txt',
      '//attacker/share/x.txt',
      '\\\\?\\UNC\\attacker\\share\\x.txt',
      '\\\\.\\pipe\\anything',
      '\\\\?\\GLOBALROOT\\Device\\x',
    ]) {
      const r = open(p);
      assert.strictEqual(r.ok, false, `${p} must be refused`);
      assert.strictEqual(r.status, 403, p);
    }
    // A room whose own cwd is a share cannot launder a relative path into one either.
    const r = resolveOpenTarget({ cwd: '\\\\attacker\\share', file: 'x.txt' });
    assert.strictEqual(r.status, 403);
  },
  'the \\\\?\\ long-path prefix is the same local file'() {
    const r = open(`\\\\?\\${inside}`);
    assert.strictEqual(r.ok, true, r.error);
    assert.ok(same(r.targetPath, inside));
  },
  'a relative path needs a room; an absolute one does not'() {
    const r = resolveOpenTarget({ cwd: '', file: 'src/server.js' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.status, 400);
    assert.ok(/relative/.test(r.error), r.error);
    assert.strictEqual(resolveOpenTarget({ cwd: '', file: inside }).ok, true, 'an absolute path stands alone');
    assert.strictEqual(resolveOpenTarget({ cwd: '', file: '' }).status, 404, 'nothing to open at all');
  },
  'junk is refused before it reaches the disk'() {
    assert.strictEqual(open('src/serv\u0000er.js').status, 400, 'a NUL byte');
    assert.strictEqual(open('src/ser\ver.js'.replace('\v', '\u0007')).status, 400, 'a control character');
    assert.strictEqual(open('a/'.repeat(MAX_PATH_LEN)).status, 400, 'absurdly long');
    const notAString = resolveOpenTarget({ cwd: room, file: 42 });
    assert.strictEqual(notAString.isFile, false, 'a non-string names no file, so the room folder opens');
  },
  'a symlink is judged by where it really points'() {
    const link = path.join(room, 'link.js');
    try {
      fs.symlinkSync(outside, link, 'file');
    } catch {
      return; // Windows without developer mode: nothing to check.
    }
    const r = open('link.js');
    assert.strictEqual(r.ok, true, r.error);
    assert.ok(same(r.targetPath, outside), 'the link resolves to its target, not to itself');
    assert.strictEqual(r.inWorkspace, false, 'and the target is outside the room');
  },
  'the URI percent-encodes each segment and keeps the drive letter'() {
    const uri = vscodeFileUri('C:\\repo one\\src\\a b.js', { line: 12, column: 3 });
    assert.strictEqual(uri, 'vscode://file/C:/repo%20one/src/a%20b.js:12:3');
    assert.strictEqual(vscodeFileUri('C:\\x\\a.js', {}), 'vscode://file/C:/x/a.js:1:1', 'line 1 by default');
    assert.strictEqual(vscodeFileUri('C:\\x\\a.js', { line: -4, column: 0 }), 'vscode://file/C:/x/a.js:1:1', 'clamped');
    assert.strictEqual(vscodeFileUri('C:\\x\\a.js', { line: 1e12 }), 'vscode://file/C:/x/a.js:1000000:1', 'clamped');
    assert.strictEqual(vscodeFileUri('C:\\x\\a#b.js', { line: 2 }), 'vscode://file/C:/x/a%23b.js:2:1', '# cannot start a fragment');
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
fs.rmSync(tmp, { recursive: true, force: true });
if (failed) {
  console.error(`❌ open-path checks failed: ${failed}`);
  process.exitCode = 1;
} else {
  console.log('✅ open-path checks passed!');
}
