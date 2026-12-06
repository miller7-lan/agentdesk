// AgentDesk Lite 首次登录：这台电脑主动连服务器，开通本机专用钥匙，然后验证 SSH 和反向 SSH。
//
// 1. scan：读服务器的 ed25519 主机公钥和指纹，交给用户核对（之后一律 StrictHostKeyChecking=yes）。
// 2. register：用管理员账号（密码或密钥文件，只用这一次、不保存）登录，运行
//    agentdesk-cli-keys.js add <设备> <平台> '<本机专用公钥>'，把这台电脑的钥匙写进服务器的 agentdesk 账户。
// 3. 之后所有连接都是 `ssh agentdesk@服务器` + 本机专用钥匙（native-cli-ssh.js），验证见 verifyBridge。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { SSH } = require('./orchestrator/ssh-options');

const win = process.platform === 'win32';
const sibling = (name) => path.join(path.dirname(SSH), name + (win ? '.exe' : ''));
const HOST = /^[A-Za-z0-9.-]{1,253}$|^\[?[0-9A-Fa-f:]{2,45}\]?$/;
const USER = /^[a-z_][a-z0-9_.-]{0,31}$/;
const DEVICE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const INSTALL = '/opt/agentdesk-orchestrator';

function checkTarget({ host, port }) {
  host = String(host || '').trim();
  port = Number(port || 22);
  if (!HOST.test(host)) throw new Error('服务器地址格式不对。');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口要在 1–65535 之间。');
  return { host: host.replace(/^\[|\]$/g, ''), port };
}

// 设备名：电脑名里能用的字符；服务器用它区分每台电脑的会话和钥匙。
function defaultDevice(hostname = os.hostname()) {
  const name = String(hostname).split('.')[0].replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 40);
  return DEVICE.test(name) ? name : 'pc';
}

const run = (file, args, input, timeout = 20_000) => new Promise((resolve, reject) => {
  const child = execFile(file, args, { timeout, windowsHide: true, maxBuffer: 256 * 1024 }, (error, stdout, stderr) =>
    error ? reject(Object.assign(error, { stderr: String(stderr || '') })) : resolve(String(stdout)));
  if (input !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(input); }
});

// 服务器的 ed25519 主机公钥（known_hosts 格式）和 SHA256 指纹。
async function scan(target, { keyscan = sibling('ssh-keyscan'), keygen = sibling('ssh-keygen') } = {}) {
  const { host, port } = checkTarget(target);
  let lines;
  try { lines = await run(keyscan, ['-T', '10', '-t', 'ed25519', '-p', String(port), host], undefined, 25_000); }
  catch (error) { throw new Error('连不上服务器 ' + host + ':' + port + '（' + (error.code === 'ENOENT' ? '这台电脑没有 ssh-keyscan' : '超时或被拒绝') + '）。'); }
  const record = lines.split(/\r?\n/).find((line) => /\sssh-ed25519\s+[A-Za-z0-9+/=]+\s*$/.test(line) && !line.startsWith('#'));
  if (!record) throw new Error('服务器没有提供 ed25519 主机密钥。');
  const printed = await run(keygen, ['-lf', '-'], record + '\n');
  const fingerprint = (printed.match(/SHA256:[A-Za-z0-9+/=]+/) || [])[0];
  if (!fingerprint) throw new Error('无法计算服务器指纹。');
  return { host, port, record: record.trim(), fingerprint };
}

// 用管理员账号登录一次，开通这台电脑的专用钥匙。密码 / 密钥口令只在出现提示时写进这次 ssh，不落盘。
async function register({ host, port, user, password = '', keyFile, knownHosts, device, platform = process.platform, publicKey, pty, timeout = 90_000 }) {
  ({ host, port } = checkTarget({ host, port }));
  user = String(user || '').trim();
  if (!USER.test(user)) throw new Error('登录用户格式不对。');
  if (!DEVICE.test(device || '')) throw new Error('设备名只能用字母、数字、- 和 _。');
  if (!['win32', 'darwin'].includes(platform)) throw new Error('服务器端目前只接受 Windows 和 Mac 客户端。');
  const [type, blob] = String(publicKey || '').trim().split(/\s+/);
  if (type !== 'ssh-ed25519' || !/^[A-Za-z0-9+/]+={0,2}$/.test(blob || '')) throw new Error('本机钥匙格式不对。');
  if (!pty) throw new Error('这台电脑缺少终端组件（node-pty）。');
  const command = `${user === 'root' ? '' : "sudo -p 'AGENTDESK_SUDO:' "}${INSTALL}/node ${INSTALL}/agentdesk-cli-keys.js add ${device} ${platform} '${type} ${blob}'`;
  const args = ['-F', 'none', '-tt', '-p', String(port),
    '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=' + knownHosts, '-o', 'HostKeyAlgorithms=ssh-ed25519',
    '-o', 'UpdateHostKeys=no', '-o', 'ForwardAgent=no', '-o', 'ConnectTimeout=15', '-o', 'NumberOfPasswordPrompts=1',
    ...(keyFile ? ['-i', keyFile, '-o', 'IdentitiesOnly=yes', '-o', 'PreferredAuthentications=publickey']
      : ['-o', 'PreferredAuthentications=password,keyboard-interactive', '-o', 'PubkeyAuthentication=no']),
    user + '@' + host, command];
  return new Promise((resolve, reject) => {
    const term = pty.spawn(SSH, args, { name: 'xterm', cols: 200, rows: 40, cwd: os.homedir(), env: process.env });
    let output = '';
    let answered = 0;
    const timer = setTimeout(() => { try { term.kill(); } catch {} reject(new Error('登录超时。')); }, timeout);
    term.onData((text) => {
      output = (output + text).slice(-8000);
      const tail = output.slice(-300);
      // 只回应 ssh / sudo 的提示，每种最多一次：答错就让它失败，不反复试。
      if (answered < 3 && /(?:(?:password|passphrase for key)[^\n]*:|AGENTDESK_SUDO:)\s*$/i.test(tail)) {
        answered += 1;
        output += '\n';
        term.write(password + '\r');
      }
    });
    term.onExit(({ exitCode }) => {
      clearTimeout(timer);
      if (exitCode === 0 && /\b(added|unchanged)\b/.test(output)) { resolve({ device }); return; }
      const said = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
      if (/Permission denied|Authentication failed/i.test(said)) reject(new Error(keyFile ? '密钥登录被拒绝（密钥不对或口令错误）。' : '密码错误，或服务器不允许密码登录。'));
      else if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(said)) reject(new Error('服务器指纹和刚才核对的不一致，已停止。'));
      else if (/agentdesk-cli-keys\.js|No such file|not found/i.test(said)) reject(new Error('服务器上没有找到 AgentDesk 服务端（' + INSTALL + '），请先按 README 安装。'));
      else if (/sudo|not in the sudoers|incorrect password/i.test(said)) reject(new Error('这个账号没有 sudo 权限，请换 root 或有 sudo 的账号。'));
      else if (/key_already_used_by_another_entry/.test(said)) reject(new Error('这把本机钥匙已经登记在另一个设备名下，请换回原来的设备名。'));
      else reject(new Error('开通没有完成：' + (said.trim().split(/\r?\n/).filter(Boolean).pop() || 'ssh 退出码 ' + exitCode)));
    });
  });
}

// 反向 SSH：`ssh agentdesk@服务器 pcbridge` 连上后服务器先发 {"op":"ready"}。收到即说明本机钥匙已被接受（SSH 通）
// 且服务器端能把 `pc` 命令送回这台电脑（反向通道通）。
function verifyBridge(spawnBridge, { timeout = 25_000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawnBridge(); } catch (error) { reject(error); return; }
    let out = '';
    let err = '';
    const finish = (error) => {
      clearTimeout(timer);
      try { child.kill(); } catch {}
      if (error) reject(error); else resolve(true);
    };
    const timer = setTimeout(() => finish(new Error('反向通道没有回应（超时）。')), timeout);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.split('\n').some((line) => { try { return JSON.parse(line).op === 'ready'; } catch { return false; } })) finish();
    });
    child.stderr.on('data', (chunk) => { err = (err + chunk).slice(-4000); });
    child.on('error', (error) => finish(error));
    child.on('close', (code) => finish(new Error(/Permission denied/.test(err) ? 'SSH 登录被拒绝：本机钥匙没有开通。'
      : 'SSH 连接结束（退出码 ' + code + '）：' + (err.trim().split(/\r?\n/).pop() || '无输出'))));
  });
}

module.exports = { scan, register, verifyBridge, defaultDevice, checkTarget };
