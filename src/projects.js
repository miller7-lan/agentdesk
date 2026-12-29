(function () {
  const api = window.desk?.projects;
  if (!api) return;
  const A = window.__desk;
  const { $, D, esc } = A;
  const dialog = $('#workspaceDialog');
  const form = $('#workspaceForm');
  const list = $('#workspaceList');
  const name = $('#workspaceName');
  const kind = $('#workspaceKind');
  const remote = $('#workspaceRemote');
  const binding = $('#workspaceBinding');
  const choose = $('#workspacePick');
  const status = $('#workspaceStatus');
  let snapshot;
  let editing;
  let switching;

  function apply(result) {
    if (!result || !Array.isArray(result.projects)) return;
    for (const id of result.deletedProjects || []) window.__group?.removeProject?.(id);
    const old = new Set(D.projects.filter((item) => item.configured).map(({ id }) => id));
    const records = result.projects.map((item) => {
      const serverProject = D.projects.find(project => project.id === item.id)?.serverProject;
      return { ...item, ...(serverProject && { serverProject }), branch: 'main', live: true, configured: true };
    });
    // Built-in demos are only useful before a real workspace is configured.
    const priorExamples = new Set(D.projects.filter(item => item.example).map(item => item.id));
    const configuredIds = new Set(records.map(item => item.id));
    const retained = D.projects.filter((item) => !configuredIds.has(item.id) && !item.configured && item.id !== 'live' && (!records.length || !item.example));
    D.projects.splice(0, D.projects.length, ...records, ...retained);
    const valid = new Set(D.projects.map(({ id }) => id));
    for (let index = D.sessions.length - 1; index >= 0; index--) {
      const { project } = D.sessions[index];
      if ((old.has(project) || priorExamples.has(project)) && !valid.has(project)) D.sessions.splice(index, 1);
    }
    snapshot = result;
    if (result.bridgeWarning) window.alert(result.bridgeWarning);
    if (A.state.group ? !valid.has(A.state.group.split('~')[0]) : !A.sess(A.state.active)) openProject(result.activeProject);
    if (dialog.open) render();
    A.renderAll();
  }

  function render() {
    list.innerHTML = snapshot?.projects.map((project) =>
      `<div class="workspace-row"><strong>${esc(project.name)}</strong>
        <small>${esc(project.localRoot || project.remoteCwd || '云端默认目录')}</small>
        <button type="button" class="btn" data-workspace-select="${esc(project.id)}"
          ${project.id === snapshot.activeProject ? 'disabled' : ''}>切换</button>
        <button type="button" class="btn" data-workspace-edit="${esc(project.id)}">编辑</button></div>`).join('') || '<p>暂无工作区</p>';
    if (snapshot?.configError) status.textContent = '配置文件无法读取，修复后可编辑。';
  }

  function details(project) {
    editing = project?.id;
    form.reset();
    name.value = project?.name || '';
    kind.value = project?.kind || 'local';
    remote.value = project?.remoteCwd || '';
    binding.value = project?.orchestratorWorkspace || '';
    $('#workspaceVerify').value = project?.verifyCommand || '';
    $('#workspaceVerifyPolicy').value = project?.verifyPolicy || 'auto';
    $('#workspaceExisting').textContent = project?.localRoot || '';
    $('#workspaceRemove').hidden = !editing;
    $('#workspaceSave').textContent = editing ? '保存' : '添加';
    status.textContent = '';
  }

  function select(id) {
    if (!snapshot?.projects.some((project) => project.id === id)) return Promise.resolve(false);
    if (snapshot.activeProject === id && !switching) return Promise.resolve(true);
    const request = api.select(id).then((result) => {
      if (result.ok) apply(result);
      else A.toast(result.error);
      return result.ok;
    });
    switching = request;
    request.finally(() => { if (switching === request) switching = undefined; });
    return request;
  }

  function openProject(id) {
    // Put the saved CLI chats back first, or a project whose chats are not shown yet would get a new one instead.
    window.AgentDeskNativeCli?.restore?.();
    const target = D.sessions.find((session) => session.project === id);
    if (target) A.openSession(target.id);
    else if (id && window.AgentDeskHome) window.AgentDeskHome.open(id);
    else if (id) A.newDirect(id);
    else {
      const example = D.sessions.find((session) => !session.live);
      if (example) A.openSession(example.id);
    }
  }

  $('#workspaceSettings').hidden = false;
  $('#workspaceSettings').addEventListener('click', () => {
    details();
    dialog.showModal();
    render();
  });
  $('#workspaceClose').addEventListener('click', () => dialog.close());
  $('#workspaceNew').addEventListener('click', () => { details(); name.focus(); });
  list.addEventListener('click', async (event) => {
    const edit = event.target.closest('[data-workspace-edit]');
    if (edit) {
      details(snapshot.projects.find(({ id }) => id === edit.dataset.workspaceEdit));
      name.focus();
    }
    const selection = event.target.closest('[data-workspace-select]');
    if (selection && await select(selection.dataset.workspaceSelect)) {
      dialog.close();
      openProject(selection.dataset.workspaceSelect);
    }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const request = {
      id: editing, name: name.value, kind: kind.value, remoteCwd: remote.value.trim(),
      orchestratorWorkspace: binding.value.trim(), pickLocal: choose.checked,
      verifyCommand: $('#workspaceVerify').value.trim(), verifyPolicy: $('#workspaceVerifyPolicy').value,
    };
    const result = await (editing ? api.update(request) : api.add(request));
    if (!result.ok) {
      if (!result.cancelled) status.textContent = result.error;
      return;
    }
    apply(result);
    dialog.close();
    openProject(result.activeProject);
    reportInit(result.init, result.activeProject);
  });
  // Tells the person what binding the folder did to Git (spec §7): nothing, the parent repository, or git init.
  function reportInit(init, projectId) {
    if (!init) return;
    const messages = {
      repository: '',
      no_git: '项目已添加。这台电脑没有安装 Git，所以没有初始化仓库，不影响使用。',
      subdirectory: `所选文件夹在一个 Git 仓库里，将使用父仓库（工作目录：${init.subdirectory}）。`,
      existing: '已在该文件夹执行 git init；现有文件未提交（显示为未跟踪），也没有创建 .gitignore。',
      empty: init.committed ? '已初始化新仓库：创建 .gitignore 并完成首个提交（只含 .gitignore，未添加远程）。'
        : init.reason === 'missing_identity' ? '已初始化新仓库并创建 .gitignore。未提交：缺少 Git 身份（user.name / user.email）。'
          : '已初始化新仓库并创建 .gitignore。首个提交未完成：' + (init.detail || init.reason || ''),
    };
    const text = messages[init.kind];
    if (!text) return;
    if (init.kind === 'empty' && !init.committed && init.reason === 'missing_identity' && api.initialCommit) {
      const retry = window.confirm(text + '\n\n请先在终端设置 git config user.name 和 user.email。设置好后点“确定”补做首个提交，或点“取消”稍后再说。');
      if (retry) api.initialCommit(projectId).then((answer) => A.toast(answer.ok && answer.committed ? '已补做首个提交。'
        : '仍未提交：' + (answer.error || (answer.reason === 'missing_identity' ? '缺少 Git 身份' : answer.reason)))).catch((error) => A.toast(error.message));
      return;
    }
    A.toast(text);
  }
  // A project made in the group chat: no local folder and not in the app's project list.
  function groupOnly(id) {
    const project = typeof id === 'string' && D.projects.find(item => item.id === id);
    return Boolean(project && !project.configured && !project.example && id.startsWith('group-') && window.__group?.groupsOf?.(id)?.length);
  }
  async function removeGroupProject(id) {
    const project = D.projects.find(item => item.id === id);
    if (!project || !window.desk.groupProjects) return;
    removingName = project.name;
    A.toast('正在核对服务器上的群聊任务…', true);
    const result = await window.desk.groupProjects.remove({ id, name: project.name, ...(project.serverProject && { workspace: project.serverProject }) });
    if (!result.ok) { if (!result.cancelled) window.alert('删除项目没有完成：' + result.error); return; }
    window.__group?.removeProject?.(id);
    A.renderAll();
    A.toast(`已删除「${project.name}」，服务器 上清理了 ${result.tasks} 个群聊任务。`);
  }
  // A deletion takes a while (it checks and cleans this computer and VPS2). Started from the ··· menu its progress
  // used to go to the closed workspace dialog, so nothing seemed to happen and a second click failed with
  // 「项目正在删除」. Say it is running, and ignore repeats until it is done.
  // Deleting is locked for every project while one deletion runs (from the first check to the end) and for 15
  // seconds after it, so a second project is never deleted in quick succession by mistake (2026-12-03: 「agentdesk」
  // was deleted 17 seconds after the test project).
  const removing = new Set();
  const COOLDOWN = 15000;
  let lockedUntil = 0;
  const deleteLocked = () => removing.size > 0 || Date.now() < lockedUntil;
  function lockText() {
    if (removing.size) return '正在删除另一个项目，完成前不能再删';
    return `刚删完一个项目，${Math.ceil((lockedUntil - Date.now()) / 1000)} 秒后才能再删`;
  }
  async function removeProject(id) {
    if (deleteLocked()) { A.toast(lockText()); return; }
    removing.add(id);
    try { return await removeProjectOnce(id); } finally {
      removing.delete(id);
      lockedUntil = Date.now() + COOLDOWN;
    }
  }
  // Progress from the main process while a deletion runs: one line in the dialog and a toast that stays.
  let removingName = '';
  api?.onRemoveProgress?.(({ text, step, steps, seconds, stepSeconds, confirmed = true }) => {
    if (!text) return;
    // Until 「删除全部数据」 is pressed only the checks run (nothing is removed): no toast then, just the status line.
    if (!confirmed) { status.textContent = '删除前核对（还没删除任何东西）：' + text + '…'; return; }
    const done = step === steps;
    const line = (step && steps ? `第 ${step}/${steps} 步 · ` : '') + text + (done ? '' : '…') +
      (!done && stepSeconds >= 3 ? `（这一步 ${stepSeconds} 秒）` : '') + (seconds ? ` · 共 ${seconds} 秒` : '');
    status.textContent = line;
    A.toast(`正在删除「${removingName}」：${line}`, step !== steps);
  });
  // Lite: only the entry in this app goes. Adding the folder again makes a new project, so its chats do not come back.
  function removeText(project) {
    const chats = D.sessions.filter((item) => item.surface === 'cli' && item.project === project.id).length;
    return `删除项目「${project.name}」？\n\n电脑上的文件夹和文件不会被删除。` +
      (chats ? `\n它下面的 ${chats} 个单聊会从列表里消失，重新添加这个文件夹也不会自动回来。` : '');
  }
  async function removeProjectOnce(id) {
    if (groupOnly(id) && !snapshot?.projects.some(item => item.id === id)) return removeGroupProject(id);
    const project = snapshot?.projects.find(item => item.id === id);
    if (!project) return;
    removingName = project.name;
    if (window.desk?.lite && !window.confirm(removeText(project))) return;
    status.textContent = '正在核对删除范围（确认前不会删除任何东西）…';
    // The slot (e.g. mac-5) is emptied on VPS2 only when no other project here uses it.
    const releaseWorkspace = Boolean(project.orchestratorWorkspace) &&
      !D.projects.some(item => item.id !== id && item.serverProject === project.orchestratorWorkspace) &&
      !snapshot.projects.some(item => item.id !== id && item.orchestratorWorkspace === project.orchestratorWorkspace);
    const result = await api.remove(id, { releaseWorkspace });
    if (!result.ok) {
      status.textContent = result.cancelled ? '' : result.error;
      A.toast(result.cancelled ? '已取消删除。' : '删除项目没有完成。');
      if (!result.cancelled) window.alert('删除项目没有完成：' + result.error + '\n\n已清理的部分不会恢复，处理后可再次删除继续。');
      return;
    }
    window.__group?.removeProject?.(id);
    apply(result);
    if (dialog.open) dialog.close();
    A.toast('已删除项目，电脑上的文件夹没有动。');
  }
  $('#workspaceRemove').addEventListener('click', () => removeProject(editing));

  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  menu.hidden = true;
  // Point a local project at another folder (moved, renamed, or just a different one). Files are not moved.
  const changeFolder = document.createElement('button');
  changeFolder.type = 'button';
  changeFolder.textContent = '更改本机文件夹…';
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'danger';
  remove.textContent = '删除项目…';
  menu.append(changeFolder, remove);
  // While the menu is open the lock text counts down every second and the item comes back by itself at 0.
  let lockTimer = null;
  function showLock() {
    const locked = deleteLocked();
    remove.disabled = locked;
    remove.textContent = locked ? '删除项目（' + lockText() + '）' : '删除项目…';
    if (!locked || menu.hidden) { clearInterval(lockTimer); lockTimer = null; }
  }
  function prepareMenu(id) {
    menu.dataset.project = id;
    clearInterval(lockTimer);
    showLock();
    if (deleteLocked()) lockTimer = setInterval(showLock, 250);
    changeFolder.hidden = snapshot?.projects.find(project => project.id === id)?.kind !== 'local';
  }
  document.body.append(menu);
  // Right click on a project row of the two-level menu (lancer-shell.js: data-project-row) opens the same menu.
  document.addEventListener('contextmenu', (event) => {
    const id = event.target.closest('[data-project-row]')?.dataset.projectRow;
    if (!id || !(snapshot?.projects.some(project => project.id === id) || groupOnly(id))) return;
    event.preventDefault();
    prepareMenu(id);
    menu.hidden = false;
    menu.style.left = Math.max(0, Math.min(event.clientX, innerWidth - menu.offsetWidth)) + 'px';
    menu.style.top = Math.max(0, Math.min(event.clientY, innerHeight - menu.offsetHeight)) + 'px';
    remove.focus();
  });
  function openMenu(id, button) {
    prepareMenu(id);
    menu.hidden = false;
    const box = button.getBoundingClientRect();
    menu.style.left = Math.max(0, Math.min(box.left, innerWidth - menu.offsetWidth)) + 'px';
    menu.style.top = Math.max(0, Math.min(box.bottom + 4, innerHeight - menu.offsetHeight)) + 'px';
    remove.focus();
  }
  // The group chat's multi-task-line menu (lancer-shell.js) opens the same menu from its own ··· buttons.
  window.__projectMenu = {
    has: (id) => Boolean(snapshot?.projects.some(project => project.id === id) || groupOnly(id)),
    open(id, button) { if (this.has(id)) openMenu(id, button); },
  };
  changeFolder.addEventListener('click', () => {
    menu.hidden = true;
    const project = snapshot?.projects.find(item => item.id === menu.dataset.project);
    if (!project) return;
    const note = project.localRoot ? `当前文件夹：${project.localRoot}\n\n` : '';
    if (!window.confirm(`${note}接下来选择新的本机文件夹。只改绑定，不会移动或删除原文件夹里的文件；要迁移文件，请先在资源管理器/访达里把文件夹移过去，再选新位置。\n\n项目名称、会话和群聊绑定都保留。继续？`)) return;
    relink(project.id).catch(error => A.toast('更改文件夹没有完成：' + error.message));
  });
  remove.addEventListener('click', () => {
    menu.hidden = true;
    removeProject(menu.dataset.project).catch(error => window.alert('删除项目没有完成：' + error.message));
  });
  window.addEventListener('pointerdown', event => { if (!menu.contains(event.target)) menu.hidden = true; });
  window.addEventListener('keydown', event => { if (event.key === 'Escape') menu.hidden = true; });
  api.onChanged(apply);
  async function bindForDirect(project, folderToken) {
    const result = await api.add({ groupId: project.id, name: project.name, kind: 'local',
      orchestratorWorkspace: project.serverProject || '', ...(folderToken && { folderToken }) });
    if (!result.ok) {
      if (!result.cancelled) A.toast(result.error);
      return false;
    }
    apply(result);
    return true;
  }
  // A project created from the orchestrator (a group project bound to one of its workspaces) is registered as a
  // project of this app at once — as a cloud project with that binding, no folder to pick — so attachments and
  // single chats work in it from the start (they need a registered project). A local folder can still be chosen
  // later in the workspace settings. Nothing existing is changed: an already registered project is left alone.
  const registering = new Map();
  async function ensureRegistered(project) {
    if (!project || project.configured) return true;
    if (!project.serverProject || !/^group-[0-9a-f-]+$/.test(project.id)) return false;
    if (!registering.has(project.id)) {
      registering.set(project.id, (async () => {
        const result = await api.add({ groupId: project.id, name: project.name, kind: 'remote', orchestratorWorkspace: project.serverProject })
          .catch((error) => ({ ok: false, error: error?.message || String(error) }));
        if (!result?.ok) {
          // Registered meanwhile (another window, an earlier click): fine as long as it is there now.
          const listed = await api.list().catch(() => null);
          if (listed?.projects?.some((item) => item.id === project.id)) { apply(listed); return true; }
          A.toast('项目没能自动建好：' + (result?.error || '未知错误') + '。可在「工作区」里手动添加。');
          return false;
        }
        apply(result);
        return true;
      })().finally(() => registering.delete(project.id)));
    }
    return registering.get(project.id);
  }
  const pickFolder = () => api.pickFolder ? api.pickFolder() : Promise.resolve({ ok: false });
  // One step: pick a folder, the project is named after it (Lite: no settings form in between).
  async function quickAdd() {
    const picked = await pickFolder();
    if (!picked?.ok) { if (picked?.error) A.toast(picked.error); return false; }
    const name = String(picked.path || '').split(/[\\/]/).filter(Boolean).pop()?.slice(0, 60) || '项目';
    const result = await api.add({ name, kind: 'local', folderToken: picked.token });
    if (!result.ok) { if (!result.cancelled) A.toast('没能添加项目：' + result.error); return false; }
    apply(result);
    reportInit(result.init, result.activeProject);
    A.toast(`已添加项目「${name}」`);
    return result.activeProject || true;
  }
  // The project's local folder is gone (moved, renamed or deleted): pick another one for the same project. Its name,
  // VPS folder and orchestrator binding stay; the new folder gets the usual Git setup.
  async function relink(id) {
    const project = snapshot?.projects.find((item) => item.id === id);
    if (!project) { A.toast('找不到该项目。'); return false; }
    const result = await api.update({ id, name: project.name, kind: 'local', remoteCwd: project.remoteCwd || '',
      orchestratorWorkspace: project.orchestratorWorkspace || '', pickLocal: true });
    if (!result.ok) { if (!result.cancelled) A.toast('重新选择文件夹没有完成：' + result.error); return false; }
    apply(result);
    reportInit(result.init, id);
    A.toast('已改用新的本机文件夹。');
    return true;
  }
  // Binds a registered project to an orchestrator workspace (an example project being connected); folder unchanged.
  async function bindWorkspace(id, workspace) {
    const project = snapshot?.projects.find((item) => item.id === id);
    if (!project) { A.toast('找不到该项目。'); return false; }
    const local = D.projects.find((item) => item.id === id);
    if (local) local.serverProject = workspace;
    const result = await api.update({ id, name: project.name, kind: project.kind, remoteCwd: project.remoteCwd || '',
      orchestratorWorkspace: workspace });
    if (!result.ok) { if (local) delete local.serverProject; A.toast('连接主控没有完成：' + result.error); return false; }
    apply(result);
    return true;
  }
  window.AgentDeskProjects = { select, bindForDirect, pickFolder, quickAdd, ensureRegistered, relink, bindWorkspace, openSettings: () => $('#workspaceSettings').click() };
  api.list().finally(() => { document.body.classList.remove('starting'); }).then((result) => {
    if (!result.ok) return;
    apply(result);
    if (result.activeProject && result.activeProject !== A.sess(A.state.active)?.project) openProject(result.activeProject);
  });
})();
