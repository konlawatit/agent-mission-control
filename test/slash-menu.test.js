/**
 * The "/" menu's rules: when it shows, in what order, and what Enter does. The rules are a pure
 * block inside public/app.js; this loads exactly that block in a sandbox.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const start = src.indexOf('/* ---------- Slash menu: rules');
const end = src.indexOf('function renderComposer(s)');
assert.ok(start !== -1 && end > start, 'slash menu rules found in app.js');
const sandbox = {};
vm.runInNewContext(
  `${src.slice(start, end)}
   this.slashMatches = slashMatches;
   this.slashEnterAction = slashEnterAction;`,
  sandbox
);
const { slashMatches, slashEnterAction } = sandbox;

const cmd = (name, description = '', group = 'settings') => ({ name, description, group });
const commands = [
  cmd('model', 'เลือกโมเดล'),
  cmd('memory', 'แก้ไฟล์ memory'),
  cmd('compact', 'ย่อบทสนทนา', 'session'),
  cmd('context', 'ดูว่าใช้ context ไปเท่าไร', 'info'),
  cmd('cpt', 'Query the Client Portal DB', 'custom'),
  cmd('acme:deploy', 'Deploy a thing', 'plugin'),
  cmd('review', 'รีวิว pull request', 'prompt'),
];
// The sandbox has its own Array: copy into this realm so deepStrictEqual compares like with like.
const names = (text) => [...(slashMatches(commands, text) || [])].map((c) => c.name);

const tests = {
  'a lone "/" lists every command in the order given'() {
    assert.deepStrictEqual(names('/'), commands.map((c) => c.name));
  },
  'the typed letters filter by name, names that start with them first'() {
    assert.deepStrictEqual(names('/m'), ['model', 'memory', 'compact', 'acme:deploy']);
    assert.deepStrictEqual(names('/mod'), ['model']);
  },
  'a name that starts with the text comes before one that only contains it, then descriptions'() {
    assert.deepStrictEqual(names('/con'), ['context']);
    assert.deepStrictEqual(names('/ex'), ['context']); // contained in "context"
    assert.deepStrictEqual(names('/portal'), ['cpt']); // only in the description
  },
  'a plugin command is found by its own name, after names that start with the text'() {
    assert.deepStrictEqual(names('/deploy'), ['acme:deploy']);
    assert.deepStrictEqual(names('/acme'), ['acme:deploy']);
  },
  'matching ignores case'() {
    assert.deepStrictEqual(names('/MOD'), ['model']);
  },
  'no match: an empty list, not null (the menu closes either way)'() {
    assert.deepStrictEqual(names('/zzz'), []);
  },
  'text that is not a command being looked for gives null'() {
    for (const t of ['', 'hello', 'a /model', '/model high', '/model ', ' /model', '/a\n/b']) {
      assert.strictEqual(slashMatches(commands, t), null, JSON.stringify(t));
    }
  },
  'Enter completes a name that is not finished, and sends one that is'() {
    const model = cmd('model');
    assert.strictEqual(slashEnterAction('/mod', model), 'complete');
    assert.strictEqual(slashEnterAction('/', model), 'complete');
    assert.strictEqual(slashEnterAction('/model', model), 'send');
    assert.strictEqual(slashEnterAction('/model  ', model), 'send');
  },
  'the list is capped'() {
    const many = Array.from({ length: 500 }, (_, i) => cmd(`c${i}`));
    assert.ok(slashMatches(many, '/').length <= 60);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try {
    fn();
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}\n${err.stack}`);
  }
}
if (failed) {
  console.error(`❌ ${failed} slash menu check(s) failed`);
  process.exit(1);
}
console.log('✅ Slash menu checks passed!');
