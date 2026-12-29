const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const first = require('../src/first-task');

test('the task waits while the CLI signs in or asks something', () => {
  const ready = { screen: '> \n? for shortcuts', quietMs: 2000, bracketed: true };
  assert.equal(first.mayFill(ready), true);
  assert.equal(first.mayFill({ ...ready, quietMs: 300 }), false);
  assert.equal(first.mayFill({ ...ready, bracketed: false }), false);
  assert.equal(first.mayFill({ ...ready, screen: ' \n ' }), false);
  // As agy 12-29 shows them.
  assert.equal(first.mayFill({ ...ready, screen: 'You are currently not signed in.\n Signing in...' }), false);
  assert.equal(first.mayFill({ ...ready, screen: 'Do you trust the contents of this project?\n> Yes, I trust this folder\n enter Confirm' }), false);
});

test('the task is pasted as one block and never sent', () => {
  assert.equal(first.pasteText('a\r\nb', true), '\x1b[200~a\nb\x1b[201~');
  assert.equal(first.pasteText('a\x1b[201~\rb', true), '\x1b[200~a[201~\nb\x1b[201~');
  assert.doesNotMatch(first.pasteText('a\nb\r', false), /[\r\n]/);
});

test('the text is recognised on the screen, also wrapped or folded', () => {
  assert.ok(first.shows('│ > 帮我检查渡\n│ 槽的配筋计算', '帮我检查渡槽的配筋计算'));
  assert.ok(first.shows('> [Pasted text #1 +30 lines]', 'x'.repeat(3000)));
  assert.ok(!first.shows('> ', '你好'));
});

test('chat titles come from the first line', () => {
  assert.equal(first.titleOf('  你好\n第二行'), '你好');
  assert.equal([...first.titleOf('字'.repeat(60))].length, 28);
});

test('the page loads the new files, in the order they need each other', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/index.html'), 'utf8');
  const at = (name) => { const index = html.indexOf(`"${name}"`); assert.ok(index > 0, name); return index; };
  assert.ok(at('first-task.js') < at('native-cli.js'));
  assert.ok(at('native-cli.js') < at('orbit-home.js'));
  assert.ok(at('orbit-home.js') < at('projects.js'));
  assert.ok(at('lite.css') < at('orbit.css'));
});
