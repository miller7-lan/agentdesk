# 部署记录

每次部署一条，最新的在最上面。只写版本、做了什么、怎样验证、怎样回滚；不写 IP、令牌和密钥。

## 2026-12-05 20:50（北京时间）· 0.11.4：更新下载断点续传；VPS2 的 22622 改由独立 sshd 进程负责

- 客户端：update-transport.js 新增 chunkCache：从 VPS2 读到的每一块（128 KiB）同时写进 userData/update-cache/<文件>/data，chunks 记录块号和 sha256；再次下载时已有的块从本机读、读时重新核对，坏块重新向 VPS2 要；同一块的并发请求只读一次；清单里没有的文件目录自动删除；写不进缓存只是不续传。main.js 的 openFeed 套上缓存，记录 update_download resumed（字节数）；update-cache/version 不比当前版本新时启动即清空。
- VPS2（已生效，备份 /root/backups/sshd-20261205-alt-service/）：22622 从 ssh.socket 移到独立的 ssh-alt.service（`sshd -D -p 22622`，同一套配置）。原因：MaxStartups 按进程计，22 端口每约 12 分钟一次、约 40 秒的连接冲击会连带丢掉 22622 的新连接——Windows 0.11.3 装好后两次直连（11:24、11:36）正好落在冲击时段，退回了 VPS1 备用线路。改后 Windows 12:12 起直连。fail2ban 的 ignoreip 加上自己的设备与 VPS1（备份 jail.local.bak-20261205-ignoreip）。
- 验证：npm test 833 项（826 通过、7 跳过、0 失败）。Windows 真机（Mac 不在线，用户同意改在 Windows 上验证）：①续传代码直接走 Bridge 控制通道读 0.11.3 安装包，读 60MB 停下→再读只向 VPS2 要剩下 106MB、sha512 一致；改坏缓存中一块→只重读 0.1MB。②打包后的测试副本（%LOCALAPPDATA%\Temp 下复制安装目录，换 main.js、update-transport.js，版本号改 0.11.2，挪开 agentdesk-ui-updater 缓存）自动下载 0.11.3：下到 106MB 时下载自己报 network 失败（与上午 0.11.3 首次下载失败相同，0.11.3 就有）→重开测试副本后续传（审计 update_download resumed），续到 111MB、134MB 又各失败一次。
- 下载失败的原因（测试副本加了读取记录）：Windows Bridge 两条线路（VPS1 中转、直连）同时掉线约 7 秒（12:47:29–36），每次读取立即得到 bridge_offline；controlChannelReader 只重试 5 次（约 10 秒）就放弃，回环 feed 断开连接，electron-updater 报 network。VPS1 中转日志显示 vps2-orchestrator-windows 今天每隔几分钟重连一次（另查）。修复：临时错误至少重试 5 次且从第一次失败起 2 分钟内一直重试（间隔最长 5 秒），拒绝类错误照旧立即失败；审计 logger 增加 bytes 标签，resumed 记录续传字节数。更新检查（client_update）同样会碰上 Bridge 断线（测试副本 12:42、12:54 两次启动后检查失败，失败后要等一天才再查）：main.js 的 manifest 对临时错误 1 分钟内重试。
- 修复后的测试副本：12:58:45 检查成功，从缓存的 140560455 字节处续传，12:59:32 下载完成（electron-updater 校验 sha512 通过）。测试副本、update-cache、调试记录已删，挪开的 agentdesk-ui-updater 已放回，原来的 0.11.3 已重新打开。npm test 833 项（826 通过、7 跳过、0 失败）。
- 另查（未改）：VPS1 中转上 vps2-orchestrator-windows 每隔几分钟重连；我连 Windows 的反向通道（15022）有时旧会话占着端口或不响应，结束 VPS2 上的旧会话后 Windows 自动重连。

## 2026-12-05 18:00（北京时间）· 0.11.3 RC（0.11.2 打包失败未发布）

- v0.11.2 的发布运行 47506080420：Windows 打包前的测试有一项失败（合并 feat/wechat-admin 带来的 test/wechat-remote.test.js：`fetch`/`screenshot_save` 返回的保存路径在 Windows 上是反斜杠），Mac 打包成功，上传被跳过；VPS2 没有收到 0.11.2。标签按规则保留不动。
- 修复：orchestrator/wechat/remote.js 返回的相对路径统一用 `/`（微信服务只在 Linux 上运行，实际行为不变）。内容与下面的 0.11.2 记录相同，版本号顺延为 0.11.3。

## 2026-12-05 17:00（北京时间）· 0.11.2：SSH 非 22 端口自动核对主机指纹；开机动画可选新版/原版、不再被多任务线盖住；界面细节修复；修复助手换 AI 重跑（VPS2 已部署）

- VPS2（已部署 repair.js，备份 /root/backups/repair.js.bak-20261205-fallback，已重启 agentdesk-repair）：第一个 AI 在沙盒里一条命令都起不来（日志里 `Failed to create unified exec process` 一类错误，且没执行过 repair 命令、没重试）时，保留它的日志为 agent-<ai>.log，换另一个 AI 重跑一次；过了一半时限不再换。原因：12-03/04 的修复全部卡在 codex 的 os error 13，事后按同样的沙盒复现正常，根因未查明。
- 客户端（分支 fix/ssh-port-fallback，未发版）：非 22 端口且 known_hosts 只有 `host` 记录时加 HostKeyAlias；首次接入的指纹核对同样退回 `host` 记录；agentdesk-enrollment.json 可写 sshPort。背景：VPS2 的 22 端口约每 12 分钟被上千个 IP 灌一次（MaxStartups 丢约 4600 个连接），走 22 的客户端会被挤掉。
- 设备配置（手工）：windows 的 remote.json / windows-bridge.json 端口 22 → 22622（备份 *.bak-20261205-port22622，重启 AgentDesk 后生效）；VPS1 agentdesk-jump 的 permitopen 加上 192.238.238.236:22622（备份 /root/agentdesk-jump-authorized_keys.bak-20261205-22622）。
- 界面（用户在真机 Mac 上逐张截图提出，测试副本逐项截图核对）：流线 .light-links 在多任务线打开时提到 902；节点高亮圈/未开始虚线圈 border-box 居中；重试节点 14px + CSS 圆弧；流线与引导线落在节点高亮圈边上；派遣记录进行中时成员颜色的光沿边框循环；派遣单聊输入框最小高度 62px、已结束时不显示按键提示；多任务线提示行两端缩进；额度与分工去掉组长 Claude 模型补齐长列表、深色下「接手」标签看得清、「自定义」不折行；侧栏删除按钮在高亮条里。
- 分工重构（用户要求并进 0.11.2）：routing.js DEFAULT_ROUTES 每种活四个成员（anyLead 关时仍用旧的 Claude 组长表 CLAUDE_LEAD_ROUTES）；quotaAllows 改为过软线只接排第一的活（替代 keepFor / leadChainQuota）；scheduler candidatesFor 去掉按额度均衡和自动补齐，validateSteps 去掉交叉审查；规划提示改为按 capabilities 顺序。客户端 quota-view 每个成员一个模型下拉、‹ › 调序，去掉 Gemini、补充、自定义、恢复默认；personRouteOrder 每个成员只留一个位置。
- VPS2：已部署 routing.js、scheduler.js、group-stages.js、group-features.js、quotas.js，并去掉 config.json 里旧的 routing 覆盖（改用新默认），备份在 /root/backups/orchestrator-20261205-routing/。部署前确认线上文件与 main 一致、没有运行中的任务。
- Claude 额度显示离线：派活用的登录令牌 12-04 过期（Claude 两天没运行，CLI 只在运行时续期）。手动跑一次最小调用续上；quotas.js 读到过期令牌时自动用 claude-haiku-5-5 做一次一句话调用续期（至多 20 分钟一次）再读。
- 「额度与分工」：刷新在读取中被忽略 → 排队再读并显示「刷新中…」；窗口 1320 宽，可放大铺满窗口（记在本机）。
- 合并所有未合分支（用户要求）：fix/ssh-direct-recovery（走跳板后定时探测直连并自动切回：setProbe 原先拿到的是 Promise 不是函数，探测从没跑过）；codex/qa-0525-followups 只取「组长直接答复后追问带上那次答复」，直接改写项目已由 writeAnywhere 实现；fix/group-delivery-recovery 已被 main 的 native 重连取代，只记合并；codex/terminal-workspace-panel 与 feat/wechat-admin 补回 11-23、11-24 部署记录；feat/wechat-admin 合入微信管理员助理（远程电脑、设备在线提醒、按用户隔离），MCP scope 参数冲突沿用 main 写法。VPS2 微信服务本次未重新部署。
- 验证：npm test 832 项（825 通过、7 跳过、0 失败）；真机 Mac 测试副本截图核对分工界面、刷新和放大，新增修复助手换 AI、HostKeyAlias、注册端口的测试；真 ssh 连 VPS2:22622 只有 `host` 记录时主机公钥校验通过。真机 Mac（/tmp 测试副本，换了 ssh-options.js、enrollment-client.js、onboarding.js、agent-threads.js）：mac-remote.json 改到 22622 后 4 秒直连就绪，ssh 进程带 `-p 22622` 和 HostKeyAlias，单聊模块正常加载。Mac 的 mac-remote.json 已改为 22622（备份 *.bak-20261205-port22622）。开场动画：多任务线界面开着时重启，新版和原版开场播放期间屏幕中心都是 #boot（层级 2000）；「外观 › 开机动画」选原版后启动播放原版。4b70f20：重启后派遣单聊仍是派遣布局，保存的派遣记录没有被拆开。

## 2026-12-03 20:40（北京时间）· 0.11.1：重发 0.11.0

- 0.11.0 的 Windows 打包在测试阶段失败（新测试用了 `sleep` 命令，Windows 没有），没有上传，任何设备都没收到。改为用 Node 自己当替身进程，并像其他主控测试一样在 Windows 上跳过；内容与 0.11.0 相同，以 0.11.1 发布。

## 2026-12-03 20:10（北京时间）· 0.11.0：派遣单聊「终端」接管 + 无项目欢迎页

- 客户端：派遣单聊「终端」按钮（src/agent-threads.js），接管画面复用原生 CLI 终端（src/native-cli.js 的 step 模式；接管中这一条派遣单聊用单聊布局显示终端，src/orchestrator.js syncLancer）；orchestrator/native-cli-ssh.js 新增 openStep / step-handback（走原生 CLI 的 SSH 入口，不经本机桥接：Mac 的桥接副本还是 0.9.0，不会随版本更新）；main.js TUI_OPS 加 step-handback。无项目时的欢迎页（src/app.js、index.html、styles.css、quota-view.js）。
- VPS2（已部署，备份 *.bak-20261203-takeover）：scheduler.js 接管 / 等待 / 交还（takeover_step、handback_step，admin 路由 takeover_launch、takeover_handback），交还前结束接管终端进程（state/takeovers/<task>~<step>.pid）；adapters.js interactiveLaunch（四个成员用同一 CLI、文件夹、沙箱、登录、会话打开交互界面）；agentdesk-cli.js 新 SSH 子命令 step / step-handback，Codex 接管时临时在 homes/codex/.codex/config.toml 信任该步骤的工作副本，退出时删掉。service.js 与 main 一致。
- 验证：npm test 803 项（796 通过、7 跳过、0 失败），新增 test/step-takeover.test.js。真机 Mac（/tmp 下的测试副本，只换了改动文件）跑了两轮群聊任务：点「终端」→ Codex 停下、终端打开同一会话 → 在终端里让它改 calc.py → 「交还给主控继续」→ 成员同一会话接着做完、组长验收通过（106d2e50、de684ef7）。第一轮发现交还前终端没关导致 Codex 分叉新会话、交还说明以英文显示，均已修，第二轮确认会话未分叉（01a23bc3 同时含终端里的对话和交还说明）。
- 未在真机上端到端验证：Codex「信任文件夹」改为写入 config.toml 后不再弹出（单元测试覆盖）；Claude / Grok / Antigravity 的接管（参数由单元测试覆盖）。

## 2026-12-03 18:10（北京时间）· 服务端：组长收尾不再排给成员（只部署 VPS2，客户端不变）

- 起因：Mac 真机测试 e8ceede7——要求「收尾组长自己在 Mac 上写记录」，组长方案却把它排成实现步骤，调度交给了 codex；而且它排在方案里的验收步骤之后，没人再验收。
- scheduler.js：方案可带 leadWrapUp（推送、发布、上传、在项目外写记录等不改项目文件的收尾，以及点名要组长做的事），方案摘要显示「组长收尾：…」；有收尾时一定做最终验收，并把清单交给组长在验收里亲自做；方案里的验收步骤后面还有步骤时，不再当最终验收，最后补一轮 accept-N。acceptance.leadFinishes=false 时行为不变。
- 部署：18:00、18:08 两次重启主控（都无运行中任务），备份 scheduler.js.bak-20261203-wrapup。
- 验证：npm test 800 项 0 失败（新增 test/lead-wrapup.test.js，旧代码 4 项中 3 项失败）；Mac 真机重跑同一任务 0d691218：成员只做 fix-calc，accept-1 由组长亲自在 Mac 桌面写好记录并复跑测试。
- 回滚：恢复 scheduler.js.bak-20261203-wrapup 并重启 agentdesk-orchestrator（再 start agentdesk-home-mount）。

## 2026-12-03 17:00（北京时间）· 0.10.5 清理遗留：反向隧道、「改动」选项、60 天清理修复、本机 30 天标记清理

- 客户端：remote.js 删掉 Windows 旧 SSH MCP 反向隧道（VPS2 早无 windows-tunnel 用户，只会无限重试），状态/诊断去掉 tunnel；群聊输入框去掉已失效的「改动：安全/直接改」和隐藏的 #groupModel；group-git.js pruneOld：每次 group:start 成功后在后台删 30 天前任务的本机标记（start/result/merged/pre/index/before-undo 引用和 save 标签，保留 synced 和分支）。Mac 真机用 CDP 换 index.html、orchestrator.js、live.js 重载：加载正常，群聊输入框只剩 组长模型/思考/方案/自动接手，状态栏正常。
- VPS2（已部署，08:53 UTC 重启主控，当时无运行中任务；备份 cleanup.js.bak-20261203-cleanup）：cleanup.js 把 agentdesk/result/<任务> 当成任务号 result 的无主分支每小时删除（mac 上等待合并的 2a45dd0c 今天被删 15 次）；现在按任务判断，开始快照引用和 group-bundles 跟着任务清，无记录的引用超过 1 天、bundles 超过 60 天才算无主。重启后首轮 pass_done branchesRemoved 0，两个结果分支保留。
- 验证：npm test 796 项 0 失败；线上 dryRun 无待清项。
- 回滚：VPS2 恢复 cleanup.js.bak-20261203-cleanup 并重启；客户端回 0.10.4。

## 2026-12-03 15:45（北京时间）· 0.10.4 重发 0.10.3

- 0.10.3 打包失败：stuck-command 测试读 /proc（Mac、Windows 没有），adapter-finish 两项用 sleep 和 Unix 进程组（Windows 不行）。这些只对 VPS2（Linux）上的主控有意义，改为在其他平台跳过；功能代码未改。v0.10.3 标签保留未发布。

## 2026-12-03 15:39（北京时间）· 0.10.3 派遣单聊完整过程、组长收尾、Codex 群聊可用、检测修复

- 客户端：派遣单聊按各家官方样式显示过程（src/vendor-transcript.js）；状态写清在等什么（stepPhase）；多任务线节点特效、引导到对话、只留一条流动虚线（group.css 隐藏 process-flight 实线）；长时间运行只提醒（:long_running:）；停止后等你决定（文字）。Mac 真机用 CDP 换 9 个前端文件重载验证：加载正常、派遣单聊和过程记录显示正常、引导线只剩虚线。
- VPS2（已按文件复制部署，备份 *.bak-20261203-*；服务已重启，无运行中任务时进行）：
  - scheduler.js：后一个写步骤接前一个的补丁（冲突时该步失败交组长，不再让任务崩溃）；成员报告 failed/partial（有后续依赖时）不算完成；验收/审查不通过时停止后续；accept-N 命名冲突；停止步骤等用户选择；只在本地副本里跑过命令时，超时/重启后可续跑（localActs）；远程命令不按本机 CPU 判卡住、卡住上限放宽到 17 分钟；45 分钟改为提醒（cliHardTimeoutMs 默认 24 小时）；验收由组长收尾和返工（acceptance.leadFinishes，默认开）。
  - service.js：每次 agentdesk 工具调用记录 localActs。
  - adapters.js：Codex 的 MCP 参数带上范围；放行该范围的全部工具（Codex 审批策略为 never，原来第一条命令就被拒）。
  - mcp.js：线上是 feat/wechat-admin 版本（remote_* 工具），只在其上补了「未知方法回 -32601」（Codex 0.173 先发 server/discover）；仓库里的 mcp.js 不含微信工具，部署时不要整份覆盖。
  - 系统：claude-shared-remount.path/.timer —— /root/.claude.json 被改写后立刻刷新 /srv/claude-shared/.claude.json 的单文件绑定（失效会让 Codex 的 bwrap 起不来）。
- 验证：npm test 797 项 0 失败；真实群聊任务 f48e15c9 中 Codex 在 Mac 上跑通 gh 登录检查、推送 fork 分支、建 Release 草稿；组长第 4 轮验收自行核对通过。
- 回滚：VPS2 各文件有 .bak-20261203-* 备份；客户端回 0.10.2。

## 2026-12-03 03:05（北京时间）· 0.10.2 重发 0.10.0

- 0.10.1 的 Windows 打包失败：同一测试在清理时先删文件夹、后关 sqlite，Windows 报 EBUSY。改为先 close 再 rm；功能代码未改。v0.10.1 标签保留未发布（Mac 包已打成但未上传）。

## 2026-12-03 02:35（北京时间）· 0.10.1 重发 0.10.0

- 0.10.0 的打包在 Mac/Windows 上失败：新测试 releaseWorkspace 用 mkdtemp 的原始路径，macOS 的 /var→/private/var 和 Windows 8.3 名让 realpath 检查判为 project_repository_changed。测试改用 realpath；功能代码未改（VPS2 为 Linux，不受影响）。v0.10.0 标签保留未发布。
- 验证：npm test 通过；看 release.yml 两个平台的 build 与 upload-vps2。

## 2026-12-03 02:20（北京时间）· 0.10.0 状态条、动作按钮、删除项目修复与冻结、合并覆盖、成员切换、图例分类

- 断网可见性：src/orchestrator.js 新增状态条（statusTask/nowLine/eventLine/trackConnection）、离线横幅和回来后的补报卡片；真机断网测试（任务 8bb8 accept-10：computer_offline → waiting_computer → 电脑连上后在原会话继续）通过。
- 人工操作按钮：STOPPED_REVIEW（acceptance_limit 等）卡片、proposed steps、通用 needs_review 卡片；retryTask 共用。
- 删除项目：
  - main.js 把 CHAT_AGENTS（Set）当数组用（0.8.18 引入），所有本机项目一删就报错，已修，并加测试防止再犯。
  - windows-native-desktop.js projectBusy 遇到启动失败的会话不再抛错。
  - 确认后服务端 freeze（frozen-project 标记，submit 拒绝，取消运行中任务），再重新取任务清单后 delete，不再出现「项目任务已变化」。
  - releaseWorkspace：项目是该主控位置最后一个时，清掉该位置全部任务和 Git 副本。
  - 单聊工作区（removeCliWorkspace）总是删除。
  - 确认前只在状态行显示核对进度，确认后才弹提示；每秒刷新步骤耗时。
  - 删除期间及之后 15 秒锁住所有删除入口（倒计时）。
  - 服务端以 GPT 直接改在 VPS2 上的 project-delete.js/service.js（批量删分支、超时、removeCliWorkspace、preserveRepository）为底，已收进仓库。
- 合并：group-git.js mergeBack 支持 preferAi（临时索引里把冲突路径换成 AI 的版本，保存点保留你的版本），界面在冲突时询问。
- 新建项目：下拉框列出全部主控位置并标空闲/占用；本机项目的 orchestratorWorkspace 也算占用。
- 成员栏：bundle 补丁让点击调用 onSelectLane；← / → 由 lancer-shell.js 处理并立即重画；高亮跟随选中的泳道；动画加快。Mac 实测切换 8–15ms、点击 <100ms（以前 1.7–3s）。
- 图例与分类：lancer-shell KIND 补上 done/handoff/switch/artifact/fork（以前落成 commit）；改派→handoff、换模型→switch（带 switchTo，图上显示具体 AI，图例用中性 ⇄）；组长验收通过→done（金色星标）；activity.js 识别 Claude compact_boundary 和 Codex 压缩项；去掉 xref 图例。用 VPS2 最近 26 个任务核对：done 7、handoff 48、switch 1。
- 主控（VPS2）已部署：project-delete.js、service.js、scheduler.js、activity.js（备份 *.bak-20261202-17xx-freeze / -release / -compact；部署时无执行中任务，home-mount 仍 active）。
- 验证：npm test 753 通过；Mac 上用解包的测试版（Resources/app，app.asar 临时改名）实测删除、冻结、主控列表、成员切换、图例。
- 回滚：重装 0.9.9；主控拷回备份并重启。

## 2026-12-03 00:15（北京时间）· 0.9.9 全部会话显示你的消息

- 起因：用户问「为什么我或者刚刚机器发的消息没有在全部会话出现」。两个原因：① Lancer 的全部会话（process.js `wk`，lane==="all"）只取与事件对应的消息行，user 行从不进入；② 任务开始后的追加消息只进 `task.userMessages`（publicTask 不公开、也没有时间），客户端只画第一条 prompt 和 guidance。
- 主控：`noteUserMessage()` 替换 5 处 `userMessages.push`，同时记 `userLog [{text, at}]`（最多 50 条），publicTask 公开 `userLog`。已部署（备份 scheduler.js.bak-20261202-1609-userlog；部署前无执行中任务）。旧任务没有 userLog，不回填。
- 客户端：`lancer-shell.js` 把 userLog 画成组长线上的 user 行，放在发送时间之后的第一个事件前（没有则放最后）；`bundle-patches.mjs` 让全部会话合并各线的 user 行并按时间排序。
- 验证：npm test 749 通过；用 CDP Fetch 把新文件换进 Mac 上运行的 0.9.7 窗口，全部会话里出现了用户消息。
- 回滚：重装 0.9.8；主控拷回备份并重启（再 start agentdesk-home-mount）。

## 2026-12-02 23:05（北京时间）· 0.9.8 群聊详情滚动（根因）+ 断网实测

- 滚动根因（Mac CDP 实测）：不是 Cg 插槽，而是 `lancer-shell.js show()` 每次渲染 `giveBack('direct')` 把 #panel 还回 .workbench，`toolElement()` 再借回 .adn-tool，每秒一来一回清零滚动。修复：`giveBack(set, keep)`，任务详情打开时保留 #panel。发版前用 CDP Fetch 拦截把新 lancer-shell.js/process.js 换进运行中的 0.9.7 窗口测试：搬动 0 次，scrollTop 291.5 保持 10 秒。
- 断网实测（task 8bb8b515，mac-5）：VPS2 探测到 Mac 断开后经 admin.sock 发 continue_review；accept-6 调本机工具 → `accept-6:computer_offline` → `waiting_computer`（queued）。Mac 恢复、bridge-mac.sock 重连后 accept-6 重新开始，cliCalls 第 2 次 `resumed: true`（同一 session），5 次本机调用，结论基于 Mac 实测（Node v25.8.0，npm test 20/20）。
- 发现：`computer_back` 用 record=false 保存，时间线不显示；改为续接开始时记录事件。主控已部署（备份 scheduler.js.bak-20261202-1504-back，重启前只有一个 awaiting_approval 的旧任务 63142c06，未执行中）。
- 另：断网后 VPS2 上旧的 root SSH 会话（Mac 反向隧道 15122）一直重传、占着端口，root 的 ClientAliveInterval 900 要约 45 分钟才清；只影响调试用的 `ssh mac`，不影响 AgentDesk 连接（bridge-mac.sock 几十秒内自动重连）。
- 验证：npm test 748 通过。回滚：重装 0.9.7；主控拷回备份并重启（再 start agentdesk-home-mount）。

## 2026-12-02 22:50（北京时间）· 0.9.7 群聊详情滚动（第二次修）

- 起因：Mac 自动更新到 0.9.5 后用户反馈「还是会拉回去」。0.9.5 在 Cg 搬动节点前读 scrollTop，但旧插槽先被 React 移除，面板此时已脱离文档（脱离文档的元素 scrollTop 读作 0），之后 lancer-shell `toolElement()` 先把它挂回 body，再被 Cg 搬进新插槽，所以读到的、还原的都是 0。
- 修复：`lancer-shell.js` 在 document 上捕获 scroll 事件，只记仍在文档里、位于 `[data-agentdesk-owned]` 插槽内的元素位置（`window.AgentDeskScrolled`，最多 40 个）；`bundle-patches.mjs` 的 Cg 补丁改成 appendChild 之后按记录还原。
- 验证：npm test 748 通过；装到 Mac 后用 CDP 复测（scrollTop=300 后观察 5 秒）。
- 另：0.9.6 两次 upload-vps2 都被断开（sshd 受扫描流量影响），release.yml 已加 4 次重试（613439c）。

## 2026-12-02 22:30（北京时间）· 0.9.6 成员标签前加 AI 公司 logo

- 起因：用户要求群聊里成员前加 AI 公司 logo（抠掉背景），更容易分清。
- 客户端：`lancer-shell.js` 泳道对象加 `logo`（LOGO 映射到 `src/avatar-assets/` 的 LobeHub MIT 透明 SVG，codex/grok 按主题选 -dark/-light；你、本机不加）。`bundle-patches.mjs` 两处：会话行 `span.lt` 包成 `.lt-wrap`，标签左侧放 `img.lt-logo`；会话标题 `span.tg` 前加 logo。`group.css` 14px，竖直居中，放在标签外面（避免橙色 Claude logo 落在橙色组长标签上）。
- 验证：npm test 748 通过；发版前在 Mac 上用 CDP 往当前页面插同样的结构预览，34 行 logo 位置一致、竖直居中。
- 回滚：重装 0.9.5。

## 2026-12-02 22:10（北京时间）· 0.9.5 群聊详情滚动不再弹回

- 起因：Mac 截屏 21.51.18，「群聊详情」向下滚动会卡回顶部。CDP 实测：#panelBody 设 scrollTop=300，1 秒内归 0；MutationObserver 看到包含 #panel 的 .adn-tool 每 1–2 秒被重新插入一次（Lancer 的 Cg 插槽 div 重建后 appendChild 把节点搬过去，搬动会清零滚动）。
- 修复：`vendor/lancer-process/bundle-patches.mjs` 给 Cg 的 appendChild 前后保存/还原节点及 .panel-body 等滚动容器的 scrollTop/scrollLeft。插槽为什么每秒重建未追查（后续可查 e8 的 key/条件渲染）。
- 验证：npm test 747 通过 0 失败；装到 Mac 后用 CDP 重复同一测量。
- 回滚：重装 0.9.4。

## 2026-12-02 21:50（北京时间）· 0.9.4 断网后接着做（主控已部署）+ 泳道标题修正

- 起因：用户要求「重新连上网，他能继续本机进行，和没断网效果一样」。之前断网时 local_shell_run 返回 `ssh:<设备>_unavailable`，成员只能凭旧记录给结论（验收用了旧的测试结果）。
- 主控：`service.js` MCP 出口把 `ssh*/relay*_unavailable` 改成给成员的 `computer_offline` 说明（不要猜、做完不需要电脑的部分就结束本轮），并调用 `scheduler.recordOffline` 记到步骤上。`scheduler.js`：`execute()` 本轮结束时步骤有离线记录 → 抛 `computer_offline`；`runStepInner` 把它当等待（步骤回 queued，保留 session），失败也按等待处理；波次里遇到就整任务 `waitForComputer`（queued + `waiting_computer`，不设 notBefore，nextTask 本来只在 Bridge 线路在线时取任务，Bridge 重连 pump）。重入时提示追加 `offlineResumeNote`（列出离线时没做成的操作，要求现在补做并以此为准），完成后记 `<step>:computer_back`。
- 客户端：`orchestrator.js`/`lanes.js` 显示「电脑离线 · 暂停」「电脑已连上 · 接着做」；`group.css` 把 `.lhc > .a` 改成 `.lh > .lhc > .a { display:none !important }`（真机核对 0.9.3 发现被 Lancer 同权重样式覆盖）。
- 验证：新增 test/computer-offline.test.js；npm test 747 通过 0 失败。主控部署前线上 scheduler.js/service.js 与 HEAD 一致，无运行中任务；重启后 orchestrator、home-mount 均 active。
- 回滚：`/opt/agentdesk-orchestrator/{scheduler,service}.js.bak-20261202-1346-offline` 拷回并重启（再 start agentdesk-home-mount）。

## 2026-12-02 21:40（北京时间）· 0.9.3 泳道间距与标题、组长颜色、任务线标题、重连后线路检查

- 起因：Mac 截屏 18.58.37（泳道挤）、21.17.29（组长变紫、像换了界面）；真机测试时侧栏任务线标题显示旧的「calc.py 里…」；断网重连后「主控离线」持续约 4 分钟。
- 客户端：`lancer-shell.js` 输出 `minimumGraphHeight = 事件数 × 36 + 60`（process.js 按画布高度均分节点，原来只有视口高度）；任务线标题取链上最新的非「继续/重新来」请求（`lineTitle`）。`group.css`：`--member-lead` 改为 Claude 橙（深 #eca57d / 浅 #a6502b）；`.lhc > .a` 隐藏（两个 GitTree 组件的列标题重复行）。`orchestrator.js` 线路检查 `control('routes')` 加 15 秒超时，避免断网时挂起的请求一直占着 `checking`。
- 额度接力真机 E2E（0.9.2，mac-5 + ~/Desktop/测试）：VPS2 临时把 codex.bin 换成一次性故障脚本，Codex 干 150 秒后报额度用完 → `impl-cli:reassigned:codex->antigravity:quota`，`step.handoffs` 列出 4 个改动文件；Antigravity 先 `git status && git diff`、读文件、跑测试，只小改 cli.js/cli.test.js（接着做，没有重做）。断网测试：Mac 断网期间第 3 轮验收照常完成（Mac 上的命令报 `ssh:mac_unavailable`，组长用前几轮记录判断），重连后事件补齐，任务未重跑。该任务因「返工时快照不跟上用户已合并的改动」三轮未过（已知缺口，未修）。测试后 config.json 已从 config.json.bak-20261202-faulttest 还原并重启主控。
- 验证：新增 lancer-lines 测试（任务线标题、最小画布高度）；全量测试 0 失败。VPS2 无改动。

## 2026-12-02 20:45（北京时间）· 0.9.2 重发 0.9.1（修正偶发测试）

- v0.9.1 发布运行 Mac 打包的 npm test 失败：`group-branches.test.js`「two writers on their own branches」peak 1 !== 2——两个写入步骤用固定 50 ms 窗口判断是否同时运行，Mac 打包机建第二个工作区慢于 50 ms。0.9.0 和本机都通过。改为等另一写入者开始（最多 5 s）。0.9.1 未上传，标签保留不动。VPS2 无改动。

## 2026-12-02 20:30（北京时间）· 0.9.1 群聊消息 Markdown 渲染

- 起因：Mac 截屏 20.08.56（派遣记录「Grok Build · 组长派遣」）——组长返工要求露出 `**验收结论**`、反引号、「- 【重要】」，且挤成一段。原因：Lancer 时间线气泡把 `A.nativeBody ?? A.text` 当纯文本输出。
- 客户端：`bundle-patches.mjs` 新补丁——消息有 `html` 时用它渲染（className `tx tx-md`）；`lancer-shell.js` 对含 Markdown 的消息用 `window.__live.md()`（先转义再排版）生成 `html`，运行中的实时文本仍是纯文本；`live.js` `md()` 支持一个段落里混排普通行和列表、列表项的缩进续行；`group.css` 加 `.tx-md` 样式。
- 验证：md() 用真实返工文本核对输出（含 `<script>` 被转义）；全量 752 项 0 失败。VPS2 无改动。

## 2026-12-02 20:00（北京时间）· 0.9.0 额度接力（群聊步骤级交接 + 单聊额度用完提醒）

- 起因：用户提出三个方向（持久化任务板 / 项目记忆 / 额度接力），对照代码后先补额度接力：群聊换成员时 `delete step.session`，接手的 CLI 不知道前一个做到哪，从头重做。
- 服务器：新增 `orchestrator/step-handoff.js`（读步骤日志尾部 512 KB，用 activity.js 解析出命令/结果、改动文件、报错、最后一段话，加上工作区 git status，脱敏后拼成 ≤6000 字的交接说明，不调用模型）；`scheduler.js` `execute()` 撞额度/登录失效换人时生成交接说明附在原提示后，记录到 `step.handoffs`，公开快照只给 from/to/reason/at/fileCount。
- 客户端：`src/lanes.js` 改派节点显示「已把进度交接（N 个改动文件）」；`src/quota-view.js` 每次读到额度发 `agentdesk:quota` 事件；`src/native-cli.js` 当前 AI 额度 ≥100% 时提醒一次（每单聊 30 分钟内最多一次）点「转交」。
- 验证：新增 test/step-handoff.test.js（真实 git 工作区：codex 改文件后报额度用尽 → antigravity 收到含改动路径、命令、失败输出的交接说明；密钥脱敏；长度上限）；全量 752 项 0 失败。
- VPS2：复制 scheduler.js、step-handoff.js 到 /opt/agentdesk-orchestrator（备份 scheduler.js.bak-20261202-handoff），部署前确认没有进行中的群聊任务，重启 agentdesk-orchestrator 并拉起 agentdesk-home-mount。回滚：还原备份、删 step-handoff.js、重启。

## 2026-12-02 19:35（北京时间）· 0.8.19 群聊信息分层（成员汇报卡片、过程折叠、真实命令）与 GitTree 节点修正

- 起因：Mac 截屏 19.16.05（0.8.17 Grok 派遣记录）——组长返工派遣是一整段英文模板加冒号拼接的发现，命令只显示 `group_shell` ×7。用户定：隐藏内部编号和工具名；结果由成员按格式交汇报；过程默认折叠；派遣记录和群聊主时间线都改；返工节点单独样式。
- 服务器（`scheduler.js`、`activity.js`、`service.js`）：成员步骤（scout/implement/research 等，不含 review/accept/triage）提示末尾加 `MEMBER_REPORT`，回复里的 ```agentdesk-report 块解析成 `step.report`（逐字段检查，坏块忽略）并从 output 去掉；返工步骤另存中文 `brief`（`reworkBriefText`）和 `reworkAfter`；公开快照 `brief` 只取字符串（验收步骤的对象 brief 不再外泄）；在你电脑上运行命令的记录存实际脚本首行和前 2000 字（`command`/`script`），不再只存 `group_shell`。
- 客户端：`src/lanes.js` 新增 `workLine`/`mergeRuns`/`reworkBrief`/`stepCard`/`home`；节点：`accept-N`/`rework-N` → 「验收/返工 · 第 N 轮」，未命名步骤用指派首句，rework 判定改 `kind: 'rework'`（fail=false），额度改派后补「接手执行」开始节点，返工依赖要求返工的验收。`src/lancer-shell.js` 交接来源取最晚完成的依赖；成员完成行显示卡片；错误码前缀翻成文字。`src/agent-threads.js` 过程折叠、卡片、中文返工派遣。Lancer 包：`bundle-patches.mjs` 给打包好的 `process.js` 加 `rework` 图标（橙色盾牌）、图例和标签，`build.mjs` 重新打包时自动再打。测试：用真实任务夹具断言 5 处节点修正；新增 `test/member-report.test.js`；更新 3 个按 0.8.17 行为写的旧断言。本地 750 项，743 通过、7 跳过。
- VPS2：线上三文件与 main 一致（无漂移），维护排空（无运行任务）后替换，重启、关闭维护。回滚副本 `/var/backups/agentdesk/{scheduler,activity,service}.pre-0.8.19.20261202T113352Z.js`。成员汇报从部署后的新步骤开始出现。

## 2026-12-02 19:10（北京时间）· 0.8.18 完成任务不再显示「有失败」、派遣记录阶段总结、Grok 续跑锁、删除项目进度

- 起因（Mac 0.8.17 验收截图）：群聊 2「整机全局扫描」任务已验收通过，GitTree 三条泳道仍显示「有失败」；Grok 派遣记录结束后没有总结；Grok 一次卡住记了两次失败。查任务 `14182802` 事件：09:34:31 无输出 10 分钟被停（stalled）→ 4 ms 后续跑原会话 → Grok 报 `Session ID … is already in use`（旧进程还持有会话目录的锁）→ 换 grok-4.7-build-fast 完成。Codex 只是额度用尽改派；组长泳道的「失败」是一次验收返工。
- 客户端：`src/lanes.js` 失败节点标 `recovered`（任务完成，或该步骤后来完成），泳道状态只看没补上的失败，补上的写成「完成 · 返工 N 次 · 重试 N 次」；额度/忙改派不算错误节点。`src/lancer-shell.js` GitTree 同样规则。`src/agent-threads.js` 派遣单聊最后一条下加「阶段总结」（每步结局 + 群聊任务结论）。删除项目：`project-deletion.js` 分阶段回调，`main.js` 发 `projects:removeProgress` 给窗口（第 N/6 步），提示常驻到结束；单聊服务预览/删除并行、Codex 会话 6 个一批并行；审计 `project_delete_timing` 记每步毫秒。测试新增 `test/group-recovered-failures.test.js`（用该任务脱敏后的真实事件）。本地 742 项，735 通过、7 跳过。
- VPS2：维护排空（ready、无运行任务）后替换 `scheduler.js`（与 main 一致）；`adapters.js` 只在线上版本上打本次补丁（保留线上直连项目 Windows 写工具的定制）——`runAdapter` 结束时等进程组退出（最多 5 秒）；scheduler 续跑遇到 `already in use` 等 5 秒再试一次、不记失败。重启后关闭维护。回滚副本 `/var/backups/agentdesk/{scheduler,adapters}.pre-0.8.18.20261202T110929Z.js`。

## 2026-12-02 18:54（北京时间）· 0.8.17 群聊派遣、失败轨迹与 Grok 恢复

- 发布提交 `585a264`。本地 739 项测试，730 通过、9 跳过。[main 三平台 CI](https://github.com/miller7-lan/agentdesk/actions/runs/46861559384) 和 [0.8.17 发布](https://github.com/miller7-lan/agentdesk/actions/runs/46861560040) 通过。Windows 覆盖安装检查通过。作为参考的 Windows 回环差分下载用例报 `Cannot read properties of null (reading 'request')`。
- VPS2 主控空闲后进入维护，只替换 `adapters.js`，保留 VPS2 原来针对单聊工具的定制。重启并关闭维护，服务已恢复接单。使用同一个隔离测试会话再问上一轮的验收代号，Grok 成功读回。回滚副本 `/var/backups/agentdesk/adapters.pre-grok-resume.20261202T102533Z.js`。
- 生产源 `latest.json` 已指向 0.8.17。Mac 和 Windows 安装包及两份 blockmap 的大小和 SHA-512 均与清单一致。Mac 实际从 0.8.16 应用内更新到 0.8.17，审计为 `installed`，新进程运行，`codesign --verify --deep --strict` 通过，回滚备份 `~/AgentDesk-backups/AgentDesk-0.8.16.app`。Windows 真机本轮未验收。
- 回放真实群聊时间线核对派遣页、Codex 额度改派、失败及返工节点。启用常规动态效果时新验收节点飞入，开启减少动态效果时无飞入。增加阶段时有少量旧交接动画重播，记录待复核。

## 2026-12-02 16:42（北京时间）· 0.8.16 群聊合并、本机验证与泳道修复

- 发布提交 `7628021`。本地 736 项测试，727 通过，9 跳过。临时仓库核实忽略文件碰撞阻止合并、撤销恢复部分暂存、占用目标分支时阻止改引用、同名项目缓存隔离。IPC 测试中同一次验证上报两次、命令只执行一次，运行期间重启门禁显示忙。浏览器验证 Claude 成员归属和直接答复事件数。
- [三平台 CI](https://github.com/miller7-lan/agentdesk/actions/runs/46842020731) 最终通过。首次 macOS 运行的双成员并行用例及第一次重跑的桥接权限用例各失败一次；同提交标签 CI 首次通过。[正式发布](https://github.com/miller7-lan/agentdesk/actions/runs/46842028473) 与 Windows 覆盖安装检查通过。VPS2 生产 latest.json 指向 0.8.16，重新读取两个平台的安装包及 blockmap，四份文件的大小及 SHA-512 与发布清单一致。
- 本机 Mac 从 0.8.13 经应用内更新到 0.8.16，安装审计为 installed，新进程已启动，codesign 严格校验通过。回滚备份在 `~/AgentDesk-backups/AgentDesk-0.8.13.app`。Windows 更新包已上架；配置的 Windows 真机离线，未确认安装。主控和 Bridge 服务代码本次无变更。

## 2026-12-02 13:58（北京时间）· 0.8.15：群聊多个写的成员各自分支并行、集成分支逐个合并（GROUP-SSH-BRANCHES 第 7 节第 5 步；VPS2 + 客户端）

- VPS2：只换 `scheduler.js`（`integrate`/`commitWorktree`/`integrateWriters`/`sandboxWriteSlot`、`SANDBOX_WRITERS_RULE`、`WRITER_BRIEF`/`REVIEW_BRIEF`、验收工作目录取集成结果、结果说明去掉沙盒路径）。所有由调度器执行的 Git 都 `core.hooksPath=/dev/null`、不签名、固定身份。部署前确认没有运行中的任务；备份 `/root/backups/agentdesk-deploy-0.8.15-20261202-135422/`（另有 `scheduler.js.bak-20261202-135422`）；重启 orchestrator 后 `systemctl start agentdesk-home-mount`，两者 active、无 warning。去路径的小修随后同法再装一次。
- 客户端：只加 `integration_conflict` 的中文说明。
- 0.8.14 发布核对：运行 46819952821 各步成功，VPS2 收到 4 个文件 sha512 一致，`latest.json` = 0.8.14。
- 真机链路实测（以 mac 设备身份、真实 CLI、临时仓库、工作区 mac-5）：要求「两件互不相干的事」→ 组长拆成 `api-version`（Codex）和 `web-title`（Antigravity），两步同一秒开始并行 → 集成分支上两个合并提交 → 组长验收 → `merge_ready` → 合并回本机一个提交，两处改动都在 → `apply` = completed/merged；测试数据已清掉。发现提交说明带沙盒路径，已修。
- 验证：`npm test` 734 项，fail 0（新增 `test/group-branches.test.js` 3 项：两人各改不同文件并行合并、同一行冲突交回原作者解决后合并、冲突标记没清算冲突且三轮后停下）。
- 没有验证：真实 CLI 下的冲突解决（只在测试里用替身 CLI 验证过）。

## 2026-12-02 13:49（北京时间）· 0.8.14：群聊本机验证执行器（GROUP-SSH-BRANCHES 第 7 节第 4 步；VPS2 + 客户端）

- 主人要求：「现在一起全做了」「注意按照文档规划的落地」——按文档第 7 节顺序做，这一版是第 4 步。
- 客户端：项目设置加「本机验证命令」「本机验证时机」（`app-config.js` 校验：一行、≤500 字符；时机 auto/always/never）；`group:start` 把时机随 `group-put … verify=<时机>` 送去（没写命令时 `none`）；新 `group-verify.js`（共享对象克隆的副本 `~/AgentDesk 验证/<项目>/副本`、去掉令牌类环境变量、Mac `sandbox-exec` 挡 §4 密钥位置和应用数据目录、超时/取消/实时输出、依赖目录保留）；`main.js` `group:verify`（排队一次一个）经 `group-verify` 送报告；界面验证卡片（实时输出、取消、重新验证、两次没通过后「仍然合并」）。
- VPS2（先于客户端部署，旧 VPS2 会拒绝新参数）：`group-transfer.js`（`group-put` 可带 `verify=`，存 `<任务>.start.json`；新 `group-verify` 收报告存 `<任务>.verify.json`，字段白名单、≤256 KB）、`agentdesk-cli.js`（放行 group-verify）、`scheduler.js`（`adoptStartSnapshot` 读时机；「按需」时验收提示加 `LOCAL_VERIFY_QUESTION`；结果做好后需要验证则 `verify_pending`；`tick` 收报告：通过 `merge_ready`，没通过把命令和输出尾部作为验收意见返工，第二次没通过 `verify_failed`，可仍然合并；`publicTask` 带 `verification` 摘要）、`review.js`、`summary.js`（验收简报带上次本机验证结果）。只替换这 5 个文件（`install -m 0644`，逐字节核对），没跑 install-ubuntu.sh，配置未改；重启 orchestrator 后 `systemctl start agentdesk-home-mount`，两者 active、无 warning。备份 `/root/backups/agentdesk-deploy-0.8.14-20261202-134429/`（另有同目录 `*.bak-20261202-134429`）。
- 真机链路实测（VPS2 上以 mac 设备身份走 agentdesk-cli，临时仓库，工作区 mac-5，真实 CLI）：`group-put … verify=always` → 组长规划 → Codex 修 → 验收 → `verify_pending`；`group-get` → 副本里跑一条故意要求 `calc.VERSION` 的命令 → 退出码 1 → `group-verify` → 调度器收报告 → `rework-1`（成员拿到输出加了 VERSION）→ 新结果 `verify_pending` 第 2 轮 → 通过 → `merge_ready` → 合并（一个提交）→ `apply` = completed/merged。项目文件夹在验证期间状态、分支、worktree 都没变。测试 ref、worktree、结果包已清掉。
- 验证：`npm test` 731 项，fail 0（新增 `test/group-verify.test.js` 7 项：环境变量、Mac 沙盒规则、组长判断解析、副本不碰项目、报告传输、调度器返工再验证闭环、时机规则）。
- 没有验证：Mac 上 `sandbox-exec` 实际挡住密钥位置、界面卡片的样子（要装上 0.8.14 后在 Mac 上配验证命令发一条群聊）；Windows 上的验证。

## 2026-12-02 13:24（北京时间）· 0.8.13：新界面拖文件进不去、项目文件夹不在时报 ENOENT、重新来显示重复（只发客户端）

- 主人截图（Mac 0.8.11）：群聊任务失败「ENOENT: no such file or directory, realpath '/Users/…/Desktop/AgentDesk 0.5.25 验收'」，同一句要求显示两遍；另说「照片也拖不进去」。
- 拖不进去：新界面 `#lancerShell` 挂在 `<body>` 上、原来的 `main.center` 被隐藏，`live.js` 只认 `main.center` 里的拖放，所以拖到新界面上被当成窗口外（dropEffect none）。在 VPS2 上用 Xvfb 跑本版应用、经调试端口发真实拖放事件复现：0.8.11 代码输入框为空；修复后拖到对话、输入框、右侧面板都填入路径，提示遮罩出现在新界面上；单聊里也能接住。
- 文件夹不在：Mac 上该项目文件夹已不存在（桌面现在只有截图）。`group:start` 发现本机项目文件夹不在时返回 `project_folder_missing`，界面直接说明并不发送；`textOf` 把「ENOENT … realpath/stat '<路径>'」译成「找不到文件夹「…」：它被移动或删除了…」；对话里的失败行先用译文。
- 重新来：带「（上一次没完成：」的回复任务在对话里显示「让组长重新来」，起点标「你 · 重新来」。
- 实测：Xvfb 下注入运行中/失败/重新来的任务截图核对——实时消息、失败中文说明、重新来标签都正确；新主进程能正常启动。
- 验证：`npm test` 724 项，fail 0（新增 1 项）。主控不变。

## 2026-12-02 13:07（北京时间）· 0.8.12：等你处理的群聊任务不再挡更新；0.8.11 Mac 手动装好并实测群聊（只发客户端）

- 现象：主人说 Mac「下好了，但卡住了」。Mac 审计日志 `update_install deferred`；VPS2 `open_tasks` 显示这台 Mac 有一个 2026-12-01 的群聊任务停在 `awaiting_approval`（方案没确认），门禁把所有未结束任务都算忙，所以永远装不上。Windows 也有一个 `awaiting_details` 的任务同样会挡。
- 处理：Mac 上由 VPS2 经 `ssh mac` 手动装 0.8.11（zip sha512 与清单一致，`codesign --verify --deep` 通过，旧版留在 `~/AgentDesk-backups/AgentDesk-0.8.7.app`，app 在 `~/Applications`）；启动正常、连接 ready、`update_check current`。
- 修复（`update-gate.js`）：`awaiting_details`、`awaiting_approval`、`needs_review` 不算忙（任务留在 VPS2，重启后照旧）；`docs/AUTO-UPDATE.md` 同步。注意 0.8.11 及以前还是旧规则，升到 0.8.12 这一次仍会被那两个任务挡住。
- 群聊实测（VPS2 上以 mac 设备身份走真实链路，临时仓库，工作区 mac-5）：开始快照 → `group-put` → 组长规划 → Codex 修改并跑测试 → 组长验收 → `merge_ready`（约 70 秒，Bridge 未参与）；按 2.5 秒轮询 `task_activity`，规划、成员、验收每条命令和修改都实时出现，修改路径映射成本机路径（VPS2 路径映射后残留 0）；`group-get` → 合并（保存点 + 一个提交，期间的本机改动保留，通知数据列出 2 个文件、无密钥/敏感项）→ `apply` = completed/merged → 撤销回到合并前。测试的 ref、worktree、结果包已清掉。
- 验证：`npm test` fail 0。
- 没有验证：Mac 界面里实际看到的样子（无法远程截屏），要主人在 Mac 上发一条群聊确认。

## 2026-12-02 11:02（北京时间）· 0.8.11：群聊实时显示云端成员在做什么，路径映射到本机（只发客户端）

- 主人要求：群聊里要在本地客户端实时显示服务器 CLI 具体做了什么，信息映射到本地，参考之前的展示。
- `src/orchestrator.js`：正在跑的步骤（和组长规划）不用点开，群聊开着时每 2.5 秒取一次 `task_activity`（`lancerLive`/`liveTimer`，窗口隐藏时不取）；取回的记录里 VPS2 路径换成本机路径：`…/agentdesk-orchestrator/worktrees/<任务>/<步骤>/` → 任务开始快照的 Git 根目录（`localStart.root`，0.8.11 起记下）或项目本机文件夹，`…/mounts/<设备>/` → `~/`。派遣记录（`activity-view.js`）同样映射。
- `src/lancer-shell.js`：运行中的步骤在对话里多一条实时消息（`liveText`：最近 6 条命令/修改/工具 + 最后一句话），在成员自己那栏和组长那栏（默认栏）都显示；步骤结束后消失，换成原来的成员汇报。
- 验证：`npm test` 723 项，fail 0（新增 1 项）；路径替换用 VPS2 上真实的步骤日志核对过（`cd …/worktrees/<任务>;`、`…/<步骤>/calc.py` 都换成本机路径）。主控不变。
- 没有验证：真机上看实时刷新的效果（需要在 Mac/Windows 上跑一个群聊任务）。

## 2026-12-02 10:03（北京时间）· 0.8.10：合并两个推送 + 合并通知与 §4.1 第 4–6 条（只发客户端）

- 合入 `claude/sharp-brown-0fzzdv`（a4c8e0f，设计文档加 §4.1 八条安全措施）和 `fix/mac-probe-and-continue-failed`（5b01dd7）。lancer-shell.js 有一处冲突：保留只显示你打的字（`typed()`），同时用 5b01dd7 的「你 · 需求」标签和需求详情。
- 合并后的 `orchestrator/scheduler.js` 和 VPS2 线上 `/opt/agentdesk-orchestrator/scheduler.js` 逐字节相同（线上那处「失败任务可以继续」的改动就是 5b01dd7），**主控不用重新部署**，线上与 main 不再有差异。
- 客户端：合并前检查 AI 改动（`group-git.js` `inspectResult`）：指向项目外的符号链接不合（其余照常）、新增行扫密钥（只记文件和行号，不记内容）、点名安装/构建脚本、Git 钩子、CI、依赖改动；合并后通知里列出改了哪些文件和这些提醒，带「撤销这项任务的改动」。
- 验证：`npm test` 722 项，fail 0（新增 1 项，Windows 跳过符号链接用例）。
- 没有做：推送前再提醒一次密钥（群聊里还没有推送入口）；§4.1 其余几条和第 7 节第 4–7 步。

## 2026-12-02 10:10（北京时间）· 0.8.9 = 0.8.8 重发

- v0.8.8 的 Windows 测试失败：Windows 的 Git 默认 autocrlf 让测试比对的文本带 \\r；调度器端到端测试只在 VPS2 上有意义。测试仓库关 autocrlf，调度器测试在 Windows 上跳过。

## 2026-12-02 09:40（北京时间）· 群聊改造第 1–3 步第一版：主控（已部署）+ 0.8.8 客户端

- 依据 docs/GROUP-SSH-BRANCHES.md（用户新设计）。新文件 group-git.js（应用：开始快照、增量 Git 包、保存点 + 一个提交合回、撤销）、orchestrator/group-transfer.js（VPS2：group-put / group-get，经设备 CLI 钥匙，只能用自己设备的工作区）；scheduler.adoptStartSnapshot / buildResult（merge_ready，apply = 已合并），开关 groupFeatures.sandboxBranches。
- VPS2：已部署 scheduler.js（在线上版本上打补丁，保留线上未合并的「失败任务继续」改动）、agentdesk-cli.js、group-features.js、group-transfer.js，config.json 打开 sandboxBranches；备份 *.bak-20261202-sandbox。重启主控两次（当时没有在跑的任务），随后启动 agentdesk-home-mount。
- 验证：npm test 全过（新增 group-git 5 项、group-sandbox 2 项）。真实运行：用临时仓库经线上 agentdesk-cli 以 mac 身份 group-put 到空闲工作区 mac-5（换 windows 身份被拒），admin 提交 start_plan → Claude 规划、Codex 改、组长验收 → merge_ready（约 1.5 分钟，没有 Bridge 调用）→ group-get → 合回（保存点 + 一个提交，期间的本地改动保留）→ apply = completed/merged → 撤销回到合并前。第一次结果里混进了 __pycache__/*.pyc，已加过滤并重测通过。测试用的引用、worktree、结果包已清理。
- 回滚：config.json 关掉 sandboxBranches 并重启（旧客户端和关掉开关时走原来的 Bridge 快照）；或换回 *.bak-20261202-sandbox。

## 2026-12-02 09:20（北京时间）· 0.8.7 = 0.8.6 重发

- v0.8.6 标签的 Windows 测试失败（新测试用 path.resolve 在 Windows 得到 D:\\ 路径），未上传。改用 path.posix，Windows 上跳过 bash -n。

## 2026-12-02 08:50（北京时间）· 0.8.6 客户端（Mac 自己装更新、群聊不再多开任务线、拖文件填路径）

- 起因：用户 Mac 反馈。Mac 一直停在 0.8.4：0.8.5 已下载，但未签名 Mac 版只能手动替换，01:45–02:01 反复重启也没装上（审计里 update_download ok 后又是 available）；所以 Mac 也缺 0.8.5 的「组长答复不显示」修复，看到的信息比 Windows 少。群聊里「继续」「让组长重新来」各自成为新任务，左侧多出任务线，像新开群聊；派遣记录也一条条列在侧栏。
- 改动：mac-self-update.js（退出后解压、codesign --verify、旧版留 ~/AgentDesk-backups、替换、去隔离、重新打开；失败回退旧版），updates.js macReplace 走原有的任务闸门与待验证记录；lancer-shell.js 按 replyTo 把后续任务并进同一条任务线、只显示用户打的字、派遣记录折叠；live.js/orchestrator.js 群聊拖入填本机路径（Shift 上传）；native-cli.js + native-cli-ssh.js（整台电脑挂载时 computer:true）CLI 单聊拖入填路径。
- 验证：npm test 全过；新增 test/lancer-lines.test.js、updates.test.js 两项。
- VPS2：未改动。
- 回滚：Mac 旧版在 ~/AgentDesk-backups/；或发下一版。

## 2026-12-02 00:55（北京时间）· 群聊真机全程跟踪的修复：主控（已部署）+ 0.8.4 客户端

- 跟踪方法：Windows（18133）0.8.2 上新建测试项目「AgentDesk群聊测试」（桌面，绑定 windows-2，用户手动选的文件夹），从输入框发需求，VPS2 每 2 秒读主控事件，CDP 读界面。最终一轮：规划 → 初始化项目 → 快照 → 方案 → 确认 → 4 个只读步骤（Grok、Antigravity）→ 写 md → 验收返工一次 → 通过 → 补丁待审。
- 主控修复（已部署，排空/备份/重启/doctor/解除维护）：① 项目不是 Git 仓库时规划前先建空的主控仓库（删项目后 spawn git ENOENT，备份 scheduler.js.bak-20261202-emptyrepo）；② 组长给每步选的模型只给它点名的成员，步骤因额度改派时不再带原模型导致 invalid_plan（Codex 96%），认不出的模型丢掉而不是整个方案失败（.bak-20261202-planmodel）；③ 上次失败原因：VPS2 系统错误注明不是用户电脑的问题，invalid_plan 不再被说成「读取本机项目出错」；验收/复查意见用用户的语言（review.js，.bak-20261202-meaning）。
- 0.8.4 客户端：样式隔离（文字重叠的根因）、泳道按成员、派遣记录回到菜单、补丁「查看并应用」与任务详情面板、真实时间、去掉内部路径、状态区分、Windows 标题栏。npm test 704 通过 0 失败；本地示例无头浏览器截图核对。
- 未处理（用户说明是自己的设计）：桌宠位置、背景大字。

## 2026-12-02 00:00（北京时间）· 0.8.3 空闲 CLI 单聊不挡更新（只发客户端）

- 0.8.2 发布完成，VPS2 四个文件 sha512 一致。
- 0.8.3：更新前检查原来把所有连着 VPS2 的 CLI 单聊算作忙（用户反馈「CLI 单聊仍连着 VPS2（4 项）」卡住更新，4 个都空闲）。改为只算 30 秒内终端仍有输出的；空闲的断开后下次接着原对话（native-cli-ssh.js activeCount，main.js 提示文字）。
- 验证：npm test `# fail 0`。VPS2 不改动。

## 2026-12-02 00:10（北京时间）· 0.8.2 只保留新界面，单聊进新界面（只发客户端）

- 内容：删除经典界面开关、旧标题栏、旧侧栏和左分隔条及其代码、样式（约 53 条 CSS 规则）；单聊和空状态也在多任务线界面里显示（中间放原单聊区和工作区面板）；旧侧栏的入口搬进两层菜单（新建项目、额度、工作区/诊断/更新/主控线路/外观/深浅色、项目 ··· 菜单、删除群聊、单聊右键与重命名、Ctrl+K）；状态栏保留；额度悬停卡片颜色变量补到 .hovercard；Esc 在菜单打开时只关菜单。
- 客户端同时带上 0.8.1 里的 store.js/rpc.js 修复（本机 Bridge 删除项目不再整表读入；更新分块不再缓存）——Windows 18133 本机 bridge.sqlite 294 MB，删除「种子」卡在本机清理即此原因。
- 验证：npm test `# fail 0`（701 通过，7 跳过）；本地示例无头 Chromium：启动直接进单聊模式（二级菜单、单聊高亮）、新建群聊切群聊模式、点单聊回单聊模式、Ctrl+K、深色主题，无脚本错误。真机待验证。
- VPS2：不改动。

## 2026-12-01 23:05（北京时间）· VPS2 主控：删除项目内存溢出修复（store.js、rpc.js，已随 0.8.1 合入 main）

- 现象：Windows（18133）删除「种子」失败（remote_cleanup_failed），主控 22:47、22:50 两次 JavaScript heap out of memory 崩溃，与两次删除请求时间对应；删除计划残留在客户端，导致「连接主控」被拒。
- 原因：project-delete 最后一步 store.deleteTaskMessages 把 sent/received/streams/grants 整表读进内存再筛选；received 里缓存了 24 小时内的更新包分块回复（client_update_read，约 3.3 万条、533 MB），任何项目删除都会撑爆堆。
- 修复：deleteTaskMessages 改为一条 SQL（json_each 匹配 taskId），空列表直接返回；client_update_read 与额度查询一样不缓存回复（两端都不再存分块数据）。测试：npm test 新增用例；真实数据库副本上旧代码在 300 MB 堆限制下崩溃，新代码堆占用约 5 MB（扫表约 10 秒，旧缓存 24 小时内自然过期后变快）。
- 部署：维护模式排空（无运行任务）→ 备份 *.bak-20261201-oom → 复制 store.js、rpc.js → 重启主控 → doctor 正常 → 解除维护；重启后手动启动 agentdesk-home-mount。
- 回滚：拷回 /opt/agentdesk-orchestrator/{store,rpc}.js.bak-20261201-oom 并重启主控。

## 2026-12-01 23:25（北京时间）· 0.8.0 Windows 真机验证 + 0.8.1 修复项目重复（只发客户端）

- 0.8.0：首次上传在 60 秒时被断开（GitHub 到 VPS2 网络临时不通，fail2ban 未封 GitHub 地址），重跑 upload-vps2 成功；VPS2 四个文件 sha512 一致。
- Windows 真机（`windows`，18133）：原装 0.5.16（下载过更新但没点安装）。传入安装包（sha512 与 VPS2 一致）后静默安装 0.8.0，带仅本机监听的调试端口启动，经 SSH 隧道操作：打开群聊直接停在「种子」二级菜单，返回、进入、Esc 返回正常，单聊 4 个、成员头像 4 个，无脚本错误。测完以普通方式重新启动（调试端口已关）。
- 发现：① 「种子」在项目列表里出现两次——orchestrator.js 把本机保存的群聊项目绑定加进列表时没查重，配置里已有同一项目就重复，经典侧栏和新菜单都显示两次。0.8.1 修复。② 这台电脑 22:48 起删除「种子」失败（remote_cleanup_failed），config.json 里留着 deletionPlan，「连接主控」被拒（项目清理尚未完成），群聊退回本地示例；未处理，等用户决定。③ 这台电脑背景图较亮，玻璃卡片透明度低时背景大字透进对话区，影响阅读。
- 0.8.1 验证：npm test `# fail 0`。VPS2 不改动。

## 2026-12-01 23:10（北京时间）· 0.8.0 群聊多任务线界面 + 左侧两层菜单（只发客户端）

- 内容：合入分支 `claude/sharp-brown-0fzzdv`（群聊改用旧版 Lancer 的多任务线界面，见 docs/LANCER-UI.md），并实现其中已定未做的左侧一级、二级菜单：一级全部项目（搜索、运行中圆点、未读数、群聊任务数 · 单聊数），二级一个项目的群聊（当前群聊下展开任务线）、单聊、新建群聊/单聊、成员头像；进出滑动 0.32 秒、各行依次浮现，减少动态效果时不播放。`entry.tsx` 加 `sidebar` 插槽并重新打包 process.js（process.css 重新打包后不变）。
- 验证：npm test `# fail 0`；本地示例（无主控）用无头 Chromium 走了打开群聊 → 提需求 → 返回一级 → 进别的项目 → 新建群聊 → 打开单聊（离开多任务线界面），浅色、深色各截图一次，无脚本错误（只有已知的 shiki WebAssembly 被 CSP 拒绝，代码块无高亮）。Windows 真机验证见发布后记录。
- VPS2：服务器不改动。
- 回滚：设备装回 0.7.2，或在界面右上角点「经典界面」。

## 2026-12-01 16:30（北京时间）· 0.7.1 修复助手：Mac 实测与修正（服务器侧已部署）

- Mac 端到端实测（测试单聊会话记录故意写错 projectId，触发 cli_project_mismatch）：客户端识别启动失败、上报、显示「AI 正在修复…」动画、修复失败时显示「暂时没修好，已记录」和「重试」，这部分正常。修复 AI 本身未修好：第 1 次修复服务建记录时崩溃（时间戳 bug，已修，现在内部出错记为未修好并通知客户端）；第 2 次选中 Grok，放行名单里 Grok 的地址写错（auth.x.ai、cli-chat-proxy.grok.com，已补）；代理遇到连接重置会让服务崩溃（已修）；第 4 次 Grok 15 分钟内读了 112 个文件、搜索 53 次未修好，且它的终端工具不走 bash、命令计数无效。按用户决定 Grok 不参与修复，只用 Claude、Codex；提示词按原因码加排查顺序，要求第 10 分钟内 retry 并写结论。第 5 次因 Mac 上 AgentDesk 已重启、测试用调试端口不可用，未能触发。**修复 AI 修好真实故障尚未在真机验证。**
- 在 VPS2 沙盒里实测 Claude、Codex、Grok 都能经代理正常调模型（各回复 OK）；被拒的只有遥测地址（Datadog、Mixpanel、ab.chatgpt.com、mcp-proxy.anthropic.com），保持拒绝。
- 服务器侧另修：新的上报先把该单聊状态重置为「排队中」（对客户端显示为修复中）；同一设备同一故障 10 分钟内被跳过的上报会告诉客户端结果。客户端（下个版本生效）等待修复开始从 2 分钟延长到 20 分钟。
- 已部署：/opt/agentdesk-orchestrator/repair.js、agentdesk-cli.js；/etc/agentdesk-orchestrator/repair.json（providers claude/codex，补 Grok 地址）。测试残留已清理（错误的会话记录、状态文件）；记录 70–73 保留供查阅。

## 2026-12-01 11:40（北京时间）· 0.7.0：故障修复助手（修复 AI 以 agentdesk 用户在受限沙盒里修复并重试）

- 内容：单聊和转交故障上报（agentdesk-cli incident / incident-status / incident-resolved → repair-spool → 采集器）；修复服务 orchestrator/repair.js（root 服务 agentdesk-repair，用 systemd-run 起修复沙盒）；群聊 repair_state / repair_retry；客户端「AI 正在修复…」动画、外观里的自动修复开关、pc-repair 隐藏执行；agentdesk-repairs show / undo / export。按用户要求修复 AI 不用 root，改为 agentdesk 用户加管理员操作清单（见 docs/REPAIR-ASSISTANT.md 第 0 节）。同时清理无用代码（群聊「已结束」机制、清空全部群聊、引用点击分支、4 个未用函数）。
- 验证：npm test 704 项 `# fail 0`（7 跳过）；ops/repair-incidents unittest OK；CI 和 release.yml 手动试打包三平台全绿。
- VPS2 部署（排空 → 安装 → 重启 → 解除维护）：线上 adapters.js、mcp.js 含尚未合入 main 的 WeChat 远程工具等改动，所以没用 install-ubuntu.sh，只复制 scheduler.js、agentdesk-cli.js、repair.js（备份 *.bak-20261201-0.7.0）；运行 ops/repair-incidents/install-repair.sh（采集器、agentdesk-repair 服务、/repair 挂载点、repair-spool / repair-status、/etc/agentdesk-orchestrator/repair.json）。采集器首次扫描完成记录库升级。
- VPS2 真机验证（与真实修复相同的 unitArgs，AI 换成检查脚本）：身份 uid 997（agentdesk）、CapEff 全 0；mac 设备目录可读写，win3 / lenovo / windows 拒绝；Claude、Grok 登录令牌拒绝，只有所用的 Codex 令牌可读；/etc/agentdesk-orchestrator/config.json、/root/.ssh、修复记录库拒绝；写 /etc 和主控根目录失败；直连 1.1.1.1:443 超时、直连 api.anthropic.com 无法解析；经代理 CONNECT api.anthropic.com、chatgpt.com 为 200，example.com、github.com 为 403，curl 经代理到 Anthropic 得到 HTTP 404（已到达接口）、到 example.com 失败。
- 回滚：systemctl disable --now agentdesk-repair；拷回 scheduler.js、agentdesk-cli.js 的 .bak-20261201-0.7.0 并重启主控；/usr/local/sbin/agentdesk-repairs 拷回 .bak-20261201-0.7.0；客户端装回 0.6.0。修复做过的系统改动用 agentdesk-repairs undo <编号> 还原。

## 2026-12-01 · 0.6.0 发布后的服务端群聊托管

- 仅更新 scheduler.js。群聊快照的自动恢复用尽后，组长做一次只读排查，结果留在同一任务；冷却期结束可再续跑一次。用户回复、取消及写入审批沿用原流程。
- 验证：快照正常恢复、持续失败后只读托管、冷却期到期自动续跑及手动回复用例。VPS2 使用维护模式排空，安装前备份，重启后检查 doctor 和维护状态。
- 回滚：排空后恢复 /root/agentdesk-managed-snapshot/backup/scheduler.js，重启主控并解除维护。

## 2026-12-01 · 0.6.0 正式发布变更

- 群聊快照连续两次失败后直接检查 Git 和 Bridge，就绪才重新读取；十分钟内仅一轮。原生 CLI 先以原会话重试，续聊再次快速失败时仅开一次新会话，未确认的交接随新会话发送。管理员归档仅采集群聊事件。
- 验证：运行 npm test（696 项，687 通过，9 跳过，0 失败）和 Python 采集器测试。发布时核对三个系统的 CI、主控维护状态与服务健康，以及两端更新清单。
- 实际结果：[主分支三平台 CI](https://github.com/miller7-lan/agentdesk/actions/runs/46565166524) 全部通过。VPS2 排空后更新，doctor 返回正常、维护已关闭、采集器版本为 0.6.0。首次健康检查脚本误读输入触发自动回滚，修正后重新排空并部署成功。在隔离目录运行已安装的 CLI 启动代码，连续注入三次快速失败，验证两次原会话参数一致，第三次带原交接说明和新会话 ID，随后退出。客户端发布使用 [v0.6.0 标签流水线](https://github.com/miller7-lan/agentdesk/actions/runs/46565491620)。
- 部署按 §1 排空后替换 scheduler.js、snapshot-recovery.js、agentdesk-cli.js 和采集器。回滚时先排空，从 /root/agentdesk-deploy-0.6.0/backup 恢复这四个文件，重启、检查主控再退出维护模式。客户端需要撤回时按 AUTO-UPDATE.md 更新撤回列表。

## 2026-12-01 · 0.6.0 群聊快照与原生单聊启动恢复

- VPS2 更新 scheduler.js、snapshot-recovery.js、windows.js、agentdesk-cli.js，主控服务与管理套接字已验证。Mac 后台 Bridge 同步临时 Git 索引时间戳修复，控制连接可用。
- 隔离测试覆盖原计划自动续跑、模型不可用和连续失败后在原任务回复。VPS2 用实际服务账号调用 Claude 返回有效判断；未主动中断真实用户任务制造故障。客户端进度文案在分支中，待桌面包发布。
- 回滚：VPS2 安装目录下 .resume-600.skGEF2 的 scheduler.before、windows.before、cli.before 分别对应 scheduler.js、windows.js、agentdesk-cli.js。恢复后重启 agentdesk-orchestrator。Mac Bridge 的 windows.js.before-600-snapshot-time 为本次改动前的副本。

## 2026-12-01 · VPS2 管理员故障归档

- 部署基线为 `93ea7b0`。在项目根目录执行以下命令可安装或更新采集器。需要 root。定时器每分钟增量扫描一次，与主控进程独立运行。
  ```sh
  install -m 0755 ops/repair-incidents/collector.py /usr/local/sbin/agentdesk-repairs
  install -m 0644 ops/repair-incidents/agentdesk-repair-incidents.timer ops/repair-incidents/agentdesk-repair-incidents.service /etc/systemd/system/
  systemctl daemon-reload
  systemctl start agentdesk-repair-incidents.service
  systemctl enable --now agentdesk-repair-incidents.timer
  ```
- VPS2 和 Mac 的隔离数据库用例验证了重复扫描、十分钟合并、敏感字段过滤和九十天清理。VPS2 首次扫描读到序号 209，归档一条记录。管理员归档目录为独立的 `/var/lib/agentdesk-repairs`，属主 root，目录 0700、数据库 0600。
- 验证可执行 `systemctl show agentdesk-repair-incidents.service -p Result -p ExecMainStatus` 和 `sudo agentdesk-repairs list`。停用执行 `systemctl disable --now agentdesk-repair-incidents.timer` 和 `systemctl stop agentdesk-repair-incidents.service`。历史记录保留供管理员查阅。

## 2026-12-01 10:30（北京时间）· 0.5.26：群聊「直接改」真正可写；组员按需读取有工具；主控 TasksMax 128→2048

- 起因：Mac 验收第 6 项「直接改」不通过（任务 63142c06）：Codex 工具调用 code-mode host transport failed（日志 failed to spawn thread EAGAIN）、Grok cli_tool_permission_required、app.js 未改但步骤显示完成。
- 原因与修复：
  1. 主控 systemd TasksMax=128（线程计入），多成员并发时 Codex 开不出线程。已 systemctl set-property TasksMax=2048（/etc/systemd/system.control/…/50-TasksMax.conf，无需重启），仓库 service 模板和 OPERATIONS.md 同步。
  2. 0.5.24 的 plan.live 模式下有家目录挂载时步骤不给 MCP，Grok 调本机工具无授权被拒；「直接改」组员也没有写工具。现在 live 步骤一律给 MCP。
  3. Bridge 禁止通过 root computer 写项目内部（project_write_denied）。新增 directProject 标记（scheduler 仅对 editMode=direct 的改文件步骤设置 → service 透传 → windows.js 仅允许写项目文件夹内且工作区 write:true）；无标记时规则不变。
  4. 「直接改」改文件步骤无成功写入回执 → direct_edit_not_written（不再假完成）；direct 步骤不从 VPS2 工作目录生成补丁。git_project_check 回传项目路径给组员提示。
- 验证：npm test 694 项全部通过（7 跳过），新增 Bridge directProject 用例和 direct 无写入用例；Grok MCPTool 规则单独实测可用。
- VPS2：scheduler.js、service.js、windows.js 已复制并重启（备份 *.bak-20261201-direct）。Mac Bridge 副本待 Mac 上线后同步。
- 回滚：拷回备份；客户端装回 0.5.25；TasksMax 删 50-TasksMax.conf 后 daemon-reload。

## 2026-12-01 00:50（北京时间）· 0.5.25：单个群聊清空；修复清空后的消息又出现

- 起因：Mac 上清空 agentdesk 群聊后，一条测试消息反复出现。原因：内存里的记录在服务端不再列出时不会被截止时间过滤，定时刷新 persist() 又写回本地；启动时 addGroup() 恢复本地保存的记录也不看截止时间。
- 修复（仅客户端 src/orchestrator.js）：addGroup 按 groupClearedAt 过滤；persist 跳过已清空的；刷新时把已清空的从内存删掉。群聊顶部清空按钮改为 clearGroup（只清当前群聊），clearAllGroups 保留为接口。
- 验证：npm test 692 项全部通过（7 跳过）。VPS2 无改动。
- 回滚：客户端装回 0.5.24。

## 2026-12-01 00:30（北京时间）· 0.5.24：群聊读材料像单聊一样按需读；只在改文件时拍快照（安全 / 直接改可选）

- 起因：用户反馈群聊常在奇怪的地方停下、问奇怪的问题（「种子」项目：快照把 570 MB 没提交的文档读一遍，30 秒超时后我的重试撞上残留 index.lock，报 project_snapshot_failed）。用户方向：读材料、审核功能架构对齐单聊架构；只在改动时保守；改代码给用户选「像单聊」或「安全」。
- scheduler：规划一律 plan.live（空提交 + 按需读本机文件，projectStatus on_computer），非 Git 文件夹也一样；方案含改文件步骤且 editMode≠direct 时才 captureForChanges（plan_workspace_changed 自动重读 2 次），快照后沿用原方案（不合规则才重规划），失败才问（wantsChanges，「好了」/初始化后先拍快照）；纯阅读方案和 editMode=direct 不拍快照执行，组员提示「项目在电脑上、按需读；direct 时直接改」；live 下组员跑命令需组长标 localTools=commands（direct 的改文件步骤除外）。提问规则改为只在答案改变结果时问，禁止问工具/项目问题；规划格式错误重试到 3 次，CLI 错误重试 1 次。group-planner-noproject 统一按组长处理（之前在无快照时被当成组员，拿到组员权限说明）。
- Bridge windows.js：快照先按大小排除 >2 MiB 的新文件（skipped，组长按需读），超时不再重试；service.js 透传 editMode。
- 客户端：群聊输入区新增「改动：安全 / 直接改」，按群记住，随任务发送。
- 验证：npm test 692 项全部通过（7 跳过）；新增/改写 group-landing、group-planning 用例；「种子」快照 30 秒失败 → 0.09 秒判断。
- VPS2：scheduler.js、windows.js、service.js、group-stages.js、activity.js 已复制并重启（备份 *.bak-20261201-live 等）；Mac Bridge 副本已同步 orchestrator/。
- 回滚：拷回备份；客户端装回 0.5.23。

## 2026-11-30 23:59（北京时间）· VPS2：cli-git.py 修正（Claude 的 GIT_* 变量、remote get-url）

- 0.5.23 上线后实测 Git 代跑没生效：Claude 启动时给 git 带 39 个 GIT_CONFIG_*、GIT_TRACE2*（空）、网络相关变量，包装脚本一律留在 VPS2；第一条 `git remote get-url origin` 也因 remote 被当成联网命令留在本地，卡第一屏 5 秒。
- 修正：GIT_CONFIG_COUNT/KEY/VALUE、GIT_CONFIG_PARAMETERS 转成 -c 一起发给 Mac；GIT_NO_REPLACE_OBJECTS → --no-replace-objects；GIT_TRACE* 关闭时忽略、指向文件时留本地；网络/LFS 变量只让联网或检出类命令留本地；remote 只有 update/prune/show/set-head 留本地。
- 已复制 cli-git.py 到 /opt/agentdesk-orchestrator（新开的 CLI 生效，无需重启）。Mac 实测打开 Claude 单聊到第一屏：12.3 秒 → 7.3 / 5.7 / 4.8 秒。
- 回滚：拷回 cli-git.py.bak 无（新文件）——删除 caps.json 或把 agentdesk-cli.js 拷回 *.bak-20261130-0523 即停用代跑。

## 2026-11-30 23:30（北京时间）· 0.5.23：Mac CLI 单聊 Git 在 Mac 上执行；群聊去掉引用、项目读不了时直接回答

- 起因：用户反馈 CLI 单聊比单纯 SSH 慢。实测 Mac 打开 Claude 单聊到第一屏 12.3 秒（单纯 SSH 约 2 秒）；VPS2 上本地目录 0.75 秒、Mac 项目（pc 模式，SFTP 挂载）9.2 秒。strace：挂载上每次查文件 0.4–0.9 秒，Claude 启动前两条 git 各 3–4 秒，git status 经挂载 64 秒（Mac 本地 0.02 秒）。
- VPS2 project-mount.js（已上线 22:50，备份 *.bak-20261130-speed）：pc 挂载缓存 名字/不存在 30 秒、属性 10 秒。复测 VPS2 端第一屏 9.7（冷）/4.0/6.2/4.9 秒。用户要求不做启动前批量预查。
- Git 代跑：沙盒内 /usr/bin/git 换成 cli-git.py（真 git 在 /run/agentdesk/git-real），Mac 项目里的普通 git 命令经 pcbridge 以 op git 发到客户端 pc-bridge.js，在 Mac 上 execFile 安静执行（不进共用终端；「保护」开启时同样 sandbox-exec），回传 base64 输出和退出码。需要 tty/stdin、交互、GIT_* 变量、沙盒路径的命令仍在 VPS2 跑；4 秒无确认或断线退回本地 git。只对报告了 caps.git 的客户端启用（旧客户端不变）；Windows 暂不启用（盘符路径要转换）。
- 群聊：去掉「引用」按钮和引用显示；project_snapshot_too_large / git_timeout 时用空提交规划直接回答（plan.unreadable），需改文件才问；单个问题不编号；打字「不用项目，直接回答」设置 answerOnly 并跳过快照。Bridge 快照：临时索引复制项目自己的 index（add 11.5→3.6 秒），先按大小拒绝超大改动（30 秒超时 → 2.8 秒报告）。
- 验证：npm test 全部通过（新增 test/cli-git.test.js、pc-bridge git 用例）。
- VPS2：agentdesk-cli.js、cli-git.py、scheduler.js、windows.js 复制到 /opt/agentdesk-orchestrator（备份 *.bak-20261130-0523），scheduler 需重启 orchestrator。Mac Bridge 副本同步 orchestrator/。
- 回滚：拷回备份；客户端装回 0.5.22。

## 2026-11-30 21:40（北京时间）· 0.5.22：修复 Mac 0.5.21 验收问题汇总（群聊 G01–G10、原生单聊 S01–S09、U01）

- 起因：Mac 桌面「AgentDesk 0.5.21 问题汇总」列出 20 项（正式版/隔离复现/源码确认）。
- 群聊（src/orchestrator.js）：任务完成后群不再结束（G01）；回复组长/进行中追问带附件并清空输入区（G02）；进度提问本地回答不改计划（G03）；未引用时接选中的任务（G05）；广播、审查可带附件（G09）。
- 主进程 main.js：控制白名单加 project_prepare / set_step_models / continue_review，project_prepare 超时 710s（G07）；附件允许随 broadcast / plan_reply / revise_plan；粘贴错误分开提示（S08）；更新门禁加「CLI 单聊」探针（U01）。
- 主控 scheduler.js：plan_reply / revise_plan / 验收后「继续」接收附件（addAttachments，attachmentFolders 记录附件所在请求目录）（G02/G04）；群聊历史除近 8 项外再带更早 32 项的请求和用户原话、成员意见（G06）；读取项目 command_timeout/git_timeout 改为提问轮次（G10，0.5.21 那次 30 秒失败推断为 Mac 上 Git 超时）。service.js 白名单加 continue_review、转发附件；windows.js 附件读取上限与提交一致 25 MiB（G08），git 超时报 git_timeout。
- 原生单聊（src/native-cli.js、src/live.js、native-cli-ssh.js）：拖放不再被外层捕获（S02）；上传目标在开始时固定（S01）；连接中粘贴排队（S03）；结束未确认时提示（S04）；模型按钮/重发交接只作用于原会话（S05/S06）；路径回填失败提示（S07）；标题改「在 VPS2 运行」（S09）。
- 验证：npm test 684 项，全部通过（7 跳过；更新两条断言：审查可带附件、flushUploads）。真机待验。
- VPS2：scheduler.js、service.js、windows.js 需复制到 /opt/agentdesk-orchestrator 并重启（备份 *.bak-20261130-0522）——本次会话被权限拦截，待用户确认后执行。Mac Bridge 副本 userData/bridge/app 也需同步 orchestrator/。
- 回滚：VPS2 拷回 *.bak-20261130-0522 并重启；客户端装回 0.5.21。

## 2026-11-30 14:50（北京时间）· 0.5.21：Windows CLI 单聊附件上传修复（含 0.5.19 转交、0.5.20 附件回执）

- 起因：Lenovo 单聊上传 PDF 失败。VPS2 cli-chats/lenovo/uploads/ 里文件都是 0 字节；Mac 同时段上传正常。客户端 `child.stdin.end(bytes)` 一次写完即关管道，Windows ssh.exe 在连接建立前遇到这种管道一个字节都没发。另外 VPS2 回执是 `/uploads/…` 而 0.5.18 客户端只认 `/work/…`（0.5.20 已修）。
- 客户端 native-cli-ssh.js：附件先写临时文件，以文件句柄作 ssh 的 stdin，并带上字节数；中文错误提示。
- VPS2 agentdesk-cli.js upload：可选第 5 参数=字节数；空文件或大小不符时删除并报 upload_incomplete（等写入流关闭再删，避免残留/未处理错误）。旧客户端（4 参数）照旧可用。已复制到 /opt/agentdesk-orchestrator（备份 agentdesk-cli.js.bak-20261130-upload），无需重启。
- 验证：npm test 677 通过（新增 test/cli-upload.test.js：服务端完整/旧格式/空/不完整，客户端 stdin 为普通文件且临时文件清理）；服务端 240 次压测无残留无异常。Windows 实机待更新后验证。
- 回滚：VPS2 拷回 agentdesk-cli.js.bak-20261130-upload；客户端装回 0.5.18。

## 2026-11-29 22:45（北京时间）· 0.5.18（0.5.17 内容 + Windows 修复）

- v0.5.17 发布运行 Windows 测试失败（未上传）：project-git.js 用路径比较判断「是否仓库根目录」，Windows 上 git 返回长路径/正斜杠而临时目录是 8.3 短名，误判为在别的仓库里。改用 `git rev-parse --show-prefix`（根目录为空）。VPS2 同步 project-git.js。

## 2026-11-29 22:15（北京时间）· 0.5.17（未发布）：群聊完整落地（非 Git 项目、缺 Git、组长直接答复）

- 起因：win3 群聊项目「测试」（win3-2，目录 G:\桌面\agentdesk项目）提问「我该怎么做」直接失败：先 git_status_failed（镜像为空 → restoreDeletedRepository 调 git_baseline），「让组长重新来」又 project_snapshot_failed。群聊在组长开始前硬性要求本机项目是有提交的 Git 仓库且装了 Git。
- Bridge（客户端，Mac/Windows 共用）：新 orchestrator/project-git.js；`git_project_check`（只读体检）、`git_init_project`（需 confirmed，git init + 默认 .gitignore + AgentDesk 身份初始提交，>5000 文件或 200MB、在别的仓库里拒绝）、`git_install`（winget Git.Git / xcode-select --install）；git 不在 PATH 时查常见安装位置，ENOENT → git_missing。service.js 白名单加 project_prepare（超时 700s）。
- 主控：规划前先体检；项目没准备好 → 组长在空提交（refs/agentdesk/empty）上规划，可返回 `{answer}` 直接答复（completed/answered）；需要动项目 → 轮次带 action init_git/install_git，等用户点按钮（control `project_prepare`：init/install/skip）。快照类错误改成中文提问轮次而非 failed。replyTo 的新任务带 previousAttempt 给组长诊断。合入了已在线但未进 main 的 codex/group-rework-loop（a46196b）。
- 客户端界面：组长答复气泡（Markdown + 复制）、初始化/安装/直接回答按钮、约 50 条错误码中文说明。
- VPS2：scheduler.js、service.js、windows.js、project-git.js 已于 22:11 复制到 /opt/agentdesk-orchestrator 并重启（备份 *.bak-20261129-landing）。旧 Bridge 不认识体检请求时按原流程走。
- 验证：npm test 672 通过（新增 test/group-landing.test.js 10 项）；本机用 WindowsOperations 对非 Git 中文目录实测体检 → 拒绝未确认初始化 → 初始化 → 快照成功，缺 Git 报 git_missing。win3 实机待更新后验证。
- 回滚：VPS2 把 *.bak-20261129-landing 拷回并删 project-git.js 后重启；客户端装回 0.5.16。

## 2026-11-29 12:30（北京时间）· 0.5.16：开场动画不卡顿 + 白光从中心散开进入程序

- 用户在 Mac 装 0.5.15 后反馈：视频卡卡的；最后程序页面出现太生硬，希望光从中间向周边扩散显现；可以慢一点但不能卡。
- 原因：素材被压成 12fps；镜头/推拉按一拍二（12 步/秒）跳；程序在同一渲染进程启动时，时间轴 dt 被截到 0.1s 落后于视频，偏差 >0.25s 就强制跳帧。
- 修改（仅客户端 src/intro、boot.js/boot.css）：60fps 原片重导 30fps（去水印；大小姐三段位置修正），Gemini/GPT 破框抠像 30fps（Mac rembg isnet-anime）；运动用连续时间；视频偏差靠播放速度微调追，>0.6s 才跳；整体 SPEED 0.85；claude_in 全关键帧（等待循环倒放）；结尾白光柔边从中心扩散 + 淡出（约 2.2 秒），程序界面 boot-enter 2.2s 由亮/模糊收回。
- Mac 设计目录 ~/大学学习/agentdesk/intro 同步（旧文件备份 v2/.bak-20261129/），render.mjs 按实际速度导出 30fps，export-to-app.sh 不再把素材压回 12fps。用户看过桌面预览视频确认。
- 验证：npm test 0 失败；逐帧截图核对白光扩散（9.35→约 11 秒动画时间）。VPS2 装了 ffmpeg（抽帧/合成用）。VPS2 服务无改动。
- 回滚：客户端装回 0.5.15。

## 2026-11-29 04:50（北京时间）· 0.5.15（发布 0.5.14 内容）：二次元开场动画 + 白色新图标

- 0.5.14 标签的发布运行在 meta 步骤失败：CHANGELOG.md 没写 0.5.14 一节，未打包、未上传。补写更新说明后以 0.5.15 发布，内容同下。

- 用户在 Mac 上和 Claude Code（AgentDesk CLI 单聊）设计的新开场：三格漫画（Gemini 哈基米、GPT 龙娘、Grok Ani）+ Claude 大小姐统领，分成功/失败结局；素材在 src/intro/（约 29MB，视频已去水印、只自用不标注 AI 生成）。改动从 Mac 的 ~/AgentDeskWorkspace/agentdesk 未提交工作区搬到 main。
- boot.js：动画放在 iframe 里替换原启动动画，边播边检测连接。连上 → 冲进光环、白光圆洞里露出真实界面（界面从放大+模糊收回）；连不上 → 故障结局 + 重试 / 离线进入；检测中 → 停在抬手循环并显示真实状态。双击 / Esc 跳过（在线时跳到冲门）。减少动态效果或 3 秒内动画未就绪 → 退回原启动动画。
- 图标改白色调：白底圆角 + 青蓝菱形 >_ + 四角 Claude/Gemini/Codex/Grok 色点；32px 以下用 icon-small.svg 简化版。
- 本次另修：Grok 不破框时不再去加载不存在的 grok_matte.webm（之前报 404）。
- 验证：npm test 659 通过 0 失败；VPS2 上 xvfb 里用真实 Electron 启动：iframe 在 CSP 下加载、就绪握手成功（未退回旧动画）、三格与破框渲染正常。VPS2 无 GPU、3 核被软件渲染占满，无法验证播放节奏和穿门结局，需真机看。为此 VPS2 装了 libgtk-3-0t64 等运行库。VPS2 服务无改动。
- 回滚：客户端装回 0.5.13。

## 2026-11-29 01:30（北京时间）· 0.5.13：CLI 单聊列表更新/重开后丢失

- 现象（用户 Mac，01:03 换装 0.5.12 后）：种子项目下没删的 Codex/Claude/Antigravity 三个 CLI 单聊都不见了，只剩一个新开的 Codex。Mac localStorage 的 leveldb 日志里能看到原来三条，之后被只含新 Codex 的列表覆盖；VPS2 cli-chats/mac/chats/ 里三条会话记录都在。
- 原因：列表只存在 localStorage（agentdesk.cliChats），save() 只写当前侧栏里的 CLI 会话。启动时 openProject 在 restore() 把保存的会话放回前就判断「项目没有会话」→ newDirect → create() → save()，于是用一条覆盖了保存的列表。
- 修复（仅客户端）：save() 写「当前 ∪ 已保存」，只有删除（forgotten）才移除；create() 和 openProject 先 restore()；列表另存 userData/cli-chats.json（main.js tui:chats / tui:chats-save，校验 id/agent/长度，最多 200 条），启动时合并回来。
- 验证：npm test 666 项 0 失败（新增 test/cli-chat-list.test.js）。VPS2 无改动。
- 找回：给 Mac 写 cli-chats.json，放回丢失的三条（id 取自 leveldb 日志），装 0.5.13 后启动合并。

## 2026-11-29 00:45（北京时间）· 0.5.12：每台电脑多个主控工作区

- 用户要求：一台电脑能同时连多个群聊项目（原来每台只有 1 个工作区，第二个项目建不了），Mac 和 Windows 都要。
- VPS2 配置 `/etc/agentdesk-orchestrator/config.json`：mac / windows / lenovo / win3 各加 `<设备>-2`…`<设备>-5` 四个工作区（复制原工作区设置，仓库 repos/<名>.git）和同名 project（members 只有该设备）。备份 config.json.bak-20261128-slots。
- VPS2 代码（install 覆盖，备份 *.bak-20261128-slots）：scheduler.js —— 工作区镜像仓库不存在时按“删除后恢复”的流程从 Bridge 基线建立，只读对话也先做这一步；service.js —— Bridge 控制口：项目名就是本机 Bridge 的工作区名时用它；未指定项目且有多个时回到 controlWorkspace。重启 agentdesk-orchestrator，并重新 start agentdesk-home-mount。
- 客户端：bridge-root.js 绑定到 `<工作区>-<n>` 且本机 Bridge 配置里没有时，复制原工作区条目、root 设为项目文件夹（Mac 重启 Bridge；Windows 在运行中的 Bridge 设置里直接加入）。
- 验证：npm test 663 项 0 失败（新增 test/workspace-slots.test.js：加槽、只认 <名>-<n>、拒绝文件夹不加、VPS2 无镜像时从基线建立）；重启后服务 active，Mac Bridge 已重连。真机新建第二个项目待用户验收。
- 回滚：恢复 config.json 与两个 .js 的 .bak-20261128-slots 后重启服务（再 start home-mount）；客户端回退 0.5.11 时，已绑定 -2… 的项目会无法执行，需改回或删除。

## 2026-11-28 23:30（北京时间）· VPS2 临时 Antigravity CLI 入口（agytmp，不属于客户端发布）

- 用户要求：给一台新电脑开临时 agy 入口，单独沙盒、单独 Google 登录、能上网、能反向 SSH 回该电脑；不设期限。
- 新用户 `agytmp`（组 agentdesk-cli，套用 /etc/agentdesk-cli-net.nft 的外网规则），数据 /var/lib/agytmp/{home,work,rev}。入口 `/opt/agentdesk-orchestrator/temp-agy.js`（复用 cli-jail.js 的 jailArgs/launch，不绑共享登录）：参数 空/`user <名>`/`key`/`check`。
- sshd `/etc/ssh/sshd_config.d/61-agytmp.conf`：AllowUsers agytmp；Match 内 AuthorizedKeysFile /etc/ssh/agytmp-authorized-keys、AllowTcpForwarding remote + PermitListen none + PermitOpen none（只剩反向 Unix socket，`-R /var/lib/agytmp/rev/pc.sock:localhost:22`）、StreamLocalBindUnlink yes、ClientAlive 10×3。注意：AllowTcpForwarding no 会连 Unix socket 反向转发一起拒绝。备份 /root/backups/sshd_config.d.bak-20261128-agytmp.tgz。
- 验证（Mac 真机，临时测试钥匙）：`check` 经反向 socket 在沙盒里 ssh 到 Mac 成功；TCP `-R` 被拒、`-L` 打开被拒；沙盒内外网 200、github:22 可连，127.0.0.1:3001 和公网 :8443 不通，看不到 /root、/etc/ssh、/opt/agentdesk-orchestrator、/var/lib/agentdesk-orchestrator；agy 显示未登录（单独登录）；强杀客户端 5 秒内沙盒全部退出。测试钥匙两边已删，沙盒数据已清空。
- 删除：删 61-agytmp.conf 与 agytmp-authorized-keys 后 reload ssh；userdel agytmp；rm -rf /var/lib/agytmp；删 temp-agy.js。

## 2026-11-28 22:25（北京时间）· VPS2 CLI 单聊：agy 会话目录改正 + 四个 AI 真机测试

- 22:00 那次把 agy 会话目录改成了 `.gemini/antigravity/conversations`，是错的：真机测试发现 agy 1.5.18 实际写 `.gemini/antigravity-cli/conversations/<id>.db`（日志里 antigravity/conversations 只是它额外读取的导入目录）。现两处都认；测试改为同时覆盖。部署（备份 agentdesk-cli.js.bak-20261128-agydir）。
- 真机测试（Mac 用 AgentDesk 的 CLI 密钥连 VPS2，Claude/Codex/Grok/Antigravity 各开一个测试单聊）：各自记住暗号后，记录均写入正确会话 id；强杀 Mac 端 ssh 后 5 秒内 VPS2 上四个 CLI 全部退出；重连分别以 `--resume`/`codex resume`/`--resume`/`--conversation` 接上，四个都答对暗号。静默丢包模拟断网：约 35–40 秒四个全部退出，无残留。
- 观察：测试中 Mac 网络有一次约 30 秒无响应，sshd（agentdesk ClientAlive 10×3）判定超时断开了 Claude 连接，重连后正常续接——网络不稳时会更频繁地"断开→续接"，属设计预期。
- 22:05 经用户同意结束了 16:15 前遗留的 24 个 dtach 旧会话（约 2 GB 内存）。测试数据已删。

## 2026-11-28 22:00（北京时间）· VPS2 CLI 单聊不再续接不存在的会话

- 现象：每个新开的 Antigravity CLI 单聊先显示 `warning: conversation "<id>" not found`，再出现 agy；重开/重连同一单聊每次重复，且接不上上次对话。Codex 新单聊首次启动先失败一次再重开。
- 原因：`agentdesk-cli.js` 新单聊记录对所有 CLI 预生成随机会话 id，Antigravity/Codex 会话 id 只能由 CLI 自己命名，于是 `agy --conversation <编的 id>`（agy 忽略后照常运行，退出码 0，不触发重开兜底）；记录里已有 id，"找新会话" 永远不执行。另外 `findNewSession` 找的是 `.gemini/antigravity-cli/conversations/*.db`，agy 实际写在 `.gemini/antigravity/conversations/`。
- 修复：只有 Claude/Grok 预生成 id；新增 `sessionExists`/`checkRecord`，启动前核对记录的会话在该 CLI 目录里确实存在（Claude projects/*/<id>.jsonl、Grok sessions/*/<id>、Codex sessions/**/rollout-*-<id>.jsonl、agy antigravity/conversations/<id>.*），不存在则 Codex/agy 清空、Claude/Grok 改为 `--session-id` 新开；agy 会话目录改正。旧记录（5 条 mac antigravity 随机 id）启动时自动纠正，无需改数据。
- VPS2：部署该文件（备份 agentdesk-cli.js.bak-20261128-resume），每个连接一个进程，无需重启。
- 验证：新增测试用例；全量 658 项 0 失败。Mac 用 AgentDesk 的 CLI 密钥真实连接开测试 agy 单聊：无 warning，进程为 `agy --mode plan`（无 --conversation）。断线测试：VPS2 上 iptables 静默丢弃该连接双向报文（模拟网络突然中断），约 30 秒后 sshd、agentdesk-cli、agy 全部退出（ClientAlive 10×3 生效）；规则已删，测试数据已删。
- 遗留：16:15 之前以 dtach 启动的 24 个旧 CLI 会话（mac/windows，最长 23 小时）无人连接仍在运行，占约 2 GB 内存；新代码只在同一单聊重连时结束它们。待用户确认后再统一结束。
- 回滚：恢复备份文件。

## 2026-11-28 16:15（北京时间）· VPS2 CLI 单聊断线即停 + 客户端 0.5.11

- 用户要求：断联应立刻停止处理，重连回到上一次继续（Mac、Windows 都出现过断线后内容丢失）。
- 原因：CLI 跑在 dtach 里，断线后继续运行；会话记录（chats/<provider>-<chat>.json）只在 CLI 退出时写，被杀或重启时丢失，重连开成新对话；重接时 dtach 只重画当前一屏。sshd 对 agentdesk 的 ClientAlive 为 900×3，断线约 45 分钟后才发现。
- `orchestrator/agentdesk-cli.js`：不再用 dtach，CLI 随 SSH 连接结束（SIGHUP）；启动 10 秒后即保存会话（Claude/Grok started，Codex/Antigravity 找到会话 id 即存）；新连接先结束同一单聊仍在运行的旧 CLI（含旧 dtach 会话；按 /proc cmdline+environ 核对是该单聊的进程），等其退出再 `--resume`/`resume` 继续。stdout/stderr 写错误忽略，保证退出时记录写成。
- VPS2：部署该文件（备份 agentdesk-cli.js.bak-20261128-stopdrop）；`/etc/ssh/sshd_config.d/60-agentdesk-bridge.conf` 的 Match User agentdesk 加 ClientAliveInterval 10 / ClientAliveCountMax 3（备份 /root/backups/60-agentdesk-bridge.conf.bak-20261128-alive），`sshd -t` 后 reload；root 等不变（900）。
- 验证：VPS2 上以 agentdesk 在 pty 里跑测试单聊：运行中 10 秒记录 started=true；第二个连接先结束第一个，再 `--resume` 同一会话；强杀终端（等同 sshd 断开）后 CLI 全部退出、记录保留、无残留；测试数据已删。全量测试 0 失败。
- 客户端 0.5.11 只改帮助文字和注释。回滚：恢复两个备份文件并 reload ssh。

## 2026-11-28 14:45（北京时间）· 客户端 0.5.10

- v0.5.9 发布运行 Windows 测试失败（bridge-ssh/chat-link/remote 测试在 win32 上读取 `AGENTDESK_SSH_JUMP`），未上传。win32 跳板也写入该环境变量（不设 ELECTRON_RUN_AS_NODE），ssh-options 旧用例显式 `platform: 'linux'`；本地以模拟 win32 跑相关 4 个测试文件 47/47 通过。内容同 0.5.9。

## 2026-11-28 14:20（北京时间）· 客户端 0.5.9 · Windows 跳板修复

- 现象：`windows`（18133）跳板路线（remote.json `jump`）每 30 秒 `remote_connection retry`，Bridge 不通，`update_download` 30 秒后 `network`；本机残留约 70 个 ssh.exe。VPS1 侧跳板账户每次登录成功，VPS1→VPS2:22 正常，VPS2 sshd 连接停在 `[accepted]`（客户端握手字节从未到达）。
- 原因：Windows 上 ProxyCommand 运行 `AgentDesk.exe`（GUI 子系统）+ `ELECTRON_RUN_AS_NODE` 的 `ssh-jump.js`，读不到 ssh 传来的标准输入；helper 不退出，其子 ssh 一并残留。
- 修复：`orchestrator/ssh-options.js` 在 win32 上 ProxyCommand 直接是 `ssh.exe <jumpArguments> -W host:port`（参数按 Windows 命令行规则加引号；路径含 `"`、`%`、换行拒绝），不再设 ELECTRON_RUN_AS_NODE；Mac/Linux 仍用 helper。
- 验证：用户在该 PC 上手动以系统 ssh.exe `-W` 作 ProxyCommand 走同一跳板，握手完成直到目标账户认证（之前从未到达 VPS2）；`test/ssh-options.test.js` 新增用例；全量测试见提交。
- VPS2 未改动。受影响设备需手动安装 0.5.9（自动更新本身走这条连接）。

## 2026-11-28 11:55（北京时间）· 客户端 0.5.8

- v0.5.7 提交漏了 `vendor/win32-openssh/sftp-server.exe`（`.gitignore` 的 `*.exe`），发布运行已取消、未上传。`.gitignore` 加例外并补上文件，发 0.5.8，内容同 0.5.7。

## 2026-11-28 11:40（北京时间）· 客户端 0.5.7 + VPS2 · CLI 挂载整台电脑

- 用户要求：远程 CLI 控制本机、尽量贴合本地部署体验，能读写本机任意项目（系统拦截除外），其他人的 Windows 也要能用。
- 客户端 `native-cli-ssh.js`：有 sftp-server 时（Windows：安装包 `resources/win32-openssh/sftp-server.exe`，退回 System32\OpenSSH；Mac：`/usr/libexec/sftp-server`）用它以当前用户身份提供整台电脑，`ssh … mount computer <mode>`，一台电脑一个挂载、多个单聊共用；CLI 请求 `pc <项目本机路径 hex>`。没有 sftp-server 时退回只挂项目（0.5.3 方式）。`vendor/win32-openssh/`：PowerShell/Win32-OpenSSH 10.0.0.0p2-Preview `OpenSSH-Win64.zip`（sha256 23f50f34…aba5）中的 sftp-server.exe、libcrypto.dll、LICENSE.txt 原样，`build.win.extraResources` 打进 Windows 包。
- VPS2 `agentdesk-cli.js`：`mount computer` 挂在 `cli-chats/<设备>/pc-files`；`computerPath` 把本机路径映射为沙盒路径（Windows `C:\x` → `/c/x`，Mac 只接受 `/Users/…`、`/Volumes/…`，拒绝 `..`）；挂载不在或连接已断（ENOTCONN）时退回 VPS2 文件夹并提示。`cli-jail.js`：整台电脑绑在 `/pc`，Windows `/a`…`/z` 链接到 `/pc/X:`，Mac `/Users`、`/Volumes` 链接到 `/pc/…`。旧客户端的 `vps`/`local` 请求不变。
- 验证：用户 Windows（DAZZLE-LEGION）上实测 Win32 sftp-server 单独运行：根目录列出 C:、D:，读、写、建目录、改名、删除正常，列 System32 2.2 秒。VPS2 上以临时钥匙、经 `ssh win` 提供 sftp 端到端：0.7 秒挂上，Grok 在 `/pc/C:/Users/18133/Desktop/ICT-dual-track-202611` 启动（真实路径显示为 /pc/C:/…），关闭后卸载；连接已断时退回逻辑修正后通过。测试 649 项通过。临时钥匙和数据已删。

## 2026-11-28 04:20（北京时间）· 客户端 0.5.6

- 0.5.5 Windows 打包测试失败（`test/pc-bridge.test.js` 保护开关测试在 Windows 用 zsh → `invalid_terminal_shell`），未上传。测试改为按平台选 shell；按用户既定选择不移标签，发 0.5.6，内容同 0.5.5。

## 2026-11-28 03:50（北京时间）· 客户端 0.5.5 · 终端「保护」开关

- 用户要在终端上加按钮切换保护。`pc-bridge.js` 增加 `protection`（get/set/profile）与 `protect` 操作，`capabilities` 返回其状态；`main.js` 在 Mac 上提供（`userData/cli-terminal.json` 记住，开时用 `macSandboxProfile`），Windows 为 null 不显示；`terminal-panel.js` / `index.html` 加 `#terminalProtect`，只在 CLI 单聊显示。测试 648 项通过。

## 2026-11-28 03:10（北京时间）· 客户端 0.5.4 + VPS2 · Mac 终端去沙盒、Codex 可执行命令

- 用户 Mac 截图：CLI 让 AI 在共用终端 `brew install yt-dlp` 失败，`sandbox-exec: sandbox_apply: Operation not permitted`（终端在 sandbox-exec 里，Homebrew 再开一层被拒）。用户要求 AI 能在终端用命令、按本机部署体验。`main.js` 的 pc 桥终端 `profile` 改为不套 sandbox-exec（只影响 CLI 单聊的共用终端；旧对话式单聊的终端未改）。代价：该终端里可读到 `~/.agentdesk` 等 AgentDesk 密钥。
- VPS2 `agentdesk-cli.js`：Codex 改为 `--sandbox danger-full-access`（用户同意）；原因是 Codex 自带 bubblewrap 在 CLI 沙盒里无法建用户命名空间，所有命令失败；隔离由 cli-jail 负责（备份 `*.bak-20261128-codex`）。
- 进行中：整台电脑挂载（Windows 打包 Win32-OpenSSH sftp-server，Mac 用系统 sftp-server），等用户 Windows 上线后自动测试。

## 2026-11-28 01:30（北京时间）· 客户端 0.5.3 + VPS2 · CLI 直接改电脑上的项目

- 用户要求 CLI 直接改电脑上的文件。客户端 `native-cli-ssh.js`：项目有本机目录（`resolveRoot`，main.js 按项目配置的 `localRoot`，渲染层传不进路径）时，先开 `ssh agentdesk@vps2 mount <projectId> <write|read>`（无终端），在本机用 `sftp-project-write.js` 只提供该目录的 SFTP；同项目多个单聊共用，断线按 1/2/5/10/20/30 秒重挂，最后一个单聊关闭时断开。CLI 请求多一个词 `local|vps`（旧客户端 6 个词仍可用）。
- VPS2 `agentdesk-cli.js`：`mount` 子命令以 agentdesk 身份用 sshfs（passive、带缓存）挂在固定位置 `cli-chats/<设备>/mounts/<项目>`，新连接替换旧挂载；`local` 时沙盒把它绑成 `/work/<项目名>`（已验证：沙盒启动后才挂上的也能看到，断开后为空、重挂后恢复）。上传改到 `cli-chats/<设备>/uploads/<项目>`，沙盒内 `/uploads`。`project-mount.js` 增加 `directory`（固定挂载点）选项，原调用不变（备份 `*.bak-20261128-fixed`）。
- 验证：VPS2 上用临时钥匙端到端——0.66 秒挂上，VPS2 侧读到「电脑」文件、写入的新文件出现在「电脑」上，关闭后卸载；测试钥匙与数据已删除。测试 647 项通过。
- 未改：Codex 自带的命令沙盒在 CLI 沙盒内无法启动（嵌套用户命名空间被拒），Codex 执行命令会失败；改为由 CLI 沙盒负责隔离的改动被自动审查拦下，待用户确认。
- `ssh-jump.js`：外层 ssh 结束 3 秒后结束内层 ssh（Windows 上残留进程）。

## 2026-11-28 00:10（北京时间）· 客户端 0.5.2 · CLI 单聊深色玻璃质感；ictvps 改走中继；开通 CLI 设备

- 客户端：`.native-cli` 固定深色变量 + 半透明背景 `backdrop-filter: blur(22px) saturate(150%)`，xterm `allowTransparency` 与透明背景；状态栏、工具栏、提示卡片同风格。只改 CLI 单聊区域，其他界面和群聊不变。未在真机截图验证，靠用户更新后反馈。
- VPS2：`agentdesk-cli-keys.js add` 开通 `mac`（公钥与 Mac 上 userData 副本一致）和 `windows`（18133，DAZZLE-LEGION，经 `ssh win` 读取）。
- 用户 Windows（18133）`ssh ictvps` 超时：直连 VPS2:22 成功两三次后被中间设备重置（约 28 秒，VPS2 记为 preauth `Connection reset/closed`，未被 fail2ban 封）；`ictvps-relay`（REALITY 中继）正常。已把 `~/.ssh/config` 中 `ictvps` 改为走中继（127.0.0.1:10022，HostKeyAlias 192.238.238.236），原直连改名 `ictvps-direct`，备份 `config.bak-20261127-relay`。中继 4 次中 1 次失败；该电脑上未发现中继的开机自启任务。

## 2026-11-27（北京时间，晚）· 客户端 0.5.1 · 发布 0.5.0 的内容

- 0.5.0 第二次发布运行中 Windows 打包测试失败（`test/cli-jail.test.js` 在 Windows 调用 `process.getuid`），未上传。修复：沙盒测试只在 Linux 运行、`writeIdentity` 兜底；按用户选择不再移动 `v0.5.0` 标签，版本升为 0.5.1 发布，内容与 0.5.0 相同。

## 2026-11-27 22:30（北京时间）· 客户端 0.5.0 + VPS2 · 原生 CLI 单聊改走纯 SSH

- **起因**：经载体转发的原生 CLI 仍慢（Grok/Codex/Antigravity 启动扫描挂载的项目、按键与 SFTP 同道）。用户要求照「自己在终端 ssh 到 VPS2 用 CLI」的方式做，只适配界面；登录不能用 root；多人使用需隔离；群聊不受影响。
- **VPS2 改动**：
  - `60-agentdesk-bridge.conf`（Match User agentdesk）`PermitTTY no → yes`，备份 `*.bak-20261127-cli`，`sshd -t` 通过后 reload。该账号 20 把钥匙全部带 `restrict`（默认无 pty），只有新加的 `restrict,pty` CLI 钥匙能开终端；`DisableForwarding yes` 不变。
  - 新增 `agentdesk-cli.js`（强制命令，以 agentdesk 身份）：`cli <provider> <chatId> <projectId> <nameHex> <mode>` 在 bwrap 沙盒里于 `cli-chats/<设备>/work/<项目>`（显示为 `/work/<项目名>`）启动官方 CLI，按设备的私有历史（cli-history 绑定；Codex 共用 homes/codex，按目录区分），每个单聊记住自己的会话（Claude/Grok 预设 id，Codex/agy 首次运行后识别）；用 dtach（新装 `dtach 0.9`）保活，断线后再连接回同一会话（`-r winch -E -z`）；`upload`、`stop` 两个子命令。
  - 新增 `agentdesk-cli-keys.js`（root 管理）：`add/remove/list` 设备的 CLI 钥匙（写入前备份 authorized keys）。
  - `native-tui.js` 一并部署（共用工具函数）。
- **客户端改动**：`orchestrator/native-cli-ssh.js`（node-pty 运行 `ssh -tt agentdesk@vps2 cli …`，与其他 VPS2 连接共用直连/VPS1 跳板路线记录，255 断线按 1/2/5/10/20/30 秒自动重连，`Permission denied (publickey)` 显示「未开通」并可复制公钥，公钥副本在 userData/cli_ed25519.pub）；`main.js` 的 `tui:call` 改用它；`src/native-cli.js` 去掉权限切换与提示栏，加工具栏（附件/模型/额度/帮助）；新增 `src/native-cli-help.js`；新建单聊默认原生 CLI（群聊页发起的仍是对话界面）；额度刷新改为 60 秒；`project-mount.js` 增加可选缓存（默认关闭，群聊不变）。
- **验证**：全部测试通过（新增 `test/native-cli-ssh.test.js` 4 项）；VPS2 上以真实 sshd + 测试钥匙端到端：0.97 秒看到 Grok 官方界面、上传、调整大小、结束；dtach 断线后会话仍在、重连接回并重绘、`stop` 后进程清空。测试钥匙、会话和数据已清除。
- **发布暂停**：v0.5.0 的发布运行在打包阶段被取消（用户要求），VPS2 未收到 0.5.0；之后的改动并入 0.5.0 重新发布（需移动标签，已征得用户同意）。
- **沙盒加固（同日稍后，用户要求「客户端不能改动也不能查看 VPS」、注意并发与多人隐私）**：
  - 新增 `cli-jail.js`：原生 CLI 不再用群聊的沙盒（整机只读可见），改为从空白开始：只放 `/usr`（`/usr/local` 只留 grok、agy）、Node 运行时、`/etc` 中程序必需的文件；`passwd/group/hosts/hostname/resolv.conf` 为沙盒单独生成；`/root`、`/home`、`/srv`、`/var/lib`、`/var/log`、AgentDesk 代码与数据一律不可见；独立 PID/IPC/UTS/用户/网络命名空间。
  - 每台设备每个 CLI 一个独立家目录 `cli-chats/<设备>/home/<provider>`；共享登录只把令牌文件本身绑入（Claude `.credentials.json`、Codex `auth.json`、agy 令牌，Grok 每次复制 `auth.json`），设置首次复制一次，历史不共享（`.claude.json` 去掉他人项目列表）。
  - 网络：沙盒用独立网络命名空间，经 `slirp4netns` 上网（新装 `slirp4netns`、`passt`；passt 因 AppArmor 限制未使用）。`/usr/local/lib/agentdesk/slirp4netns` 为 setgid `agentdesk-cli` 的副本（新建系统组 `agentdesk-cli`，agentdesk 加入）；`/etc/agentdesk-cli-net.nft` 由 `agentdesk-cli-net.service` 加载，拒绝该组访问本机地址与内网（仅放行本机 DNS）。群聊等其他进程不受影响。新增 `cli-net.py`（通过 NS_GET_USERNS 接入 bwrap 的网络命名空间）。
  - 并发：对话记录改为每个单聊一个文件 `chats/<provider>-<chat>.json`；上传以 O_EXCL 占名；新家目录初始化加锁。
  - 验证：沙盒内看不到 `/root`、`/srv`、AgentDesk 数据、`/etc/ssh`、日志、shadow；`/usr` 只读；外网可达、本机回环与公网地址上的 3001/9443/7681/888 均被拒；四个 CLI 均能启动，Claude/Codex 登录有效；4 个并发首次打开一致；5 个并发同名上传各自成功；跨设备不可见。测试 643 项通过。
  - 已知：共享登录意味着任何开通的设备在 CLI 里都能读到该登录令牌（CLI 运行需要它）；Codex 刷新令牌轮换时，多处同时刷新有小概率使登录失效。
- **pc 命令（回到用户电脑）**：不使用 sshd 端口转发（sshd 配置不再改动）。VPS2：`agentdesk-cli.js pcbridge`（同一把设备 CLI 钥匙、无终端）在 `cli-chats/<设备>/pc/bridge.sock` 监听（位置由服务端决定，同设备新连接替换旧的），沙盒内只读挂到 `/run/agentdesk/pc`，`cli-pc.py` 挂为 `/usr/local/bin/pc`；`AGENTDESK_CHAT` 标明是哪个单聊。客户端：`orchestrator/pc-bridge.js`（主进程里的 TerminalSessions，每单聊一个主终端，最多 4 个；命令从临时文件运行，OSC 633 标记取退出码；AI 颜色行由 shell 自己打印，人工输入颜色用 PSReadLine/zle 设置，不往终端流里插字以免 ConPTY 错位；接管先 SIGINT；`pc --ask` 设为接管并等交还）；`terminal:call` 中 `cli:` 线程走它；面板与 CLI 工具栏「终端」按钮；帮助页说明。
  - 验证：VPS2 沙盒内 `pc` → 桥 → 模拟电脑往返、退出码；bridge 目录在沙盒内只读；客户端用真实 bash 测运行/目录延续/退出码/接管中断/AI 输入被拒/请求接管与交还/不同单聊分开/颜色行。Windows PowerShell 路径只做了脚本生成的单元测试，未在真机运行。
- **回滚**：`agentdesk-cli-keys.js remove <设备>` 关闭某台电脑；恢复 sshd 配置备份并 reload；客户端发更高版本。

## 2026-11-27 21:00（北京时间）· 客户端 0.4.20 · 载体写入合并，修复原生 CLI 打字卡顿

- **起因**：用户反馈原生 CLI 打字半天才出来，直接 ssh 很快。原因是 `native-tui-client.js` 和 `windows-native-seat.js` 把每个 NativeChannel 帧各发一次 `command/exec/write` 并串行等待回复：每帧一个来回，SFTP（CLI 扫描项目时成千上万个小请求）和按键排在同一条队里。
- **改动**：新增 `orchestrator/carrier-writer.js`：同时最多一个写请求在途，期间到达的数据合并进下一次（单次最多 1 MB，积压超过 8 MB 断开）。两处载体都改用它。
- **VPS2**：无改动。
- **验证**：全部测试通过（新增 `test/carrier-writer.test.js` 2 项：在途时到达的 9 次按键合并为 1 次写入、大块拆分、积压上限）。
- **回滚**：发更高版本撤回。

## 2026-11-27 20:10（北京时间）· 客户端 0.4.19 · 原生 CLI 在新建单聊时选择

- **起因**：用户希望选单聊 AI 时同时选「原生 CLI / 默认对话」，CLI 单聊直接显示官方 TUI。
- **改动**：`src/provider-direct.js` 选择框加「界面」单选（记在 `newChatSurface`）；`src/app.js` `startDirect` 的 `surface: 'cli'` 交给 `AgentDeskNativeCli.create`，侧栏显示「CLI」标记；`src/native-cli.js` 去掉输入框按钮，CLI 单聊（`surface: 'cli'`，列表存 `agentdesk.cliChats`）打开即显示并自动启动 TUI（每次运行一次，用户结束的不自动重启）；删除走 `tui forget`。`windows-native-desktop.js` 的 TUI 键加上单聊 id（每个 CLI 单聊独立会话键与 VPS2 私有历史）。
- **VPS2**：无改动。
- **验证**：全部测试通过；打包后的界面冒烟测试由 CI 在 Windows/Mac 上跑。
- **回滚**：发更高版本撤回。

## 2026-11-27 12:10（北京时间）· 客户端 0.4.18 · CLI/终端按键不再触发应用快捷键

- **起因**：xterm.js 默认不阻止按键冒泡，原生 CLI 和终端面板里的 Ctrl+B/J/K/N/Shift+L 会同时触发 `src/app.js` 的全局快捷键。
- **改动**：`src/native-cli.js`、`src/terminal-panel.js` 在终端容器上拦住 keydown 冒泡（Ctrl+Tab 除外）。
- **VPS2**：无改动（0.4.17 已含 host 在 SIGTERM/SIGHUP 时正常清理）。
- **验证**：全部测试通过。
- **回滚**：发更高版本撤回。

## 2026-11-27 11:30（北京时间）· 客户端 0.4.17 + VPS2 · 原生 CLI 单聊

- **起因**：用户要一个「纯血」CLI 单聊：官方 TUI 原样显示，经反向通道直接操作本机，并和 AgentDesk 的功能结合；Windows 和 Mac 都要支持。
- **改动（VPS2，新增，不影响现有单聊）**：`orchestrator/native-tui-host.js`（由 root codex app-server 的 command/exec 载体启动，在私有挂载命名空间里运行：SFTP 挂载项目、提供 agentdesk MCP 套接字、上传目录）、`native-tui-launch.js`（以 CLI 的服务账户在伪终端里准备私有历史和 MCP 配置，再在 bwrap 里运行官方 CLI；项目绑定为 `/work/<项目名>`，Codex 为 `/work/<会话键前 8 位>/<项目名>`，上传只读绑定为 `/uploads`）、`native-tui.js`（各 CLI 的交互式参数、提示、续聊判断）、`pty-run.py`（伪终端：fd0 按键、fd1 画面、fd3 尺寸）。`native-channel.js` 增加可选的帧类型集合（t 终端、m 工具中继、u 上传），默认集合不变；`chat-mcp.js` 给 local_shell/terminal 15 分钟超时。
- **改动（客户端）**：`orchestrator/native-tui-client.js`（一条载体复用 SFTP、终端、工具中继、上传）、`windows-native-desktop.js` 的 `tui()`（每个 CLI + 项目一个会话，独立的会话键和本机租约，记录在 `tui.json`；工具：local_shell、有 node-pty 时 terminal、Windows 管理员 PowerShell；只读模式不提供工具）、`main.js` 的 `tui:call` / `tui:event`、`src/native-cli.js` + 样式（输入框旁「原生 CLI」按钮、状态栏、可修改/只读规划、上传、重新连接续聊、后台保活与回放；按键按 Windows Terminal / Terminal.app 习惯）。
- **权限**：全部按官方模式：Claude/Grok/Antigravity 用默认权限模式（只读规划用 plan），Codex 用 `--sandbox workspace-write|read-only` 和自己的默认批准策略；AgentDesk 不预先放行任何工具，包括连到本机的 agentdesk 工具。续聊：Claude/Grok/agy 在本会话的私有历史里有内容时用 `--continue`，Codex 按 rollout 的 cwd 找到会话 id 用 `resume <id>`；继续失败 10 秒内退出就改为新对话。
- **VPS2**：上述 4 个新文件放到 `/opt/agentdesk-orchestrator/`，`native-channel.js`、`chat-mcp.js` 覆盖前备份为 `*.bak-20261127-tui`。不需要重启服务。
- **验证**：全部测试通过（新增 `test/native-tui.test.js` 8 项）；在 VPS2 上用真实客户端模块 + 真实 host 端到端跑通 Claude Code、Codex、Grok、agy 的官方 TUI（启动约 0.2 秒、项目挂载为 /work/<名>、上传、调整尺寸、结束后无残留挂载和临时目录），agentdesk MCP 工具经中继到达「本机」并返回，未提供的工具和错误能力码被拒。
- **回滚**：删除 VPS2 上 4 个新文件即关闭该功能（客户端会提示 VPS2 没有原生 CLI 服务）；客户端发更高版本撤回。

## 2026-11-26 16:10（北京时间）· 客户端 0.4.16 · 单聊发送后输入框立刻清空

- **起因**：Windows 单聊（Codex）连到 VPS2 的 SSH 被中途重置（`client_loop: send disconnect: Connection reset`），之后再发消息时，消息已经出现在对话里，输入框却还留着原文。原因是输入框只在 `turn/start` 成功后才清空，等连接、恢复会话、发送失败的整个过程中文字都还在。
- **改动**：`src/live.js` 在等待连接前就清空输入框；这一轮没能开始（连接失败、会话恢复失败、发送失败、完全访问被拒）时把原文放回输入框；期间切到了别的会话，就放进原会话的草稿，不会写进别人的输入框。插话（steer）不变。
- **VPS2**：无改动。
- **验证**：全部测试通过（`test/stuck-interactions.test.js` 新增 1 项）。
- **回滚**：发更高版本撤回。

## 2026-11-26 11:09（北京时间）· 客户端 0.4.15 · 重发 0.4.14

- **起因**：v0.4.14 的 Windows 打包测试失败：`test/local-commands.test.js` 断言命令列表只有项目配置的命令，而 Windows 上现在还会列出内置诊断命令。
- **改动**：该测试只比对非内置命令。功能同 0.4.14。
- **VPS2**：无新改动（0.4.14 的单聊服务改动已生效）。
- **回滚**：发更高版本撤回。

## 2026-11-26 11:04（北京时间）· 客户端 0.4.14 + VPS2 单聊服务 · Windows 管理员 PowerShell、内置诊断命令

- **改动（客户端）**：新增 `admin-shell.js` 和工具 `agentdesk_admin_shell`（仅 Windows）：先弹 AgentDesk 确认（显示原因和第一条命令），再用 `Start-Process -Verb RunAs` 触发 UAC；提权的 PowerShell 助手通过随机命名管道连回 AgentDesk，先用 `GetNamedPipeServerProcessId` 核对管道属于本 AgentDesk 进程，再发送随机令牌；之后每次调用执行一段脚本并返回退出码、stdout、stderr（各最后 16000 字，CLIXML 错误转纯文本），单条最长 10 分钟。会话按对话区分，10 分钟无调用或 60 分钟后自动结束，写审计日志 `admin_shell`。普通单聊（ask）之后每条命令逐条确认；原生完全访问单聊（经 `windows-native-seat.js` 的 adminShell 钩子）同意一次即可；只读轮次拒绝。`local-commands.js` 在 Windows 上新增 11 条内置只读诊断命令（`sys-overview` 等），工作区 `"builtinCommands": false` 可关闭，同名时以用户配置为准。
- **改动（VPS2）**：`chat-server.js` 放行 `agentdesk_admin_shell`（不再出审批卡，由客户端确认；超时 14 分钟；只读轮次拒绝；系统提示加一条用法），`chat-mcp.js` 相应放宽该工具超时。两个文件直接替换（单聊服务每个连接单独启动，新连接生效，不用重启主控）。
- **18133 电脑**：`~/.agentdesk/windows-bridge.json` 增加 git-log、git-diff-stat、git-branch、git-fetch、docker-ps、docker-stats、gpu-status、tunnel-status，备份 `windows-bridge.json.bak-20261126-commands`。
- **验证**：全部测试通过（新增 `test/admin-shell.test.js` 9 项、`test/builtin-commands.test.js` 3 项）。在 18133 上用真实 PowerShell 助手（不经 UAC）验证管道、属主校验、令牌、中文输出、退出码、超时与结束；11 条内置命令和 8 条新增命令逐条实跑通过。UAC 实弹待用户在电脑前试。
- **回滚**：客户端发更高版本撤回；VPS2 恢复 `/opt/agentdesk-orchestrator/chat-server.js.bak-20261126-admin` 与 `chat-mcp.js.bak-20261126-admin`；18133 恢复上述 Bridge 配置备份。

## 2026-11-26 10:22（北京时间）· 客户端 0.4.13 · 重发 0.4.12

- **起因**：v0.4.12 的 Windows 打包在测试阶段失败（`cleanup.test.js`、`history-retention.test.js` 断言文件权限 0600，Windows 上恒为 0666；来自 main 上的清理加固提交，与 0.4.12 改动无关），没有上传。
- **改动**：这两处权限断言在 Windows 上跳过。客户端功能同 0.4.12。
- **VPS2**：无改动。
- **验证**：本机全部测试通过；以发布运行的 Windows 测试为准。
- **回滚**：发更高版本撤回。

## 2026-11-26 10:16（北京时间）· 客户端 0.4.12 · Windows 桌面控制能按名字启动 PowerShell

- **起因**：GPT 在 Windows（18133）上调 `desktop_launch({app:"powershell.exe"})` 返回 `APP_NOT_FOUND`，命令没送到电脑。agent-desktop 只认直接在 `System32` 或 Windows 目录下的裸名，`powershell.exe` 在 `System32\WindowsPowerShell\v1.0\`，`pwsh` 在 `Program Files\PowerShell\7\`。
- **改动**：`desktop.js` 新增 `resolveLaunchApp`：Windows 上 `desktop_launch` 的 `app` 是裸程序名时，按 System32、Windows 目录、Windows PowerShell、PowerShell 7、PATH 的顺序找 `.exe`，找到就换成绝对路径再交给后端；找不到（例如应用显示名）或已是路径时原样传。不增加权限（本来就能传绝对路径）。Mac 不变。
- **VPS2**：无改动。
- **验证**：全部测试通过（`test/desktop.test.js` 新增 2 项）。Windows 实机待升级后让 GPT 再试 `desktop_launch powershell.exe`。
- **回滚**：发更高版本撤回。

## 2026-11-25 18:54（北京时间）· VPS2 主控 · 清理加固（5555e68）

- **改动**：`cleanup.js` 改为先原子移入 `.cleanup-trash/<批次>/`、`trashDays` 后再删；路径防逃逸（realpath、符号链接、跨文件系统拒绝），只清已结束、未运行、未被引用的任务；每步写 `cleanup-audit.jsonl`；`.cleanup.lock` 防并发；数据库无任务记录时不清无主目录（`orphanGuard: no_task_records`）。`scheduler.js` 删历史记录前先导出 `cleanup-archive/`。`admin.js` 新增 `ad gc --dry-run`。
- **部署方式**：维护模式排空（无运行任务）→ 安装 → 重启主控 → 手动启动 `agentdesk-home-mount` → 关闭维护模式。安装源是 5555e68 的 `orchestrator/` 暂存副本，但 `mcp.js` 保留线上版本（含 feat/wechat-admin 的微信远程工具，main 上还没有）。`install-ubuntu.sh` 需带 `AGENTDESK_NODE_BIN=/opt/agentdesk-node24/bin/node`（系统 `/usr/bin/node` 不到 24，否则脚本直接退出）。旧版整目录备份为 `/opt/agentdesk-orchestrator.bak-20261125-deploy-cleanup`。
- **验证**：`npm test` 612 通过、0 失败；服务 `active`，启动无报错；`ad gc --dry-run` 计划为空、`orphanGuard: no_task_records`；首轮正式清理（10:54Z）`ok: true`，无删除、无错误，`ad doctor` 的 `cleanup` 已显示该结果；`worktrees/` 下 31 个无主目录仍在（留待人工处理）。`missingRepositories` 报 mac/lenovo/win3 三个镜像仓库不存在（只报告，不处理）。
- **回滚**：`sudo cp -a /opt/agentdesk-orchestrator.bak-20261125-deploy-cleanup/*.js /opt/agentdesk-orchestrator/`，重启主控并手动启动 `agentdesk-home-mount`。

## 2026-11-24 22:56 CST 微信助手：合盖短暂唤醒不再算上线
- 查因：Mac 合盖后 macOS 会定时短暂唤醒（Power Nap/维护），Bridge 能应答几十秒随即再睡，于是 20:53、22:39、22:45 报上线、随后又报离线；Mac 上 15 分钟一次的 dazzle-probe 在 20:42–22:51 没跑，证明期间在睡眠。
- devices.js 新增 `deviceOnlineChecks`（默认 3）：连续 3 次（约 3 分钟）查到才算上线；离线仍是连续 2 次查不到。/电脑 现查不受影响。
- 两个实例已重启 active；备份 devices.js.bak-*-wake。
## 2026-11-24 22:48 CST 微信助手：关闭 Mac 上线/离线主动提醒
- 原因：用户合盖/开盖时反复收到上线/离线提醒，打扰。
- service.js 新增 wechat.json `deviceNotify`（默认 true）；false 时仍轮询、写日志，`/电脑` 仍可查，但不主动推送，启动时也不推离线提示。
- 主实例 /etc/agentdesk-orchestrator/wechat.json 设 `"deviceNotify": false`（备份 *.bak-*-notify）；@2（联想）不变，仍提醒。
- 两个实例已重启，active。恢复：删掉该键或改 true 后 `systemctl restart agentdesk-wechat`。

## 2026-11-24 微信办公助手：管理员助理 + 远程电脑 + 设备在线提醒 + 按用户隔离（feat/wechat-admin）

- VPS2：部署 `orchestrator/wechat/*.js`（新增 devices.js、remote.js）到 `/opt/agentdesk-orchestrator/wechat/`；`orchestrator/mcp.js`（新增 `remote` 工具范围，原有范围不变）、`orchestrator/adapters.js`（`mcp.scopeArg` 把范围放进 MCP 服务参数）到 `/opt/agentdesk-orchestrator/`。只重启 `agentdesk-wechat`；主控进程不重启（新 mcp.js 只在新起的 MCP 子进程生效，主控用的范围行为不变）。
- 数据：`tasks.json` 升级到 v2（每人编号、`users/<哈希>/tasks/<编号>`），原 #1 迁移到管理员目录。备份 `/var/lib/agentdesk-orchestrator/wechat.bak-20261124`。
- 实测：经 admin.sock 对 Mac 截屏（2940×1912 PNG）、列桌面、在桌面建文件、执行命令均成功；Windows 离线，联想在线。
- 回滚：恢复 `/opt/agentdesk-orchestrator/{wechat,mcp.js,adapters.js}` 的 `.bak-20261124` 备份和上面的数据备份，重启 `agentdesk-wechat`。

## 2026-11-24 19:50（北京时间）· 客户端 0.4.11 · Windows 后台常驻 Bridge

- **改动**：新增 `background.js`；Windows 打包版在配置了主控 Bridge（`remote.json` 的 `orchestratorBridge`）时，把自己登记为开机启动（`HKCU\…\Run`，参数 `--background`）。后台启动不开窗口、只连主控并显示托盘图标；关掉窗口不退出（留在托盘、首次弹提示），托盘「退出」才真正退出并断开。再次打开 AgentDesk 会在同一进程里打开窗口。Bridge 没起来时照常开窗口。`config.json` 的 `"bridgeAtLogin": false` 可关闭开机启动。Mac 不受影响（仍是 LaunchAgent 独立 Bridge）。
- **VPS2**：无改动。
- **验证**：全部测试通过（新增 `test/background.test.js` 4 项）。Windows 实机（联想）待升级后核对：重启电脑不打开 AgentDesk，微信 `/设备` 显示联想在线。
- **回滚**：发更高版本撤回；单台电脑可在 `config.json` 设 `"bridgeAtLogin": false` 后重开 AgentDesk 取消开机启动。

## 2026-11-24 19:25（北京时间）· VPS2 · 微信助手电脑在线检测改为真实应答

- **问题**：16:52 Mac 合盖/睡眠时 `/设备` 仍显示「在线 1.8 小时」。旧检测只看主控的 SSH/Relay 通道标记；睡眠的电脑不会断开 TCP，VPS2 sshd（ClientAliveInterval 900 × 3）约 45 分钟才发现，Relay 同理。
- **改动**：`orchestrator/wechat/devices.js` 的 `probe` 在通道可用后再向 Bridge 发一次只读 `file.read locations`（默认 8 秒超时，`devicePingTimeoutMs` 可调），答不上来算离线；通道不可用时不发。新增 2 项测试。
- **VPS2**：只替换 `/opt/agentdesk-orchestrator/wechat/devices.js`（原文件备份 `devices.js.bak-20261124-ping`），重启 `agentdesk-wechat` 与 `agentdesk-wechat@2`；主控未重启。
- **验证**：微信相关测试 58 项全部通过；线上实测 Mac 在线（应答约 235 ms）、联想离线。
- **回滚**：用备份文件覆盖回去并重启两个微信实例。

## 2026-11-24 17:15（北京时间）· VPS1 / VPS2 · 第三台 Windows（win3）预配置

- **VPS2**：`config.json` 的 `workspaces`、`sshBridges`、`quotaBridges`、`relayBridges`、`projects` 加 `win3`（Git 镜像 `repos/win3.git` 由主控首次使用时自动建）；新增 `relay-win3.token`；重启主控和 `agentdesk-home-mount`，`bridge-win3.sock`、`bridge-win3-mount.sock` 已建立。改前备份 `config.json.bak-20261124-win3`。
- **VPS1**：Relay 注册表新增 `win3-bridge` ↔ `vps2-orchestrator-win3`，主控一端已上线。
- **Caddy（临时）**：:8443 加一条随机路径，只提供 0.4.10 Windows 安装包下载给新电脑（备份 `Caddyfile.bak-20261124-win3dl`），重启 Caddy 约 1 秒。装好后删掉。
- **钥匙（17:31）**：win3 的 codex/claude/grok/antigravity/bridge 五把公钥已写入 `/etc/ssh/agentdesk-authorized-keys`（单聊设备标签 `win3`，Bridge 限定 `ssh-gateway.js bridge-win3.sock bridge-win3-mount.sock`），改前备份 `/root/backups/agentdesk-authorized-keys.bak-20261124-173101-win3`。待 win3 真机验证单聊和群聊。
- **回滚**：恢复 `config.json.bak-20261124-win3` 并重启两个服务；VPS1 删掉这两条配对；恢复 Caddyfile 备份并重启 Caddy。

## 2026-11-24 16:30（北京时间）· 客户端 0.4.10 · 原生单聊支持本机技能；Mac 自签名

- **起因 1**：Mac 原生单聊里 `$college-lab-report` 不生效。原生单聊的 Codex 在 VPS2 沙箱里只看得到自己的 CODEX_HOME；客户端的本机技能上传仍走普通会话的路（远程工作区 `.agentdesk-skills` + 直连 Codex 的 `skills/extraRoots/set`），原生会话的 Codex 看不到，原生会话也不放行登记技能目录。模型只好自己用 local_shell 去 Mac 上找 SKILL.md。
- **改动 1**：`windows-native-seat.js` 新增 `installSkill`：经该会话的 Codex 用 `fs/writeFile` 写到 `CODEX_HOME/agentdesk-skills/<技能>`（CODEX_HOME 由 `skills/list` 的系统技能路径推出），`skills/extraRoots/set` 登记后 `forceReload` 确认识别；路径校验、单文件 ≤2 MB。`skills:upload` 带上 threadId，原生会话走 seat；`live.js` 改为会话建好后再上传技能（首条消息也能用）。普通会话不变。
- **起因 2**：原生单聊 `screencapture -l` 报 `could not create image from window`。Mac 版是临时签名（无 `_CodeSignature`），macOS 屏幕录制授权按版本失效。
- **改动 2**：没有 Developer ID 时用自签名证书签名（secret `MAC_SELF_SIGN_P12` / `MAC_SELF_SIGN_PASSWORD`，原件在 VPS2 root 目录，不入库）：`release.yml` 导入临时钥匙串，`build/notarize.js` afterSign 签名（不开 hardened runtime），CI 校验指定要求钉在这张证书上（certificate root/leaf），并对签名后的 App 跑终端和界面冒烟测试。更新上仍是未签名构建（`signed:false`，手动替换）。
- **VPS2**：无改动（skill 写入 `/root/.codex/agentdesk-skills`，由客户端经原生会话的 Codex 完成）。
- **验证**：`npm test` 通过（新增 `test/native-seat-skills.test.js`）；在 VPS2 用 Codex 0.171 实测 skills/list → fs/writeFile → extraRoots/set → 重新加载可识别；分支上手动跑发布流程（不上传）验证 Mac 签名和签名后启动。
- **用户步骤**：Mac 装上后在「屏幕与系统录音」里删掉 AgentDesk 再添加（最后一次）。
- **回滚**：客户端回到 0.4.9（授权会回到按版本失效）。

## 2026-11-24 13:30（北京时间）· 客户端 0.4.9 · Windows Bridge 目录原地切换

- **起因**：检查 Windows 是否有 0.4.8 的问题：Windows 的 `remote.json` 由接入脚本写入 `orchestratorBridge`（`~/.agentdesk/<设备>-bridge.json`，用户可写），不会「找不到 Bridge」。但 0.4.7 在 Windows 切换 root 时 `stopBridge()` 后立即 `startOrchestratorBridge()`：`stop` 是异步的（控制管道 `close` 回调后才关 `bridge.sqlite`），立即重启可能与旧实例冲突导致新 Bridge 起不来；且会结束正在运行的 Bridge 命令。
- **改动**：Windows 不重启 Bridge，写文件后直接改 `localBridgeSettings.workspaces[ws].root`（`WindowsOperations` 持有同一对象、每次请求现读 root）。Mac 仍 `launchctl kickstart`。
- **VPS2**：无改动。
- **验证**：`npm test` 通过。Windows 端日志读不到，需用户装好后试单聊/群聊。
- **回滚**：客户端回到 0.4.8。

## 2026-11-24 13:15（北京时间）· 客户端 0.4.8 · Mac 找不到 Bridge 配置文件

- **起因**：Mac 装上 0.4.7 后，「hi」（文件夹 `~/大学学习/华为ict`）完全访问单聊报「这台电脑没有可用的主控 Bridge 配置」；`mac-bridge.json` 未被改动、审计日志没有 `bridge_root`。`commandsFile()` 只认 `mac-remote.json` 的 `agentCommandsFile` / `orchestratorBridge`，这台 Mac 都没写 → `macBridgeSettings()` 为 null，`syncBridgeRoots` 无文件可改，本机命令列表也为空。0.4.5 之前的「Bridge 写入授权与本机目录不匹配」很可能也是这个原因。
- **改动**：Mac 上两者都没写时，回退到 `<userData>/bridge/mac-bridge.json`（launchd `local.agentdesk.mac-bridge` 实际使用的文件，存在才用）。
- **VPS2**：无改动。
- **验证**：`npm test` 通过；装上后看 Mac 审计日志 `bridge_root` ok、`mac-bridge.json` 的 `workspaces.mac.root` 变为项目文件夹。
- **回滚**：客户端回到 0.4.7；Bridge 配置用 `mac-bridge.json.bak-root-*` 恢复。

## 2026-11-24 13:10（北京时间）· 客户端 0.4.7（0.4.6 打包失败未发布）· Bridge 目录跟随项目；禁止个人文件夹作项目；删除防重复

- **起因**：Mac「hi」项目（文件夹为桌面）自动连上主控 `mac` 后，完全访问单聊报「该项目的 Bridge 写入授权与本机目录不匹配」；群聊任务 `d60f32a5` 的快照来自 `~/AgentDeskWorkspace`（`mountProject: AgentDeskWorkspace`），不是项目文件夹。Bridge 配置（Mac 为 launchd 的 `mac-bridge.json`，Windows 为进程内 Bridge）里工作区 `root` 是装机时写死的，客户端从未随项目更新（此前记录里「Bridge 根目录跟随当前项目」的说法不成立：`activateProject` 只改本机 workspace 服务）。
- **改动**：新增 `bridge-root.js`：项目绑定主控工作区时把该工作区的 Bridge `root` 改为项目文件夹（只改 root，保留 write/commands 等，先备份 `*.bak-root-<时间>`，原子写入，保持权限），然后 Windows 重启进程内 Bridge、Mac `launchctl kickstart -k local.agentdesk.mac-bridge`；在项目增改/选择后和启动时执行。个人文件夹（桌面、文稿、下载等）和不存在的目录不切换并提示。`refusedRoot` 新增个人顶层文件夹。单聊不匹配错误分三种说明（无 Bridge / 主机不一致 / 目录不一致）。项目菜单删除：进行中提示并忽略重复点击（Mac 审计日志里 9 次 `already_deleting`）。
- **VPS2**：无改动（`mountFor` 每个任务向 Bridge 现问 `mount_info`，会跟随新 root）。
- **验证**：`npm test` 通过；新增 `test/bridge-root.test.js`、扩展 `windows-native-desktop.test.js`。
- **0.4.6**：标签已推送，但 Mac/Windows 打包时新测试失败（macOS 临时目录 `/var`→`/private/var` 使「桌面」判断未识别；Windows 无 0600 权限位），未上传。0.4.7 改为两边都用真实路径比较用户目录，测试在 Windows 跳过权限位检查。
- **回滚**：客户端回到 0.4.5；Bridge 配置用 `mac-bridge.json.bak-root-*` 恢复并重启 Bridge。

## 2026-11-24 12:40（北京时间）· VPS2 配置 + 客户端 0.4.5 · 去掉本地示例，新建项目必须连主控

- **起因**：0.4.4 后 Mac 新建「hi」仍是本地示例，提示「主控没有给这台电脑分配工作区」。VPS2 `/etc/agentdesk-orchestrator/config.json` 一直没有 `projects` 段，`route_status` 给每台设备回 `projects: []`，客户端没有空闲工作区可选。另外客户端真实模式仍加载 billing-service / web-dashboard / infra-scripts 演示项目和会话。
- **VPS2（12:17）**：`config.json` 加 `projects`：`mac`、`windows`、`lenovo` 各一个（`members` 和 `workspaces` 都只含本设备）。备份 `config.json.bak-20261124-projects`；重启主控，重新启动 `agentdesk-home-mount`。以后新接入设备也要补一条。
- **客户端 0.4.5**：真实模式不再加载内置演示数据（项目、会话、改动、文件树、终端）；新建项目对话框去掉「本地示例」，没有空闲工作区时不能创建并说明原因；读到空闲工作区后，未连主控的旧项目自动连接（不弹确认，清掉示例记录，保留文件夹和单聊）。工作区全被占用时示例提示条仍会显示原因。
- **验证**：`npm test` 通过。
- **回滚**：VPS2 配置用备份文件覆盖后重启主控；客户端回到 0.4.4。

## 2026-11-24 11:42（北京时间）· VPS2 · 群聊步骤与微信助手隔离 CLI 对话记录；Antigravity 整目录独立

- **改动**（`42b54be`）：
  - `adapters.js` 新增 `history` 参数：群聊步骤按发起设备（`history: 'group-<bridge>'`，scheduler 传入）各用一份 CLI 对话记录（`cli-history/adapter-group-<bridge>/<provider>`）；未传的调用方（微信助手）用 `adapter-default`。它们都看不到单聊记录，彼此也看不到。
  - `project-delete.js` 删除群聊项目时一并清理该设备那份记录。
  - `cli-history.js`：Antigravity 改为整个 `.gemini/antigravity-cli` 目录按实例独立（首次只复制 bin、builtin、设置等，不复制任何历史），只把登录令牌 `antigravity-oauth-token`（原地写入）挂回共用的那份。原因：上一版按单个文件挂载 `conversation_summaries.db`，它的 WAL 日志（`-wal/-shm`）仍在共用目录里，两台设备同时使用时可能互相套用日志、损坏数据库。上一版部署后没有任何设备用过（`cli-history` 为空），无实际影响。11:30 已先单独替换 `cli-history.js` 并经 `agent-chat.sh` 端到端验证（WAL 落在设备目录、摘要缓存可写、续聊正常）。
  - 带上了微信分支已在现网的 `adapters.js` 一行（`mcp.scopeArg`），避免覆盖。
- **VPS2**：备份到 `/root/backups/agentdesk-deploy-group-isolation-20261124-114150CST/`（含 `ROLLBACK.sh`）；维护模式排空（无运行任务）→ 替换 `adapters.js`、`scheduler.js`、`project-delete.js`、`cli-history.js`（逐字节一致）→ 重启主控（旧进程停止超时被 KILL，新进程正常，NRestarts=0）→ 重新启动 `agentdesk-home-mount`（随主控停掉）→ `doctor` 全部 ok → 退出维护模式。**没有重启 `agentdesk-wechat`**（另一会话在开发），它下次重启后才用新的 `adapters.js`。
- **验证**：`npm test` 590 项通过；新增真实 bwrap 测试：设备 A 的群聊步骤只列出自己的会话、登录可用、共用目录和设备 B 的记录不可读、新会话写入 A 的目录。
- **Codex 未做**：Codex 自带沙盒支持 `permissions.<档>.filesystem` 禁读（`codex sandbox` 实测有效，可写目录用 `:workspace_roots`），但命令行 `--sandbox` 会覆盖权限档，单聊「完全访问」不进沙盒；需改 Codex 启动方式并处理 git 工作树和家目录挂载，单独做。
- **回滚**：`sh /root/backups/agentdesk-deploy-group-isolation-20261124-114150CST/ROLLBACK.sh`。

## 2026-11-24 11:45（北京时间）· 客户端 0.4.4 · Mac + Windows 推送更新

- **起因**：Mac「hi」、Lenovo「群聊Projects」的群聊里组长和 AI 回复都是「示例：……」：新建项目对话框「主控项目」默认「本地示例」，建出的项目没有 `serverProject`，客户端按示例运行（`isExample`），任务从未发到 VPS2（主控数据库里没有这些任务）。
- **改动**：新建项目默认选中这台电脑空闲的主控工作区，「本地示例（不连主控，AI 不会真的工作）」放最后；工作区被占用时说明被哪个项目占用。示例项目群聊顶部加提示条和「连接到主控」（`connectProject` → `projects.js bindWorkspace` 更新 `orchestratorWorkspace`，保留文件夹，清除示例记录）。一个工作区仍只连一个项目：Bridge 的工作区根目录跟随当前项目（`activateProject`），多个项目共用会取错快照，本次不放开。
- **VPS2**：没有改动。
- **验证**：`npm test` 全部通过；新增源码测试；`node --check` 通过。**没有**在真机上看过界面，需主人更新后确认。
- **回滚**：VPS2 `withdrawn.json` 加入 `0.4.4`。

## 2026-11-24 11:20（北京时间）· VPS2 · 单聊按设备隔离 CLI 对话记录

- **起因**：Lenovo 的 Antigravity 单聊用 shell 读到了共用 CLI 目录 `homes/antigravity/.gemini/antigravity-cli/brain/` 里微信助手那段对话的记录（Mac 桌面测试文件），并当成自己的经历回答。三家单聊、群聊、微信助手共用 `homes/<provider>`，沙盒把整个目录可写放入，任何会话都能读其他所有会话。
- **改动**（`200e9ca`）：新增 `orchestrator/cli-history.js`；`chat-server.js` 在沙盒里把对话记录相关的目录/文件换成本实例自己的副本（`STATE_DIR/cli-history/<instance>/…`，一台设备一份；原生会话一会话一份），登录凭据仍共用。Antigravity：`brain`、`conversations`、`annotations`、`implicit`、`log`、`presence`、`scratch`、`cache`、`crashes` 和 `conversation_summaries.db`、`jetbox_summaries_proto.pb`、`history.jsonl`；Claude：`.claude/{projects,sessions,session-env,shell-snapshots,todos,file-history,plans,paste-cache,debug}`、`.cache/claude-cli-nodejs`；Grok：`.grok/{sessions,logs,memtrace}`。旧对话第一次续聊时只把这一个对话从共用目录复制过来；删除单聊时一并删除本实例里的 Antigravity 记录。
- **已知**：`jetbox_summaries_proto.pb` 由 agy 用改名覆盖写入，被挂载的文件拒绝改名（EBUSY），agy 只在本设备日志里报错，对话不受影响。
- **VPS2**：备份 `chat-server.js` 到 `/root/backups/agentdesk-deploy-cli-history-20261124-111648CST/`（含 `ROLLBACK.sh`）；`install -m 0644` 部署 `chat-server.js`、`cli-history.js`，逐字节核对一致。chat-server 每次单聊连接单独启动，**没有重启主控**；已连着的单聊要「重新连接」后生效。
- **验证**：`npm test` 586 项通过；VPS2 上用真实 agy 直接跑和经 `agent-chat.sh` 端到端各跑一次（临时设备 `isotest`）：新对话只写入设备目录，共用目录不变；shell 列 `brain` 只看到自己的 1 个对话（改前 70 多个）；续聊记得上一句；删除单聊后设备目录里的记录清空。测试数据已删除。
- **仍未隔离**：群聊步骤与微信助手之间仍共用 `homes/<provider>`（它们已读不到各设备单聊）；Codex 走另一套机制，未改。
- **回滚**：`sh /root/backups/agentdesk-deploy-cli-history-20261124-111648CST/ROLLBACK.sh`。

## 2026-11-24 10:45（北京时间）· 客户端 0.4.3 · Mac + Windows 推送更新

- **版本**：0.4.3（上一版 0.4.2）。本机文件夹不存在的项目可以直接删除：`project-deletion.js` 新增 `folderMissing`，文件夹不存在时按「保留文件夹」处理（跳过重叠、顶层目录、工作树等本机检查，不删任何本机文件），确认后再核对一次文件夹仍不存在，否则停止。确认框加一行「本机文件夹已不存在」。
- **起因**：Lenovo 上「群聊Projects」（`D:\agentdesk\群聊Projects`，已不存在）删除失败 4 次：「视频」项目绑定 `D:\agentdesk`，重叠检查只比路径，误判重叠。
- **Antigravity 新建会话失败排查**：客户端 `windows-native-chat/threads.json`、`leases.json` 均为空，VPS2 上该设备三家单聊线程表为空，删除墓碑只有已删项目 `c414483b…`；今天 VPS2 没有新建原生座位。结论：不是旧会话没清干净，与文件夹不存在有关，删掉或重新选择文件夹后复测。
- **VPS2**：没有改动。
- **验证**：`npm test` 全部通过；新增 2 项删除测试（父文件夹被其他项目绑定时可删、确认后文件夹重新出现则停止）。
- **回滚**：VPS2 `withdrawn.json` 加入 `0.4.3`。

## 2026-11-24 10:30（北京时间）· 客户端 0.4.2 · Mac + Windows 推送更新

- **版本**：0.4.2（上一版 0.4.1）。包含 11-23 已合入 main 的修复（本机文件夹不存在时提示并可重新选择；磁盘根下文件夹的项目可删除；删除失败记录原因类别），加上本次两项 Windows 反馈：
  - 项目「···」菜单 / 右键新增「更改本机文件夹…」（只改绑定，不移动文件；仅本机项目显示），复用 0.4.2 的 `relink`；
  - 「需要加只读权限」提示的 icacls 命令改成 PowerShell 写法 `${env:USERNAME}`，路径加引号（原来写的是 cmd 的 `%USERNAME%`，在 PowerShell 里照抄会出错）。
- **起因**：Lenovo（Windows）0.4.1 上项目文件夹 `D:\agentdesk\群聊Projects` 不存在，右侧显示 ENOENT + icacls 提示，删除项目 4 次失败（审计日志 `project_change remove failed`）。
- **VPS2**：没有改动。顺带把昨天 15:49 随主控重启停掉、没有自动起来的 `agentdesk-home-mount` 重新启动（只读挂载，读截图和 Lenovo 日志用）。
- **验证**：`npm test` 全部通过；新增测试覆盖 icacls 写法和菜单项。发布运行、VPS2 收包结果见本次汇报。
- **未验证**：Lenovo 上 Antigravity「新建会话失败：client_loop: send disconnect: Connection reset / native_bridge_disconnected」原因未查明（服务端日志无记录，时间上与文件夹不存在同时出现），待 0.4.2 重新选择文件夹后复测。
- **回滚**：在 VPS2 `withdrawn.json` 加入 `0.4.2`。

## 2026-11-24 02:40（北京时间）· VPS2 · 微信办公助手删除企业微信通道，只保留个人微信 ClawBot

- **改动**：删除企业微信智能机器人通道（`bot.js`、`wechat.env.example`、`@wecom/aibot-node-sdk` 依赖、对应测试；文件校验测试移到 `test/wechat-deliver.test.js`）；`service.js` 只用 ClawBot；unit 去掉 `EnvironmentFile`。文档改为只描述 ClawBot。
- **VPS2**：删除 `/etc/agentdesk-orchestrator/wechat.env`（企业微信 Bot ID / Secret）和 `wechat.json` 的旧备份；`wechat.json` 去掉 `channel` 和企业微信 userid；`/opt/agentdesk-orchestrator/wechat/` 重新部署（`node_modules` 只剩 `qrcode-terminal`）；重启 `agentdesk-wechat`，日志 `ilink connected`，白名单 1 人（扫码人）。企业微信后台的 AgentDesk 机器人需管理员自行删除或停用。
- **验证**：微信相关测试 39 项全部通过。
- **回滚**：git 回到 df4dd89 重新部署；企业微信机器人需在后台重新获取 Secret。

## 2026-11-24 02:30（北京时间）· VPS2 · 微信办公助手改为个人微信 ClawBot + 引导式流程，合并到 main

- **通道**：新增 `ilink.js`（个人微信 ClawBot，腾讯 iLink 协议，对齐官方插件 2.4.10）并设为默认；`login.js` 终端扫码登录，扫码人自动为管理员。企业微信智能机器人通道（`bot.js`）保留，`wechat.json` 的 `channel` 切换。用户已扫码，服务已连上。
- **流程**：引导式——需求/文件 → 回 1/2/3 选档（回错重提示）→ 收集 →「开始」组长出方案（附预计用时）→ 改方案可多轮 →「完成」执行交付；执行超出预计 1.5 倍提醒一次。命令统一为「/」紧跟数字或词：`/0` 帮助、`/1` 历史、`/2` 取消、`/3问题`、`/进12`、`/看12`、`/停12`、`/重试12`、`/重发12`。
- **VPS2**：替换 `/opt/agentdesk-orchestrator/wechat/*.js`，`npm ci` 增加 `qrcode-terminal`；unit 的 `EnvironmentFile` 改为可选；`wechat.json` 设 `channel: "ilink"`，保留临时 `tiers.planner = codex`（Claude 登录过期）。重启 `agentdesk-wechat`；主控未动。
- **验证**：`npm test` 590 项，583 通过，7 跳过，0 失败（微信相关 45 项，含假 iLink 服务的收发与 AES 往返）。
- **回滚**：`wechat.json` 改 `channel: "wecom"` 并重启，或按上一条整体回滚。

## 2026-11-24 01:40（北京时间）· VPS2 · 微信办公助手（企业微信智能机器人长连接）预部署

- **改动**：新增独立服务 `agentdesk-wechat`（分支 `feat/wechat-lite`，`orchestrator/wechat/`）。通道为企业微信智能机器人 API 模式长连接，官方 SDK `@wecom/aibot-node-sdk` 1.0.7；取代当天早些时候的自建应用 HTTP 回调方案（`wecom.js`、`probe.js` 已删除）。草稿 +「开始」、三档执行、额度闸门（剩余低于 8% 不开工）、白名单与限流、按 userid 隔离、docx/pptx/xlsx 校验后上传并主动推送给任务所有者、失败重试与 `/重发`。
- **VPS2**：
  - 办公工具链：apt 装 LibreOffice（writer/calc/impress）、pandoc、fonts-noto-cjk；`/opt/agentdesk-office/{venv,bin,GUIDE.md}`（`install-office.sh`）。
  - 代码：`/opt/agentdesk-orchestrator/wechat/`（含 `node_modules`，`npm ci --omit=dev --ignore-scripts`）。
  - 配置：`/etc/agentdesk-orchestrator/wechat.env`（Bot ID / Secret，root:agentdesk 0640，**尚未填写**）、`wechat.json`（`allowUsers` 为空）。
  - systemd：`/etc/systemd/system/agentdesk-wechat.service` 已安装，**未启用、未启动**。
  - Caddy：早些时候为 HTTP 回调加的 `/wecom/*` 路由已撤回，恢复原配置（备份 `Caddyfile.bak-20261123-161719-wecom`），重启 Caddy 两次，各断约 1 秒。
  - 主控 `agentdesk-orchestrator`、enrollment：未改动、未重启。
- **验证**：`npm test` 581 项，574 通过，7 跳过，0 失败（微信相关 36 项）。用假凭据启动服务：VPS2 能连上长连接，官方返回 853000 认证失败，日志与重连行为正确。真实 CLI 端到端：低档（组长临时换 Codex，因 Claude 登录过期）把 40 行销售明细做成带公式、柱状图、排名的 xlsx，约 8.6 分钟。
- **待办**：填写机器人凭据后启用服务并做手机端实测；Claude 在 `homes/claude` 的登录已过期（11-22），需管理员重新登录（主控群聊和单聊同样受影响）。
- **回滚**：`systemctl disable --now agentdesk-wechat`，删除 `/etc/systemd/system/agentdesk-wechat.service`、`/opt/agentdesk-orchestrator/wechat/`、`/etc/agentdesk-orchestrator/wechat.{env,json}`；工具链可保留或 `apt remove` 并删除 `/opt/agentdesk-office`。

## 2026-11-23 23:10（北京时间）· 客户端 0.4.1 · 更新下载先走 VPS1、失败退回 VPS2

- **改动**：Windows Bridge 处理 `client_update` / `client_update_read` 时先走 Relay（VPS1），Relay 不在线或读取出错时同一请求改走直连 SSH（VPS2），并在 1 分钟内跳过 Relay；线路状态每 5 秒查一次，不再每块都查；单块超时 10 秒改 30 秒；客户端并发读取 4 块改 8 块。
- **背景**：Lenovo 0.3.10 → 0.4.0 下载约 28–70 KB/s，Mac 29 秒完成；每块读取前多一次线路查询，往返翻倍。
- **测试目的**：Lenovo 已在 22:53 自动安装 0.4.0（`update_install installed`），这是第一次验证 Windows 自动检查、自动后台下载。0.4.0 → 0.4.1 仍按 0.4.0 的方式（直连）下载。
- **VPS2**：无改动（主控按 `relay:<名字>` 识别设备，原本就接受经 Relay 的更新读取）。
- **验证**：`npm test` 543 项，536 通过，7 项跳过，0 失败。

## 2026-11-23 22:45（北京时间）· VPS2 · 单聊沙箱偶发「bwrap: Can't bind mount /oldroot/」、Antigravity 全部模型

- **问题**：Antigravity / Claude / Grok 单聊偶发「本轮失败：bwrap: Can't bind mount /oldroot/ on /newroot/ … remount "/newroot/srv/claude-shared/.claude.json": No such file or directory」，6 小时内 17 次。`/srv/claude-shared/.claude.json` 是 `/root/.claude.json` 的单文件 bind；root 的 Claude Code 每次替换该文件后挂载指向已删除的文件，AppArmor 拒绝 bwrap 重新挂载它（"deleted entry"），整个沙箱起不来。
- **修复**：`sandbox.js` 不再整体 `--ro-bind / /`，改为逐个只读挂载根目录下的文件夹、重建 bin/lib 等符号链接，跳过 `/srv`（没有 CLI 需要），最后把新根设为只读。在 VPS2 上人为制造 `/srv` 下的失效单文件挂载复现：旧沙箱报同样错误，新沙箱正常，`/usr` 与根目录仍只读。
- **Antigravity**：单聊服务的 agy 登录换成能用 Gemini 4 的账号（旧凭据备份 `/root/backups/agy-chat-token.bak-20261123`）；`chat-server.js` / `model-catalog.js` 部署，单聊菜单列出 agy 全部 23 个模型（主控派活目录仍只用 Gemini）。
- **VPS2**：替换 `/opt/agentdesk-orchestrator/{sandbox.js,chat-server.js,model-catalog.js}`，旧文件备份在 `/root/backups/orchestrator-20261123-sandbox-agy/`。单聊服务按连接启动，新连接即用新代码；**主控（群聊）需重启 `agentdesk-orchestrator` 才用新沙箱，尚未重启**。
- **验证**：`npm test` 542 项，535 通过，7 项跳过，0 失败。
- **回滚**：把备份的三个文件拷回 `/opt/agentdesk-orchestrator/`。

## 2026-11-23 22:20（北京时间）· 客户端 0.4.0 · 更新日志、自动下载更新、刷新模型、额度离线显示

- **更新日志**：新增 `CHANGELOG.md`，每版一节；发版时取出这一节作为更新说明随包上传，「更新」对话框显示「X.Y.Z 更新内容」，更新后显示「本版更新内容」。没有这一节的版本，release.yml 在 meta 步骤就停止。
- **自动下载**：未签名的 Windows / Mac 构建也自动检查（启动 30 秒、每 24 小时、网络恢复、服务器通知）并后台下载；安装规则不变（Windows 点「重启并更新」，Mac 手动替换）。0.3.x → 0.4.0 仍需手动点一次下载。
- **刷新模型**：输入框模型选择旁新增刷新按钮，重新读取当前单聊的模型列表。
- **Antigravity 单聊模型**：`chat-server.js` 的 model/list 改为列出 agy 的全部模型（主控派活目录仍只用 Gemini）。**VPS2 尚未部署这两个文件**，待主人确认。
- **删除项目**：与其他项目共用远程目录时，只删属于本项目的会话，不再报「多个项目共用这个远程目录」。
- **额度离线**：主控连不上时额度窗口只显示「离线」（去掉示例数据）；快照来源的额度显示离线；Codex 断开时状态栏显示「用量 离线」。
- **VPS2**：无改动。
- **验证**：`npm test` 541 项，534 通过，7 项跳过，0 失败。未在真机上点验。

## 2026-11-23 21:10（北京时间）· VPS1 / VPS2 · 第二台 Windows（Lenovo）接入群聊主控

- **背景**：有两台 Windows。原来那台（工作区 `windows`）今天没连 VPS2；Lenovo（`lenovo_actjm6t3`）只登记了单聊钥匙，没有 Bridge，也就没有群聊主控。
- **VPS2**：新建空仓库 `repos/lenovo.git`；`config.json` 的 `sshBridges`、`quotaBridges` 加 `lenovo`，`workspaces` 加 `lenovo`，`relayBridges` 加 `lenovo`；新增 `relay-lenovo.token`；重启主控和 `agentdesk-home-mount`，`bridge-lenovo.sock`、`bridge-lenovo-mount.sock` 已建立。改前备份 `config.json.bak-20261123-lenovo`。
- **VPS1**：Relay 注册表新增 `lenovo-bridge` ↔ `vps2-orchestrator-lenovo`，主控一端已上线。
- **待办**：Lenovo 运行配置脚本生成 Bridge 钥匙，把公钥发回后，在 `/etc/ssh/agentdesk-authorized-keys` 加一行（限定 `ssh-gateway.js bridge-lenovo.sock bridge-lenovo-mount.sock`）。
- **回滚**：恢复 `config.json.bak-20261123-lenovo` 并重启两个服务；VPS1 删掉这两条配对。

## 2026-11-23 21:01（北京时间）· VPS1 / VPS2 · Windows 接入备用线路（Relay）主控

- **问题**：Windows 只有 SSH 主线路，Relay 上没有它的配对，VPS2 的 `relayBridges` 里也只有 mac，所以 Windows 没有备用线路的主控。另外发现 Mac Bridge 的 `relay.host` 还是 VPS1 的旧 IP，Mac 一端从未连上 Relay（要在 Mac 上改，见对话记录）。
- **VPS1**：Relay 注册表新增永久配对 `windows-bridge` ↔ `vps2-orchestrator-windows`（只写令牌摘要）。改前备份在 VPS1 `/root/relay-devices.json.bak-20261123-*`。
- **VPS2**：新增 `/etc/agentdesk-orchestrator/relay-windows.token`（root:agentdesk 0640），`config.json` 的 `relayBridges` 加 `windows`，重启主控。改前备份 `config.json.bak-20261123-win-relay`。Relay 日志确认 `vps2-orchestrator-windows` 已上线。
- **Windows**：待在本机运行配置脚本（写 Bridge 令牌、CA，并在 Bridge 配置加 `relay`），重启应用后 Relay 日志应出现 `connected device=windows-bridge`。
- **回滚**：VPS2 恢复 `config.json.bak-20261123-win-relay` 并重启主控；VPS1 从注册表删掉这两条（或恢复备份），服务 2 秒内自动生效。

## 2026-11-23 21:10（北京时间）· 客户端 0.3.10 · 0.3.9 重发、清理残留的原生单聊记录

- **0.3.9 未发出**：Windows 打包前的测试失败。新加的测试比较临时目录路径时没有统一 Windows 的 8.3 短路径（`RUNNER~1`）；功能代码无问题。测试改用 `realpathSync.native` 后以 0.3.10 重发，内容包含 0.3.9 的全部改动（见下条）。标签 v0.3.9 保留。
- **Mac 报错「载入历史失败：该单聊属于另一个已授权的本机项目」「删除失败：找不到本机项目目录」**：Mac 的 `native-chat/threads.json` 里有 16 条原生单聊记录，属于已不在配置里的旧项目（`~/Desktop`）。「ict」用的是共用的云端目录，所以这些旧 Codex 会话被列到了它下面；打开时记录指向别的项目，删除时又找不到那个项目。
- **修复**：配置正常载入后，启动时清掉所属项目已不存在的原生单聊记录和租约（配置读不出或为空时不清）；删除单聊或项目时，所属项目不存在的记录直接移除本机记录，不再报错。审计事件 `native_orphan_prune`。
- **VPS2**：无改动。
- **验证**：`npm test` 534 项，527 通过，7 项跳过，0 失败。

## 2026-11-23 21:00（北京时间）· 客户端 0.3.9 · 新建项目先建本机 Git 仓库、附件上传进度条

- **新建项目**：「新建项目」对话框里多了「本机文件夹」，可先点「选择…」；没选的话点「创建」时会弹出选择框，取消则不创建。所选文件夹按原有规则处理 Git：普通文件夹 `git init`，空文件夹另建 `.gitignore` 并做首个提交，已在仓库里的沿用父仓库。主控项目绑定照旧保留，群聊不受影响；绑定的文件夹只是工作目录，群聊和单聊读取其他位置文件的权限不变。
- **群聊里的单聊**：以前建的、还没登记的群聊项目，第一次开单聊时也先选本机文件夹并初始化 Git（以前只登记成云端项目，单聊因缺本机目录无法开始），主控绑定保留。
- **附件上传进度条**：Claude / Grok / Antigravity 单聊（含群聊里开的）的附件按服务器已收字节填充进度条；Codex 单聊附件一个文件一次请求，显示「第几个/共几个」和流动进度条。另外所有进行中的上传都显示在右下角浮动的上传面板里，面板放在最上层（有弹窗时放进弹窗里，和提示条同一规则），在群聊界面或打开弹窗时也看得到。群聊附件随消息发送，本次未改。
- **VPS2**：无改动。
- **验证**：`npm test` 532 项，525 通过，7 项跳过，0 失败。未在真机上点验。

## 2026-11-23 20:00 后（北京时间）· 客户端 0.3.8 · 删除时跳过未加载的会话

- **问题**：Mac 上删除项目「ai」报「删除项目没有完成：thread not loaded: 01a20661-…」。删除前会向 VPS2 的 Codex 查每个原生单聊的工作目录；这个会话在 Codex 那边未加载，回的是 `thread not loaded`，只有 `not found` 被当作可跳过，删除整体中止。
- **修复**：`thread not loaded` 与 `not found` 同样视为会话已不存在（项目删除的预览和远程步骤、单聊删除）。原生会话一侧另外放行「Codex 尚无可恢复的历史记录」。
- **VPS2**：主控代码无改动。同日把 autumnmoon.top / claude.autumnmoon.top 的 HTTPS 从宝塔 nginx 443 迁到 Caddy 8443，443 交还 AgentDesk 密码登录服务（见服务器备份 `/root/backups/site-443-to-8443-*`，内含 ROLLBACK.sh）。
- **验证**：`npm test` 529 项，522 通过，7 项跳过，0 失败。

## 2026-11-23 20:50（北京时间）· 客户端 0.3.7 · 缩放快捷键

- **问题**：Windows 上 Ctrl+`-` 能缩小，Ctrl+`=` 不能放大。Electron 默认菜单的放大键是 Ctrl+Plus，在 Windows 键盘上需要 Shift。
- **修复**：主进程统一处理缩放键：Ctrl（macOS 为 ⌘）加 `=`/`+` 放大、`-` 缩小、`0` 恢复，主键盘和小键盘都可用，每次半档，限制在 -3～4 级。未在真实 Windows 上验证。
- **VPS2**：无改动。
- **验证**：`npm test` 529 项，522 通过，7 项跳过，0 失败。

## 2026-11-23 20:30（北京时间）· 客户端 0.3.6 · 推送更新下载提速与重试

- **问题**：Mac 0.3.2 → 0.3.4 推送下载很慢，14 秒和 44 秒后失败。安装包约 122 MB，按 128 KiB 一块经 SSH 控制通道逐块读取（约 930 次往返，经 VPS1 跳板），任一块超时整个下载失败、不重试。
- **修复**：本机下载源同时保持 4 块读取，按顺序输出；单块读取在线路类错误时重试，最多 5 次、间隔递增；明确拒绝（版本已不提供、文件已变化等）不重试。新增重试与拒绝的测试。只对已装 0.3.6 及以后的客户端生效；更早的版本需手动安装一次。
- **Windows**：Windows Bridge 当天没有连接 VPS2；`agentdesk-enrollment`（密码登录）自 11-18 起因 443 被宝塔 nginx 占用而无法启动，未处理，待主人决定。
- **VPS2**：无改动。
- **验证**：`npm test` 529 项，521 通过，7 项跳过，1 项失败为 VPS2 环境偶发（沙盒挂载时 `/srv/claude-shared/.claude.json` 正被定时服务替换），单独重跑通过。

## 2026-11-23 20:10（北京时间）· 客户端 0.3.5 · 群聊项目可以删除

- **问题**：群聊里建的项目（没有绑定本机目录，如 ICT、ict、is）不在「删除项目」范围内，右键和「···」都没有删除；只能逐个删群聊，且 VPS 上的群聊任务不会删除。
- **修复**：这类项目的项目行也有「···」和右键「删除项目…」。先向 VPS2 预览任务数量，原生确认窗口说明范围，确认后删除 VPS2 上该项目的群聊任务（日志、工作树、CLI 会话、项目分支），再清本机补丁、群聊、派遣记录和单聊会话。`project_delete` 由主进程发出时保留该项目自己的工作区，不再被当前项目的工作区覆盖。
- **发布**：0.3.4 已推送（Mac、Windows），本版用于第二次推送更新测试。0.3.3 上传时 GitHub 到 VPS2 连接超时未上传，已由 0.3.4 取代。
- **VPS2**：无改动。
- **验证**：`npm test` 529 项，522 通过，7 项跳过，0 失败。

## 2026-11-23 19:30（北京时间）· 客户端 0.3.4 · 桌面无访问权限时也能删除项目

- **问题**：Mac 0.3.2 上删除项目「ai」（绑定 `~/Desktop`）两次失败，均未连接 VPS2。AgentDesk 没有 macOS「桌面文件夹」访问权限，0.3.2 新增的「桌面 `.git` 是否为空仓库」检查读取桌面时被拒绝，直接报错。
- **修复**：个人文件夹无法读取时视为保留：不碰文件夹和 `.git`，只解除绑定并清理 AgentDesk 数据和 VPS 工作区。新增测试以无权读取的目录验证（root 环境跳过，CI 执行）。
- **VPS2**：无改动。
- **验证**：`npm test` 529 项，522 通过，7 项跳过，0 失败；以非 root 用户单独运行删除测试 12 项全部通过。

## 2026-11-23 19:00（北京时间）· 客户端 0.3.3 · 推送更新测试版

- **用途**：验证 Mac 从 0.3.2 经 VPS2 推送更新到 0.3.3。0.2.9 → 0.3.2 的推送下载在 Mac 上 0.1 秒内失败，VPS2 未收到读取请求；审计日志过滤了 `error` 字段，原因未知，主人随后手动安装了 0.3.2。
- **改动**：
  - 审计日志保留 `error`（错误类别）、`version`、`agent`；下载失败另记错误码，下次失败可直接定位。
  - 侧栏项目行悬停显示「···」，点开即「删除项目…」，不再只靠右键；菜单里的删除项与其他项用分隔线隔开。
  - 提示条加层级，弹窗打开时显示在弹窗内，不再被挡住（例如附件超过 25 MB 的失败提示）；长提示停留时间按长度延长，最多 6 秒。
- **VPS2**：无改动。
- **验证**：`npm test` 528 项，522 通过，6 项环境跳过，0 失败。

## 2026-11-23 16:30（北京时间）· 客户端 0.3.2 · 修复项目和单聊删除

- **事故**：03:14（UTC）Mac 上删除项目「ai」时，VPS 步骤把共用的 Codex 工作目录 `/var/lib/agentdesk-orchestrator/desktop-workspace` 整个删除（项目没有单独的远程目录，代码回落到共用目录）。`codex-desktop.sh` 以 `set -eu` 进入该目录，所以之后 Codex 无法启动。本机步骤要删除整个 `~/Desktop`，被 macOS 权限拦下，桌面文件未受影响；之后每次重试都卡在同一处。已在 VPS2 以 agentdesk 属主重建该空目录。
- **修复**：
  - 项目绑定的是个人文件夹（家目录下的直接子目录，或桌面、文稿、下载等）时，只解除绑定，文件全部保留；只删除没有任何提交的空 `.git`。
  - VPS 共用工作区不再整体删除；没有其他项目在用时清空其内容，目录本身保留。只有项目单独绑定的远程目录才整个删除。旧的半途删除计划里记录的共用目录会被忽略，重试可以继续完成。
  - 单聊右键新增「删除…」：原生确认窗口说明范围，先删 VPS 上的会话记录和 CLI 会话文件，再删本机的撤销存档、命令记录和独立工作树。
  - 删除失败改为弹窗显示原因，并写入审计日志。
- **发版**：`v0.3.0` 标签的 Mac 打包失败（未配签名时 `CSC_LINK` 为空字符串，electron-builder 当成路径报 `not a file`），未上传。`release.yml` 改为签名变量为空时先清除，改发 0.3.1。`v0.3.1` 两个平台打包成功，上传失败：GitHub secret `VPS2_UPDATE_PORT` 末尾带换行，ssh 报 `Bad port`。上传步骤改为去掉端口和目标的首尾空白，改发 0.3.2。
- **VPS2**：主控代码无变化，未重启。
- **验证**：`npm test` 528 项，522 通过，6 项环境跳过，0 失败；新增个人文件夹保留与空 `.git` 删除的测试。

## 2026-11-23 16:03 · GitHub 主线 d62b2f6 · Mac 新版部署

- 从 GitHub 获取并快进到主线 `d62b2f6`，包含项目清理、原生会话重连恢复、Mac 手动安装更新及连接重试修复。上一轮 Windows CI 的 SQLite 清理顺序问题已由本次主线修正。
- 重新构建并安装 Apple Silicon 应用，安装与构建的 app.asar 哈希一致。VPS2 与 Mac Bridge 的全部 JS 文件均与主线源码一致，VPS 日更脚本及两个 systemd 单元的哈希也一致，服务 active，原定时器 enabled。
- 按新版部署说明安装本机 `local.agentdesk.cli-update` 任务，每小时检查一次，美东每日 12:00 后更新，首次检查退出码为 0。本次没有强制立即更新四个模型 CLI。
- 本地 526 项测试中 520 通过、6 项环境跳过、0 失败。主线 CI 的 Ubuntu、Windows、macOS 和 Relay 测试全部通过。打包版 zsh/bash 交互、重连及删除项目后的终端和租约清理检查通过。
- 旧应用保存在用户 Applications 下的本次替换备份目录，可用原 `6192109` 构建回退；本机更新任务可用 `node scripts/local-cli-update.js --uninstall` 移除。

## 2026-11-23 · GitHub 主线 d62b2f6 · Mac 新版部署

- 从 GitHub 获取并快进到主线 `d62b2f6`，包含项目清理、原生会话重连恢复、Mac 手动安装更新及连接重试修复。上一轮 Windows CI 的 SQLite 清理顺序问题已由本次主线修正。
- 重新构建并安装 Apple Silicon 应用，安装与构建的 app.asar 哈希一致。VPS2 与 Mac Bridge 的全部 JS 文件均与主线源码一致，VPS 日更脚本及两个 systemd 单元的哈希也一致，服务 active，原定时器 enabled。
- 按新版部署说明安装本机 `local.agentdesk.cli-update` 任务，每小时检查一次，美东每日 12:00 后更新，首次检查退出码为 0。本次没有强制立即更新四个模型 CLI。
- 本地 526 项测试中 520 通过、6 项环境跳过、0 失败。主线 CI 的 Ubuntu、Windows、macOS 和 Relay 测试全部通过。打包版 zsh/bash 交互、重连及删除项目后的终端和租约清理检查通过。
- 旧应用保存在用户 Applications 下的本次替换备份目录，可用原 `6192109` 构建回退；本机更新任务可用 `node scripts/local-cli-update.js --uninstall` 移除。

## 2026-11-23 11:02（北京时间）· 项目删除联动清理

- 删除项目改为检查两端数据范围、显示原生确认窗口，再清理本机目录和 `.git`、关联工作树、会话、附件、命令与终端、撤销存档，以及 VPS 的任务、日志、上传与 CLI 会话数据。GitHub 仓库按用户选择保留。共享 Git 缓存清理本项目的工作树与分支，独占的托管副本整库删除。
- 清理计划先持久化，任一步失败保留项目入口并支持重试。设备和服务端保留删除标记，防止旧会话与群聊缓存重新出现。远程目录共享、授权目录变化、单聊仍在执行及未确认的本机写入会显示具体错误。删除确认窗口列明实际目录和记录数量。
- VPS2 在维护模式排空后更新相关运行文件，服务重启并确认控制 socket 就绪后退出维护。最终增量更新的回退文件在 `/root/backups/agentdesk-project-delete-20261123-030146`，此前整批更新备份在 `/root/backups/agentdesk-project-delete-20261123-024527`。配置、登录凭据与 systemd 单元沿用既有设置。
- Mac 后台 Bridge 同步完整 JS 运行文件，Apple Silicon 应用重新打包安装，安装与测试构建的 app.asar 哈希一致。核对旧 Worker 没有子进程与未结束命令后退休，后续由新版按需启动。
- 自动测试共 519 项，513 通过、6 项环境跳过、0 失败。新测试覆盖真实 Git 和关联工作树清理、共享项目隔离、取消、失败重试、分页、会话索引和模型记录清理，以及真实 Bridge 控制通道的两端删除流程。
- 打包版验证 zsh/bash 输出、接管、中断、调整大小、重连和项目删除后的终端及租约清理。真实窗口使用独立配置和临时项目核对两端删除范围，取消后文件、`.git` 和注册记录均存在。现网 Bridge 的预览接口通过。Codex 的真实 CLI 在全新临时配置中完成初始化、列表查询和不存在会话的删除，未调用模型。
- 本次实际删除仅针对测试数据。Windows 安装由对应设备后续更新应用，跨平台逻辑由 CI 验证。

## 2026-11-23 10:00（北京时间）· Mac 新版合并、部署与实测

- 合入主线 `ba56ac9`，合并提交 `8320835`。解决 `main.js` 的更新状态检查冲突，保留此前 Grok 直连回复修复和右侧浅色终端。
- VPS2 运行目录的 80 个 `orchestrator/*.js` 与本次源码逐字节对应，服务 active、NRestarts=0，维护关闭且无运行中任务。本次更新部署 Mac 后台 Bridge 和 Apple Silicon 应用，Bridge 为 running，安装包与测试构建的 app.asar 哈希一致。
- 自动测试共 505 项，499 通过、6 项环境跳过、0 失败。打包版真实 zsh/bash 输出、AI 输入、人工接管、Ctrl+C、调整大小和重连恢复通过。
- 打包版真实界面完成 Grok 问答卡渲染、未回答提交阻止、选择提交及模型继续回复，Codex 的只读规划提问也完成同样往返。完全访问开关与下拉同步，右侧终端为浅色，更新弹窗经 Mac Bridge 查询成功，无页面异常。
- 真实群聊控制通道提交 Codex 只读对话并收到预期回复，任务 completed。该检查覆盖成员对话调度，不包含多成员改文件、补丁应用及验收全流程。
- 首次界面测试在项目初始化完成前选会话，实际落在 Codex，工具请求未成功。纠正测试等待条件并校验实际成员后，两家提问往返通过。
- 修正打包界面自测的配置隔离，启动和失败诊断均显式指定临时 user-data-dir，避免 macOS 忽略 HOME 而写入用户配置。清理本次生成的 CI 测试项目并恢复原项目选择。
- Claude 登录验证按用户要求延后。本次没有重测 Antigravity 真实对话。生产更新存储暂无版本，下载、差分更新和安装流程本次仅由自动测试覆盖。
- 回退可从原 `bf276db` 重新构建。替换应用时保留旧应用备份及设备配置、聊天数据。

## 2026-11-23 09:20（北京时间）· VPS2 · 客户端更新服务上线（main `837e328`）

- **源码**：`main` 上的 `837e328`（单聊问答卡合并，包含 `feat/safe-differential-updates-20261122` 的客户端更新服务端）。部署前的运行树是 06:22 那次部署的结果：`a4f24cc` 的服务端文件，已经有 `client-updates.js`、`client-update-intake.js`、`update-manifest.js`、`worker-idle.js` 以及 `client_update`、`client_update_read`、`open_tasks`，但没有存储、上传账户和强制命令。那次部署没有写进本日志；部署前核对过，运行树与它的 `runtime-after.sha256` 完全一致。
- **代码**：
  - 进维护模式，确认 `running=[]`、`queued=0`、`ready=true`，并且没有 CLI 子进程；
  - 用 `install -m 0644` 替换 5 个文件：`ask-user.js`（新增）、`chat-mcp.js`、`chat-server.js`、`windows-native-desktop.js`、`windows-native-seat.js`；逐个 `node --check`，装完 `cmp` 一致，以 agentdesk 用户试加载；
  - 09:21:04 重启 `agentdesk-orchestrator`，09:21:21 退出维护。

  现在主控用到的全部文件与 `837e328` 的 `orchestrator/` 一致。**没有运行 `install-ubuntu.sh`**，也没有改 systemd 单元、drop-in、`config.json`、nginx 或防火墙。
- **发布通道**（布局见 [AUTO-UPDATE.md](AUTO-UPDATE.md) §6）：
  - 存储 `/var/lib/agentdesk-client-updates`，加上状态目录里的符号链接 `client-updates`；
  - 系统用户 `agentdesk-update`；
  - `sshd_config.d/56-agentdesk-update.conf`（只追加 AllowUsers 和这个用户的限制）；
  - `/etc/ssh/agentdesk-update-authorized-keys`（`restrict` + 强制命令）；
  - CI 钥匙放在 root 专用目录。

  `sshd -t` 通过；`sshd -T` 显示除 AllowUsers 多了一项外，全局设置与部署前逐项一致。**sshd 还没有 reload**（本次会话的权限设置不允许执行），所以上传账户还没生效，需要主人执行 `systemctl reload ssh`。
- **验证**：
  - `npm test`（`node --test`）：505 项，499 通过，0 失败，6 跳过；
  - 部署后服务 active，NRestarts=0，没有 warning 及以上的日志，监听端口与部署前一致；
  - `doctor`：codex、claude、grok、antigravity 均 ok，`anyLead=true`，`blocked={}`；
  - 任务状态计数与部署前一致。
- **验收**（隔离目录 `/var/tmp/adcu-accept-20261123`，测试版本 0.9.x，生产存储里没有任何版本）：
  - 接收：真实强制命令程序以 `agentdesk-update` 运行，拒绝 14 种非法上传，不留残留；`receive()`（GitHub 复核用替身）通过 14 项，包括版本只增不改、并发锁，以及上传账户改不了撤回和灰度文件；真实 GitHub API 复核拒绝了「标签与提交不符」「run 不是这个标签触发的」「标签不存在」三种情况；
  - 分发：以 agentdesk 运行，配合客户端真实的回环适配器，25 项全部通过，包括 25 MB 安装包按 128 KiB 分块下载且 sha512 一致、Range 差分拼装、撤回、按设备灰度和暂停、文件被改动后拒绝提供；
  - 现网：经运行中主控的 admin socket，9 项全部通过；
  - 旧客户端兼容：claude、grok、antigravity 三家单聊服务，12 项全部通过。
- **顺带修复**（客户端，下个正式版本生效）：`update-transport.js` 在下载时每次等待背压都会加一个 `close` 监听且不移除，大文件会触发 `MaxListenersExceededWarning`。已修复并加回归测试。
- **没有验证**：
  - 经真实 SSH 的上传（要等 reload）；
  - GitHub Actions 到 VPS2 的实际上传（要等 secret 和第一个正式标签）；
  - GitHub runner 能否连到 VPS2 的 22 端口（本次会话无权读取防火墙规则）；
  - 真实 electron-updater 的 blockmap 差分；
  - 真实电脑上的下载和安装；
  - Mac Bridge 白名单。
- **回滚**：VPS2 上 `/root/backups/agentdesk-clientupdate-deploy-20261123-092044CST/rollback.sh code|channel|all`。`code` 恢复 5 个文件并重启，`channel` 拆除上传通道。

## 2026-11-22 · Mac 本机 · 合并新版并部署验收

- **源码**：主线 `bd24c0e` 合入 `codex/terminal-workspace-panel`，运行代码提交 `5daced7`；保留右侧“检查工作区 → 终端”及跟随主题的浅色配色。
- **部署**：重新构建 Apple Silicon 的 0.2.9 应用，替换本机用户 Applications 中的 AgentDesk；同步后台 Bridge 的 `orchestrator/*.js`，重启后状态为 running。保留连接配置、项目与聊天数据。按用户此前要求删除替换下来的旧应用副本。
- **验证**：
  - Node 测试共 436 项：430 通过、6 项条件跳过、0 失败。
  - 打包应用真实 zsh/bash：输出、AI 写入、接管、Ctrl+C、调整大小、重连恢复均通过。
  - 隔离测试配置下的打包窗口：xterm 渲染、添加附件成功提示、群聊项目登记后添加附件、未处理失败提示均通过。该检查调用窗口及主进程接口，不调用模型。
  - 包内 153 个源码文件与工作树逐字节一致；已安装应用与构建产物的 app.asar 哈希一致；后台 Bridge 的全部 JS 文件匹配源码。
  - 已安装应用实际窗口确认 Codex SSH 已连接，右侧浅色终端页签正常。
- **VPS2**：只读检查，未修改或重启。主控及 home-mount 为 active；chat-server、permission-prompt、windows-native-seat 与本次源码哈希相同；部署前无 running/applying/testing 任务。
- **未覆盖**：四家真实模型问权限、子代理、群聊端到端任务及真实 git push 验收；单聊 v2 未在本次启用。
- **回退**：可从此前 `db3c273` 构建上一版本；安装时保留现有设备配置和聊天数据。

## 2026-11-22 18:00 后（北京时间）· 客户端 · 添加附件的成功提示

- **问题**：「添加附件成功的提示在本机部署上没看到」。在 Claude/Grok/Antigravity 单聊、原生（provider-direct）单聊、群聊里，选择、拖入、粘贴附件成功后都没有任何提示，只有出错和打包文件夹时才有。在 v1 服务端上（没有上传回执，directChatV2 未开）就完全看不到反馈。
- **修复**（只改客户端：`src/attach-notice.js` 新增，并修改 `live.js`、`provider-direct.js`、`orchestrator.js`、`index.html`）：
  - 添加成功就提示，例如“已添加 N 个附件（先存在本机，发送消息时一起上传）”；群聊是“发送任务时一起交给组长和成员”；服务端确认会立即上传时（v2）提示“正在上传”；
  - 服务端回执到达时提示“附件已上传，服务器已校验”；
  - 消息或任务发送成功后提示“N 个附件已随消息发送 / 随任务提交”。
- **VPS2**：没有改动，也没有重新部署（服务端不需要变化）。
- **验证**：单元测试，加上打包后应用窗口里的检查（CI 的 Terminal packaging check）。主人本机装上新的安装包后才能看到。

## 2026-11-22 17:40（北京时间）· VPS2 · 上线 2026-11-22（权限统一）

- **源码**：`main` 上的 `531b33f`，内容是 `f6d3e96` 权限统一、`45045c0` 和 `0fb7f60` 文档，加上本次 Antigravity 的改动。部署前运行树是 `80fbb2d`（群聊 v7 审计版）。
- **做法**：
  - 备份运行树、配置、单元文件和 drop-in；
  - 进维护模式；
  - 用 `install -m 0644` 只替换有变化的 `orchestrator/*.js`，共 11 个：adapters、chat-server、group-features、group-local、permission-prompt（新增）、platform-mac、scheduler、terminal-sessions、windows-native-seat、windows-project-leases、windows；装完逐字节核对一致；
  - 重启 `agentdesk-orchestrator`，然后退出维护模式。

  **没有运行 `install-ubuntu.sh`**：现网的 `agentdesk-home-mount.service` 有 drop-in，单元文件与仓库一致，`agent-chat.sh` 也没变，所以不覆盖单元、不 daemon-reload。
- **配置**：没有改。核对过 [ROLLOUT-2026-11-22.md](ROLLOUT-2026-11-22.md) §2.3 和 [UPDATE-DIRECTION.md](UPDATE-DIRECTION.md) §3 要求的各项：
  - `adapters.{claude,grok,antigravity}.sandbox` 已配置；
  - `groupFeatures` 中 `anyLead`、`localStages`、`localCopy`、`credentialSandbox`、`envFix` 都是 true（14 项全开）；
  - `routing.implement` Codex 排第一；
  - `homeMounts` 为 true，`discoverModels` 为 true；
  - `adapters.claude.models` 已列出。
- **Antigravity（ROLLOUT §5）**：
  - `execute_url` 在原生单聊（`chat-server.js`）和群聊（`adapters.js`）里都从 deny 移到了 allow；
  - 权限说明改为四家同名；
  - 子代理**没有加**：`agy --help`（1.5.14）里没有子代理或浏览器子代理工具的权限名，按文档“不要猜”跳过。
- **验证**：
  - `npm test`：427 项，`# fail 0`（Node 24 和 Node 22）；
  - 部署后服务 active，NRestarts=0；home-mount 为 active；17:40 以来没有 warning 及以上的日志；监听端口与部署前一致；配置 sha256 不变；
  - `ad doctor`：ok，codex、claude、grok、antigravity 均可用，`anyLead: true`；
  - 用已安装的代码和一个替身 CLI 核对：Antigravity 群聊步骤的 `--settings` 里 `execute_url(*)` 在 allow 中；两段权限说明都写明四家；
  - 原生单聊服务（antigravity、claude）用临时状态目录完成 initialize；
  - directChatV2 没有打开（没有 `devices.json`）。
- **主人决定**（原文「1按最新的来，2没有其他解决办法算了，3vps和软件部署好，本机我来」）：Mac 群聊命令只挡 AgentDesk 密钥目录；Antigravity 子代理跳过；VPS2 和安装包到此部署好，本机安装和验收由主人做。
- **没有验证**：ROLLOUT §6 的每台电脑验收（四家单聊问权限、`git push`、`ls ~/.agentdesk` 被拒、子代理、Mac 群聊 `git push`）要在用户的 Mac/Windows 上、装上新客户端后进行，本次没有做。原生单聊里已经打开的会话要关掉重开，才会用新权限。
- **回滚**：VPS2 上 `/root/backups/agentdesk-deploy-rollout-20261122-174040CST/ROLLBACK.md`（恢复运行树 tgz，然后重启）。
