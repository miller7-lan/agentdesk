// AgentDesk Lite「连接服务器」：首次登录（主进程 lite-setup.js）。两步：先读服务器指纹给人核对，再用密码或
// 密钥登录一次，开通这台电脑的专用钥匙并验证 SSH 和反向 SSH。没登录过时启动就打开；侧栏的服务器名可以重新打开。
(() => {
  const A = window.__desk;
  const api = window.desk?.setup;
  if (!A || !api) return;
  const { $ } = A;
  const dialog = $('#setupDialog');
  const form = $('#setupForm');
  const status = $('#setupStatus');
  const next = $('#setupNext');
  const fpBox = $('#setupFingerprint');
  const steps = $('#setupSteps');
  let fingerprint = null;     // 已读取、等待确认的指纹
  let keyToken = null;
  let busy = false;

  const auth = () => form.querySelector('input[name="setupAuth"]:checked').value;
  function syncAuth() {
    const key = auth() === 'key';
    $('#setupKeyRow').hidden = !key;
    $('#setupPasswordRow').hidden = key;
  }
  // 地址或端口一改，之前读到的指纹就作废。
  function resetFingerprint() {
    fingerprint = null;
    fpBox.hidden = true;
    next.textContent = '读取服务器指纹';
  }
  function setBusy(value) {
    busy = value;
    next.disabled = value;
    for (const input of form.querySelectorAll('input, button')) if (input !== $('#setupClose')) input.disabled = value;
  }
  function stepState(step, state) {
    const item = steps.querySelector(`[data-step="${step}"]`);
    if (item) item.dataset.state = state;
  }

  async function open() {
    const defaults = await api.defaults().catch(() => null);
    if (defaults) {
      $('#setupDevice').value = defaults.device || '';
      if (defaults.host) { $('#setupHost').value = defaults.host; $('#setupPort').value = defaults.port || 22; }
    }
    resetFingerprint();
    steps.hidden = true;
    for (const item of steps.children) delete item.dataset.state;
    status.textContent = defaults && !['win32', 'darwin'].includes(defaults.platform) ? '服务器端目前只接受 Windows 和 Mac 客户端。' : '';
    syncAuth();
    if (!dialog.open) dialog.showModal();
    $('#setupHost').focus();
  }

  form.addEventListener('change', (event) => { if (event.target.name === 'setupAuth') syncAuth(); });
  for (const id of ['#setupHost', '#setupPort']) $(id).addEventListener('input', resetFingerprint);
  $('#setupClose').addEventListener('click', () => { if (!busy) dialog.close(); });
  dialog.addEventListener('cancel', (event) => { if (busy) event.preventDefault(); });
  $('#setupKeyPick').addEventListener('click', async () => {
    const picked = await api.pickKey();
    if (!picked?.ok) return;
    keyToken = picked.token;
    $('#setupKeyName').textContent = picked.path;
  });
  api.onProgress(({ step, state }) => stepState(step, state));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    const host = $('#setupHost').value.trim();
    const port = Number($('#setupPort').value || 22);
    setBusy(true);
    try {
      if (!fingerprint) {
        status.textContent = '正在读取服务器指纹…';
        const result = await api.scan({ host, port });
        if (!result.ok) { status.textContent = result.error; return; }
        fingerprint = result.fingerprint;
        fpBox.innerHTML = `服务器 <b>${A.esc(result.host)}:${result.port}</b> 的指纹：<code>${A.esc(fingerprint)}</code>
          <small>请和服务器上 <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code> 的结果核对，一致再继续。</small>`;
        fpBox.hidden = false;
        next.textContent = '指纹一致，登录并开通';
        status.textContent = '';
        return;
      }
      if (auth() === 'key' && !keyToken) { status.textContent = '请先选择私钥文件。'; return; }
      steps.hidden = false;
      for (const item of steps.children) delete item.dataset.state;
      status.textContent = '正在连接…';
      const result = await api.connect({
        fingerprint, user: $('#setupUser').value.trim(), device: $('#setupDevice').value.trim(), auth: auth(), keyToken,
        password: auth() === 'key' ? $('#setupPassphrase').value : $('#setupPassword').value,
      });
      $('#setupPassword').value = $('#setupPassphrase').value = '';
      keyToken = null;
      $('#setupKeyName').textContent = '未选择';
      if (!result.ok) {
        for (const item of steps.children) if (item.dataset.state === 'run') item.dataset.state = 'fail';
        status.textContent = result.error;
        return;
      }
      status.textContent = `已连接 ${result.host}，设备名 ${result.device}。SSH 和反向 SSH 都已就绪。`;
      next.textContent = '完成';
      fingerprint = null;
      window.dispatchEvent(new CustomEvent('agentdesk:server'));
      setTimeout(() => dialog.close(), 1200);
    } finally { setBusy(false); }
  });

  window.AgentDeskSetup = { open };
  window.desk.remote.config().then((cfg) => { if (!cfg?.configured) open(); }).catch(() => {});
})();
