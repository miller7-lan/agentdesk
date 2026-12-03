// Each member's dispatch conversation is drawn the way its own CLI draws it (2026-12-03 09.17).
const test = require('node:test');
const assert = require('node:assert/strict');
const { render } = require('../src/vendor-transcript');

test('each vendor keeps its own look; everything from the record is escaped', () => {
  const items = [
    { kind: 'tool', tool: 'Read', input: 'a.js', status: 'completed' },
    { kind: 'tool', tool: 'Read', input: 'b.js', status: 'completed' },
    { kind: 'command', tool: 'Bash', command: 'echo <b>x</b>', output: 'one\ntwo\nthree\nfour\nfive', status: 'completed' },
    { kind: 'retry', attempt: 2, max: 10, reason: '529' },
    { kind: 'turn', durationMs: 157000, usage: { output: 6000 } },
  ];
  const claude = render('claude', { items });
  assert.match(claude, /Read 2 files/);
  assert.match(claude, /⎿/);
  assert.match(claude, /\+2 lines/);
  assert.match(claude, /attempt 2\/10/);
  assert.match(claude, /Cooked for 2m 37s · ↓ 6\.0k tokens/);
  assert.doesNotMatch(claude, /<b>x<\/b>/);
  const codex = render('codex', { items: [{ kind: 'command', command: 'rg foo', status: 'completed' }, { kind: 'command', command: 'npm test', status: 'running' },
    { kind: 'turn', usage: { input: 50, cached: 20, output: 9 } }] });
  assert.match(codex, /Explored/);
  assert.match(codex, /Running<\/b> <code>npm test/);
  assert.match(codex, /Token usage: input 50 \(\+ 20 cached\) · output 9/);
  const grok = render('grok', { items: [{ kind: 'search', label: 'Web Search', text: 'scstream', found: 8, sources: ['https://a'] }] });
  assert.match(grok, /Web Search<\/b> scstream.*8 sources/);
  const agy = render('antigravity', { items: [{ kind: 'plan', steps: [{ text: 'Audit', done: true }, { text: 'Test', active: true }] },
    { kind: 'command', command: 'ls', output: 'Command exited with code 0.\n\nCommand output:\nfile', status: 'completed', durationMs: 1500 }] });
  assert.match(agy, /Task list/);
  assert.match(agy, /✓ Audit/);
  assert.match(agy, /Ran command/);
  assert.doesNotMatch(agy, /Command output:/);
  assert.equal(render('grok', { items: [] }), '');
  assert.match(render('grok', { items: [] }, { running: true }), /启动中/);
});

test('what the person expanded stays expanded', () => {
  const items = [{ kind: 'command', tool: 'Bash', command: 'ls', output: '1\n2\n3\n4\n5', status: 'completed' }];
  assert.doesNotMatch(render('claude', { items }, { key: 'k' }), /<details[^>]*open/);
  assert.match(render('claude', { items }, { key: 'k', open: new Map([['k:i0', true]]) }), /<details[^>]*open/);
});
