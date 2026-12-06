// macOS: AgentDesk Lite has no Developer ID. Apple silicon refuses to run unsigned code, so the packed app gets an
// ad-hoc signature (codesign -s -). The first launch still needs right-click → 打开 (or 系统设置 → 隐私与安全性).
const path = require('node:path');
const { execFileSync } = require('node:child_process');

module.exports = async function adhocSign({ electronPlatformName, appOutDir, packager }) {
  if (electronPlatformName !== 'darwin') return;
  const app = path.join(appOutDir, packager.appInfo.productFilename + '.app');
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
};
