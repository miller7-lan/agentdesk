// Before running or packaging: the xterm files the window loads (src/vendor/xterm) must be exactly the installed
// @xterm packages (a stale copy draws the CLIs wrongly). AgentDesk Lite bundles nothing else.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
for (const [file, pkgName, source] of [['xterm.js', '@xterm/xterm', 'lib/xterm.js'], ['addon-fit.js', '@xterm/addon-fit', 'lib/addon-fit.js'],
  ['xterm.css', '@xterm/xterm', 'css/xterm.css']]) {
  const installed = path.join(root, 'node_modules', pkgName, source);
  if (!fs.existsSync(installed)) continue;
  const strip = (text) => text.replace(/\n\/\/# sourceMappingURL=.*\n?$/, '\n').replace(/\s+$/, '');
  const vendored = fs.readFileSync(path.join(root, 'src', 'vendor', 'xterm', file), 'utf8');
  assert.equal(strip(vendored), strip(fs.readFileSync(installed, 'utf8')), `src/vendor/xterm/${file} differs from ${pkgName}`);
}
