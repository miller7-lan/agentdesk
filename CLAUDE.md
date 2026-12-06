# AgentDesk Lite

Electron 桌面端（Windows、macOS）+ 服务器端 CLI 入口。只有两件事：SSH 到服务器运行官方 CLI（`orchestrator/native-cli-ssh.js`），
以及反向 SSH 让 CLI 在本机共用终端执行 `pc` 命令（`orchestrator/pc-bridge.js`）。首次登录在 `lite-setup.js`。

- 测试：`npm test`（只用 Node 内置模块；CI 在 Ubuntu、Windows、macOS 上跑）。
- 发版：推 `lite-vX.Y.Z` tag，只发 GitHub Release（`.github/workflows/release.yml`），不上传任何更新服务器。
- 通用版：仓库里不放任何真实服务器地址、账号、钥匙。
- 用户界面文字和文档用中文。
- 界面复用完整版 AgentDesk 的文件（`src/app.js`、`native-cli.js`、`terminal-panel.js`…），侧栏在 `src/lite-sidebar.js`。
