const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findNewSession, takenSessions } = require('../orchestrator/agentdesk-cli');

test('two empty agy chats: the first conversation goes to one of them only, and never to another folder', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-session-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const agy = path.join(home, '.gemini', 'antigravity-cli');
  const chats = path.join(root, 'chats');
  for (const dir of [path.join(agy, 'conversations'), path.join(agy, 'cache'), chats]) fs.mkdirSync(dir, { recursive: true });
  const id = '11111111-1111-4111-8111-111111111111';
  fs.writeFileSync(path.join(agy, 'conversations', id + '.db'), '');
  const [mine, other] = ['antigravity-C1.json', 'antigravity-C2.json'].map((name) => path.join(chats, name));
  fs.writeFileSync(mine, JSON.stringify({ session: null }));
  fs.writeFileSync(other, JSON.stringify({ session: null }));
  const find = (cwd, own) => findNewSession('antigravity', { home, cwd, since: 0, taken: takenSessions(chats, own) });
  assert.equal(find('/c/a', mine), id);
  fs.writeFileSync(path.join(agy, 'cache', 'last_conversations.json'), JSON.stringify({ '/c/a': id }));
  assert.equal(find('/c/a', mine), id);
  assert.equal(find('/c/b', other), null);
  fs.writeFileSync(mine, JSON.stringify({ session: id }));
  assert.equal(find('/c/a', other), null);
  assert.equal(find('/c/a', mine), id);
});
