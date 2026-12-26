const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8').replace(/\r\n/g, '\n');

test('project rows carry what the project menu (right click and ···) looks for', () => {
  const side = read('src/lite-sidebar.js');
  assert.match(side, /class="lite-project-row" data-project-row="\$\{esc\(project\.id\)\}"/);
  assert.match(side, /window\.__projectMenu\?\.open\(/);
  assert.match(read('src/projects.js'), /closest\('\[data-project-row\]'\)/);
});

test('every button under the CLI does something in Lite', () => {
  const cli = read('src/native-cli.js');
  const tools = [...cli.matchAll(/data-cli-tool="(\w+)"/g)].map((match) => match[1]);
  assert.ok(tools.length >= 5);
  for (const tool of tools) assert.ok(cli.includes(`tool === '${tool}'`), tool);
  assert.doesNotMatch(cli, /__quotaView\?\.open/);
});
