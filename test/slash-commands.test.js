/**
 * The "/" menu's command list: Claude Code's built-ins, plus the commands and skills this machine
 * (and the room's project) add. Runs against a throwaway HOME, never the real ~/.claude.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-slash-'));
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const { listSlashCommands, BUILTIN_COMMANDS, GROUPS } = require('../src/slash-commands');
const { LOCAL_COMMANDS } = require('../src/transcript-parser');

const proj = path.join(home, 'proj');
write(path.join(home, '.claude', 'commands', 'standup.md'), '---\ndescription: สรุปแบบ standup\n---\nbody');
write(path.join(home, '.claude', 'commands', 'plain.md'), 'no frontmatter at all');
write(
  path.join(home, '.claude', 'skills', 'cpt', 'SKILL.md'),
  '---\nname: cpt\ndescription: >\n  Query the Client Portal DB\n  via the cpt MCP server.\n---\n'
);
write(path.join(home, '.claude', 'skills', 'hidden', 'SKILL.md'), '---\nname: hidden\nuser-invocable: false\ndescription: not for people\n---\n');
write(path.join(proj, '.claude', 'commands', 'ship.md'), '---\ndescription: "Ship it: tag and push"\n---\n');
write(path.join(proj, '.claude', 'commands', 'standup.md'), '---\ndescription: project standup wins\n---\n');
const plug = path.join(home, '.claude', 'plugins', 'cache', 'acme', 'acme', '1.0');
write(path.join(plug, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: Deploy a thing\n---\n');
write(path.join(plug, 'commands', 'lint.md'), '---\ndescription: Lint\n---\n');
write(
  path.join(home, '.claude', 'plugins', 'installed_plugins.json'),
  JSON.stringify({ version: 2, plugins: { 'acme@acme': [{ scope: 'user', installPath: plug }] } })
);

const byName = (list) => new Map(list.map((c) => [c.name, c]));

const tests = {
  'built-ins: every group is known, and local commands are exactly the ones that start no turn'() {
    for (const c of BUILTIN_COMMANDS) {
      assert.ok(GROUPS[c.group], `${c.name} has a known group`);
      assert.strictEqual(
        LOCAL_COMMANDS.has(c.name),
        c.group !== 'prompt',
        `${c.name}: only prompt-type commands start a turn (transcript-parser LOCAL_COMMANDS)`
      );
    }
    assert.strictEqual(new Set(BUILTIN_COMMANDS.map((c) => c.name)).size, BUILTIN_COMMANDS.length, 'no duplicate names');
  },

  'the list holds built-ins, user and project commands, skills and plugin commands'() {
    const m = byName(listSlashCommands(proj, { home }));
    assert.strictEqual(m.get('model').group, 'settings');
    assert.strictEqual(m.get('init').group, 'prompt');
    assert.strictEqual(m.get('ship').group, 'custom');
    assert.strictEqual(m.get('cpt').group, 'custom');
    assert.strictEqual(m.get('acme:deploy').group, 'plugin');
    assert.strictEqual(m.get('acme:lint').group, 'plugin');
    assert.ok(m.has('plain'), 'a command file with no frontmatter still lists');
  },

  'descriptions: quoted and folded YAML read as one clean line'() {
    const m = byName(listSlashCommands(proj, { home }));
    assert.strictEqual(m.get('ship').description, 'Ship it: tag and push');
    assert.strictEqual(m.get('cpt').description, 'Query the Client Portal DB via the cpt MCP server.');
  },

  'a project command beats a user command of the same name'() {
    const m = byName(listSlashCommands(proj, { home }));
    assert.strictEqual(m.get('standup').description, 'project standup wins');
    assert.strictEqual(listSlashCommands(proj, { home }).filter((c) => c.name === 'standup').length, 1);
  },

  'a skill marked user-invocable: false is not offered'() {
    assert.ok(!byName(listSlashCommands(proj, { home })).has('hidden'));
  },

  'without a project folder the project commands are simply absent'() {
    const m = byName(listSlashCommands('', { home }));
    assert.ok(!m.has('ship'));
    assert.ok(m.has('model'));
  },

  'a built-in is never shadowed by a custom command of the same name'() {
    write(path.join(home, '.claude', 'commands', 'model.md'), '---\ndescription: shadow\n---\n');
    const hit = listSlashCommands(proj, { home }).filter((c) => c.name === 'model');
    assert.strictEqual(hit.length, 1);
    assert.strictEqual(hit[0].group, 'settings');
  },

  'groups come out in menu order'() {
    const order = Object.keys(GROUPS);
    const seen = listSlashCommands(proj, { home }).map((c) => order.indexOf(c.group));
    assert.deepStrictEqual(seen, [...seen].sort((a, b) => a - b));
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
fs.rmSync(home, { recursive: true, force: true });
if (failed) {
  console.error(`❌ ${failed} slash command check(s) failed`);
  process.exit(1);
}
console.log('✅ Slash command checks passed!');
