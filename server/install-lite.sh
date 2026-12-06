#!/usr/bin/env bash
# AgentDesk Lite 服务端安装（Ubuntu 22.04+/Debian 12+，root 运行）。在仓库根目录执行：
#   sudo bash server/install-lite.sh
# 装好后，各台电脑在 AgentDesk Lite 里「连接服务器」，用这台服务器的 root（或有 sudo 的账号）登录一次即可开通。
set -euo pipefail
if [[ $EUID -ne 0 ]]; then echo '请用 root 运行：sudo bash server/install-lite.sh' >&2; exit 1; fi
repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALL=/opt/agentdesk-orchestrator
STATE=/var/lib/agentdesk-orchestrator

echo '==> 安装系统依赖'
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq bubblewrap slirp4netns sshfs fuse3 python3 nftables git openssh-server ripgrep >/dev/null

node_bin="${AGENTDESK_NODE_BIN:-$(command -v node || true)}"
if [[ -z "$node_bin" ]] || ! "$node_bin" -e 'require("node:sqlite"); if (+process.versions.node.split(".")[0] < 22) process.exit(1)' 2>/dev/null; then
  echo '需要 Node.js 22.13 或更新版本（带 node:sqlite）。装好后重试，或用 AGENTDESK_NODE_BIN=/path/to/node 指定。' >&2
  exit 1
fi

echo '==> 账户和目录'
getent group agentdesk-cli >/dev/null || groupadd --system agentdesk-cli
id agentdesk >/dev/null 2>&1 || useradd --system --user-group --home-dir "$STATE" --shell /bin/sh agentdesk
usermod -aG agentdesk-cli agentdesk
install -d -m 0755 "$INSTALL"
install -d -m 0700 -o agentdesk -g agentdesk "$STATE"
ln -sfn "$(realpath -- "$node_bin")" "$INSTALL/node"

echo '==> 服务端程序'
install -m 0644 "$repo"/orchestrator/*.js "$INSTALL/"
install -m 0644 "$repo"/orchestrator/*.py "$INSTALL/"

echo '==> CLI 沙箱的网络（只能上外网，不能碰本机服务和内网）'
install -d -m 0755 /usr/local/lib/agentdesk
install -m 2710 -o root -g agentdesk-cli "$(command -v slirp4netns)" /usr/local/lib/agentdesk/slirp4netns
install -m 0644 "$repo/server/agentdesk-cli-net.nft" /etc/agentdesk-cli-net.nft
install -m 0644 "$repo/server/agentdesk-cli-net.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now agentdesk-cli-net.service >/dev/null

# Ubuntu 24.04 默认限制非特权 user namespace；bubblewrap 需要系统自带的 bwrap-userns-restrict 配置。
if [[ -f /etc/apparmor.d/bwrap-userns-restrict ]] && command -v apparmor_parser >/dev/null; then
  apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict || true
fi
grep -q '^user_allow_other' /etc/fuse.conf 2>/dev/null || echo 'user_allow_other' >> /etc/fuse.conf

echo '==> SSH：agentdesk 账户只认各设备的专用钥匙'
[[ -e /etc/ssh/agentdesk-authorized-keys ]] || install -m 0644 /dev/null /etc/ssh/agentdesk-authorized-keys
install -m 0644 "$repo/server/60-agentdesk-lite.conf" /etc/ssh/sshd_config.d/60-agentdesk-lite.conf
sshd -t
systemctl reload ssh 2>/dev/null || systemctl reload sshd

echo
echo '完成。还需要你在这台服务器上装好要用的官方 CLI（装在系统路径里，所有设备共用程序）：'
echo '  Claude Code:  npm install -g @anthropic-ai/claude-code'
echo '  Codex CLI:    npm install -g @openai/codex'
echo '  Grok / Antigravity：按各自官网说明安装到 /usr/local/bin'
echo '每台电脑在 CLI 里自己登录账号（例如 Claude Code 里输入 /login），登录信息只存在那台设备自己的目录里。'
echo '想让所有设备共用一份登录：把登录文件放到 '"$STATE"'/homes/<claude|codex|grok|antigravity>/ 并创建 '"$STATE"'/shared-login。'
echo '查看已开通的设备：node '"$INSTALL"'/agentdesk-cli-keys.js list；停用：… remove <设备名>'
