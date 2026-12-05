# AgentDesk

Electron 桌面端（Windows、macOS）+ VPS2 上的编排主控（任意组员都可当组长，给其他成员派活）+ VPS1 上的 TLS Relay 备用线路；直连 VPS2 出现传输故障时，桌面端、单聊和 Bridge 还可经 VPS1 的受限 SSH 跳板自动回退（见 `docs/DEPLOY.md` §4）。

- 测试：`npm test`；改了 `relay/` 再跑 `cd relay && python3 -m unittest discover -s tests`。CI 在 Ubuntu、Windows、macOS 上跑同一套测试。
- **部署或修改 VPS2、Windows 端、Mac 端**（更新代码、改配置、确认生效、回滚）之前，读 `docs/DEPLOY.md`。
- **把各端升级到最新版本**：按 `docs/UPGRADE-2026-11.md` 逐项执行；交给本机 agent 的现成提示在 `docs/UPGRADE-PROMPTS.md`（Mac 负责 VPS2 和 Mac，Windows 只负责 Windows）。
- **2026-11-22 上线（权限统一、Mac 原生单聊）**：VPS2、Mac、Windows 各自要做的事和 Antigravity 待改项见 `docs/ROLLOUT-2026-11-22.md`。
- 当前定下的方向、未验收项和下一步见 `docs/UPDATE-DIRECTION.md`（2026-12-01 按 0.5.26 更新）；改群聊或单聊行为前先读。
- CLI 单聊「转交」（额度用完时换 AI 接着做）的架构与实施方案：`docs/CLI-HANDOFF.md`（第一版已实现，后续阶段见文档）。
- 故障修复助手（转交、CLI 单聊启动、群聊快照出故障且已知修法失败时，VPS2 上的修复 AI 以 agentdesk 用户在受限沙盒里修复并重试，记录只有管理员能看）：`docs/REPAIR-ASSISTANT.md`（0.7.0 已实现，第 0 节是实际做法；服务 `orchestrator/repair.js`，安装 `ops/repair-incidents/install-repair.sh`）。
- 群聊重新设计（每个项目一个组长、组长自己组班子和建子代理、在你设的上限内给权限、任务板认领与并行、程序接替、组长只看简报、读写查并行、项目记忆、主聊天清理、借鉴 Lancer 的子代理工具和能力表、泳道移植 Lancer GitTree）：`docs/GROUP-REDESIGN.md`（设计，未实现）。
- 群聊改造（每个项目一个 Linux 沙盒放项目副本，4 个 CLI 在里面用官方原生能力；每个写代码的成员一个分支和 worktree 并行，审查成员交简报，组长合并；点发送时拍开始快照、合并前存保存点、结果压成一个提交更新回原文件夹、可撤销；本机验证只在需要时做）：`docs/GROUP-SSH-BRANCHES.md`（0.8.8 起第 1–3 步第一版已实现：`group-git.js`、`orchestrator/group-transfer.js`、`scheduler.adoptStartSnapshot/buildResult`，开关 `groupFeatures.sandboxBranches`；其余见文档开头的进度）。
- 群聊的多任务线界面（旧版 Lancer 界面移植，头像、玻璃、浮空卡片、步骤细节、飞行、虚线传递，未合并到 main）：`docs/LANCER-UI.md`；改 `src/lancer-shell.js` 或重新打包 `src/vendor/lancer-process` 前先读。
- 分工和额度规则在 `orchestrator/routing.js`（0.11.2）：每种活四个成员都有位置，人只调顺序和模型（客户端 `src/quota-view.js` 存 `routeOrder`，随群聊任务发送）；组长可以是任何成员（`groupFeatures.anyLead: true`，VPS2 已开）；过软线只接排第一的活、过硬线停；名单里都接不了就等待，不补齐、不按额度调序、不强制交叉审查；Gemini 暂不接入。关掉 `anyLead` 才回到「Claude 只做规划、诊断、验收」。
- 真实 IP、私钥、令牌、密码只放在各端配置或 GitHub secret 里，仓库只放 `*.example.json`。
- 用户界面文字和文档用中文。
- 客户端内部更新（VPS2 下发、差分下载、安全重启门禁、发布流水线）：`docs/AUTO-UPDATE.md`；改 `before-quit`、单聊/终端/命令的运行状态或 Worker 协议时，同时维护 `update-gate.js` 的检查项。
- 单聊 v2（设备登记、每设备 SQLite、文件锁、附件回执、状态、升级、窄启动器）：`docs/DIRECT-CHAT-V2.md`；客户端接口 `docs/DIRECT-CHAT-V2-API.md`。`ad device approve/revoke` 只改登记表，SSH key 行由管理员手动写。
