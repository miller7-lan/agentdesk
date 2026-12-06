# AgentDesk Lite

一个轻便的桌面端：官方 AI CLI（Claude Code、Codex CLI、Grok Build、Antigravity CLI）运行在**你自己的服务器**上，界面原样显示在你的电脑里；CLI 需要在你电脑上做事时，通过反向通道在这台电脑的终端里执行。

- **SSH**：这台电脑主动连服务器（`ssh agentdesk@服务器 cli …`），每台电脑一把专用钥匙，只能运行 AgentDesk 的 CLI 入口。
- **反向 SSH**：同一把钥匙再开一条 `pcbridge` 连接；服务器上的 CLI 用 `pc '<命令>'` 让命令在这台电脑的共用终端里运行，你随时可以接管、交还。
- **项目文件夹**：你电脑上的项目文件夹经 SFTP 挂到服务器的沙箱里，CLI 直接改你电脑上的文件。
- **账号**：每台电脑在 CLI 里自己登录（例如 Claude Code 里输入 `/login`），登录信息只存在那台设备在服务器上的目录里。

不包含任何服务器地址、账号或密钥。完整版 AgentDesk 的群聊、组长派活、微信助手、修复助手和自动更新都不在 Lite 里。

## 下载

在 [Releases](../../releases) 里找 `lite-v*`：

| 系统 | 文件 |
|---|---|
| Windows 10/11 | `AgentDesk-Lite-<版本>-setup.exe`（安装版）或 `-portable.exe`（免安装） |
| macOS（Apple 芯片） | `AgentDesk-Lite-<版本>-mac-arm64.dmg` |
| macOS（Intel） | `AgentDesk-Lite-<版本>-mac-x64.dmg` |

安装包没有经过 Apple / 微软签名：
- **macOS**：第一次打开时右键点 App →「打开」，或到「系统设置 → 隐私与安全性」里点「仍要打开」。
- **Windows**：SmartScreen 提示时点「更多信息 → 仍要运行」。

客户端需要系统自带的 OpenSSH（Windows 10 1809+ 默认装有；macOS 自带）。

## 服务器端（一次）

Ubuntu 22.04+ / Debian 12+，需要 root：

```bash
git clone -b lite https://github.com/<你的账号>/agentdesk.git
cd agentdesk
sudo bash server/install-lite.sh
```

脚本会：
1. 安装 bubblewrap、slirp4netns、sshfs 等依赖（需要先装好 Node.js 22.13+）。
2. 建 `agentdesk` 账户，把服务端程序装到 `/opt/agentdesk-orchestrator`。
3. 配置 CLI 沙箱的网络：只能访问外网，不能访问这台服务器上的服务和内网。
4. 配置 sshd：`agentdesk` 账户只接受各设备的专用钥匙，不接受密码。

然后装上你要用的官方 CLI，例如 `npm install -g @anthropic-ai/claude-code @openai/codex`。

## 第一次打开客户端

AgentDesk Lite 启动后会弹出「连接服务器」：

1. 填服务器地址、端口、登录用户（root，或有 sudo 权限的账号），选择**密码**或**密钥文件**登录。
2. 点「读取服务器指纹」，和服务器上 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` 的结果核对。
3. 点「指纹一致，登录并开通」。AgentDesk 会：
   - 生成这台电脑的专用钥匙；
   - 用你的账号登录一次，在服务器上开通它（`agentdesk-cli-keys.js add`）；
   - 验证 SSH 和反向 SSH 都已接通。

密码只用这一次，不会保存。以后的连接都是这台电脑用专用钥匙主动发起，服务器指纹按第 2 步保存的严格校验。

接着点「添加项目」选一个本机文件夹，再点项目右边的「＋」选一个 CLI，就可以开始了。

## 管理

在服务器上：

```bash
node /opt/agentdesk-orchestrator/agentdesk-cli-keys.js list            # 已开通的设备
node /opt/agentdesk-orchestrator/agentdesk-cli-keys.js remove <设备名>  # 停用一台设备
```

- 所有设备共用一份 CLI 登录（可选）：把登录文件放到 `/var/lib/agentdesk-orchestrator/homes/<claude|codex|grok|antigravity>/`，再创建 `/var/lib/agentdesk-orchestrator/shared-login`。
- 每台设备在服务器上的数据：`/var/lib/agentdesk-orchestrator/cli-chats/<设备名>/`（各 CLI 的主目录、会话记录、项目文件夹）。

## 开发

```bash
npm ci
npm start          # 运行
npm test           # 测试
npm run dist:win   # Windows 安装包（在 Windows 上）
npm run dist:mac   # macOS 安装包（在 Mac 上）
```

推送 `lite-v<版本>` tag（与 `package.json` 的版本一致，`CHANGELOG.md` 里要有这个版本的段落）会构建 Windows 和 macOS 安装包，并发布到 GitHub Release。

| 位置 | 内容 |
|---|---|
| `main.js`、`preload.js` | 桌面端主进程 |
| `lite-setup.js` | 首次登录：读指纹、开通钥匙、验证 |
| `orchestrator/native-cli-ssh.js` | SSH：服务器上的 CLI，以及项目文件夹挂载 |
| `orchestrator/pc-bridge.js` | 反向 SSH：`pc` 命令在本机共用终端运行 |
| `src/` | 界面 |
| `orchestrator/agentdesk-cli.js`、`cli-jail.js` | 服务器端：CLI 入口和沙箱 |
| `server/` | 服务器安装脚本和配置 |
