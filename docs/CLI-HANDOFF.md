# CLI 单聊转交：架构与实施方案

状态：2026-11-30，原生 CLI 单聊第一版已实现（0.5.19）。下文保留设计与后续阶段。当前客户端根据设备、项目和新单聊 ID 绑定交接，不需要在启动命令中传 `h=`。电脑上的 Git 状态由客户端读取。原单聊升级后需至少打开一次，以便服务端确认项目归属。

当前实现可抽取 Claude、Codex 的会话，支持四种 CLI 接手。只有能读取目标会话记录时才能自动确认收到。未确认时可点「查看交接状态」重新发送。没有原会话记录时会保留可用的电脑命令和 Git 摘要。检查点发布、切回旧 AI 时只发送增量、Grok 和 Antigravity 专用读取器属于第二版。

## 1. 要做成什么样

单聊工具栏有一个「转交」按钮。当前 AI 额度快用完或已用完时按钮高亮。点开后弹窗列出可转交的 AI、具体模型、思考程度和剩余额度；用户选好后：

1. 当前单聊的 CLI 被停下；
2. AgentDesk 不调用任何模型，用程序拼出一份交接说明；
3. 自动新开一个单聊，目标 CLI 启动时第一条消息就是这份交接说明，接着干活；
4. 详细证据放在新单聊沙盒里的 `/handoff/`，目标 AI 需要时自己读。

项目不搬家：0.5.3 起项目就是挂载过来的用户电脑上的文件夹，新旧单聊用同一个挂载。

## 2. 设计原则

- **两层**：L1 是交接说明（一次性作为第一条消息注入，1000～3000 tokens）；L2 是证据文件（只读挂进沙盒，按需读）。
- **零额度可转**：转交不依赖原 AI 再说一句话。原 AI 平时发布的检查点有就用，没有也能转。
- **不改供应商的东西**：各 CLI 的会话文件只读不写；不往终端里替用户打字。
- **不碰用户项目**：交接数据不写进项目目录，不进 Git。
- **按设备隔离**：数据放在 VPS2 的 `cli-chats/<设备>/` 下，CLI 沙盒本来就只看得到自己设备的目录。
- **交接内容是数据，不是指令**：说明里写明「以用户最新要求和实际核验为准」。

## 3. 为什么和最初的设想不同

| 最初设想 | 现状 | 改为 |
|---|---|---|
| 程序记录每条消息、命令、测试结果 | 原生 TUI 只给终端字符，AgentDesk 看不到结构化事件 | **读各 CLI 自己的会话文件**（只读），从中抽用户消息、工具调用、命令和结果 |
| 通过 MCP 提供 handoff_list/read/search | CLI 沙盒里没有 AgentDesk 的 MCP，四家各配一套代价高 | 证据只读挂到 `/handoff/`，用 CLI 自带的读文件和 grep；第一版不做检索工具 |
| AI 在工作节点调用 handoff_publish | 原生 TUI 只按系统提示行事 | 系统提示里加一句；提供 `handoff` 命令（照 `pc` 的做法）；不发也能转 |
| 经消息入口注入 | 往终端打字时机不可靠 | 新 CLI **启动参数里的第一条消息**，只注入一次 |
| 发送成功即认为已收到 | — | 读新会话文件，出现交接标记才算收到 |

## 4. 已有、直接复用的

| 能力 | 位置 |
|---|---|
| 每个单聊的会话记录、续聊、会话失效重开 | `agentdesk-cli.js`：`chats/<provider>-<chat>.json`、`sessionArgs`、`checkRecord`、`findNewSession` |
| 停掉一个单聊的 CLI | `agentdesk-cli.js` 的 `stop` 子命令、`stopSession` |
| 沙盒、按设备家目录、额外只读挂载 | `cli-jail.js`、`plan()` 里的 `extra` / `readOnly` |
| 沙盒里的小命令连回外面 | `cli-pc.py` + `pcBridge`（同样的 socket 做法） |
| 客户端发 SSH 子命令 | `native-cli-ssh.js` 的 `upload`、`stop` |
| 新开单聊 | `src/native-cli.js` 的 `create(project, agent)` |
| 实时额度 | `orchestrator/quotas.js`、`status-hub.js`、工具栏「额度」 |
| 选模型和思考程度的弹窗 | 群聊失败换模型弹窗（`chooseHandover` 对应的界面） |
| 交接思路与措辞 | 群聊 `scheduler.js` 的 `handOver` |
| 项目快照 | `git-checkpoints.js`（`refs/agentdesk/checkpoints/*`） |

## 5. 存储

全部在 VPS2，跟着设备走：

```
<STATE>/cli-chats/<设备>/continuity/
├── state.sqlite                 # 结构化状态（node:sqlite，WAL）
└── <链>/                        # 一条转交链：同一件事在几个 AI 之间传
    ├── r<版本>/                 # 每次转交一份，只读挂成新单聊的 /handoff/
    │   ├── HANDOFF.md           # L1 原文（和注入的第一条消息相同）
    │   ├── INDEX.md             # 证据清单：文件名、来源、时间、可信度、大小
    │   ├── user-messages.md     # 原会话里用户的消息（脱敏、截断）
    │   ├── commands.md          # 跑过的命令和退出码（会话文件 + pc 记录）
    │   ├── failures.md          # 失败的命令、报错
    │   ├── changes.md           # git status / diff --stat（转交时取）
    │   └── checkpoint.md        # 原 AI 最后一次发布的检查点（有的话）
    └── inbox/<provider>-<chat>/ # 可写：沙盒里 `handoff publish` 写到这里
```

`state.sqlite` 表：

```sql
chains(id, project_id, created_at, revision)                       -- 链与当前版本号（单调递增）
members(chain_id, provider, chat_id, session, acked_revision)       -- 链上每个单聊已确认收到的版本
handoffs(id, chain_id, revision, from_provider, from_chat, to_provider, to_chat,
         model, effort, state, tokens_estimate, created_at, acked_at, error)
         -- state: preparing / launched / acked / failed
checkpoints(chain_id, provider, chat_id, at, revision, body)        -- 每个单聊只留最近 5 条
pc_runs(chat, at, command, exit_code, seconds)                       -- pc 命令记录，只记命令和退出码
```

这是单独的库，**不放进** `direct-chat-store.js`（那份约定只存元数据）。

限额：每次转交的证据目录不超过 2 MiB，单个文件 256 KiB；链保留 30 天；`checkpoints` 每个单聊 5 条；`pc_runs` 每个单聊 500 条。

## 6. 转交流程

```
客户端（转交按钮 → 弹窗 → 确定）
  └─ ssh agentdesk@vps2 handoff <from> <fromChat> <to> <toChat> <projectId> <model|-> <effort|->
       VPS2 agentdesk-cli.js handoff：
       1. 停原单聊（stopSession），等它的 dtach 会话退出（最多 10 秒）；
          有未结束的 pc 命令先取消，等返回。
       2. 采集（全部只读、不调模型）：
          a. 原会话文件 → 用户消息、命令、失败、改过的文件（见 §7）
          b. inbox 里最近的检查点
          c. pc_runs 里检查点之后的命令
          d. 项目 git 状态：经 pc 在用户电脑上跑 `git status --porcelain` 和 `git diff --stat`
             （挂载上跑太慢）；失败就写「未取到」
       3. 脱敏、截断，写 r<版本>/，拼 HANDOFF.md（§8 模板），估算 tokens
       4. handoffs 记一行 state=preparing，返回 handoffId
  └─ 客户端新建单聊（create，带 handoffId、model、effort）
       └─ ssh … cli <to> <toChat> … h=<handoffId>
            VPS2 plan()：
            - 新会话（record 是新建的）才注入；续聊不注入
            - /handoff/ 只读挂 r<版本>/，inbox 可写挂到 /run/agentdesk/handoff-inbox
            - 第一条消息 = HANDOFF.md；带 --model（选了的话）
            - handoffs.state = launched
            启动 30 秒内读新会话文件，找到交接标记 → state=acked，members.acked_revision=版本
            找不到 → 状态栏提示「交接未确认」，可一键重发
```

**重复点击**：同一原单聊有 `preparing` / `launched` 的转交时，再点返回同一个 handoffId，不重复建单聊。

**网络断了**：`handoff` 子命令幂等（同一参数返回同一 handoffId）；客户端按已有的 1/2/5/10/20/30 秒重试。

**原会话文件读不到**：降级为「用户需求 + 检查点 + git 状态 + pc 记录」，在说明里写清缺了什么。

## 7. 从会话文件里抽什么

| CLI | 会话文件（VPS2 上该设备的家目录里） | 第一版 |
|---|---|---|
| Claude | `home/claude/.claude/projects/<工作目录，/ 换成 ->/<session>.jsonl` | 抽 |
| Codex | `home/codex/.codex/sessions/<年>/<月>/<日>/*.jsonl`（`findNewSession` 已能定位） | 抽 |
| Grok | 待查格式 | 读不了就降级 |
| Antigravity | `home/antigravity/.gemini/antigravity-cli/conversations/<id>.db`（SQLite） | 待查格式，读不了就降级 |

抽取规则（`orchestrator/cli-handoff.js` 里每家一个小读取器）：

- 用户消息：全部保留在 L2；L1 放第一条（任务目标）和最后 3 条（最新要求）。
- 工具调用：命令、退出码、耗时；失败的单列。输出只留末尾 40 行。
- 改过的文件：编辑、写入类工具的路径，去重。
- AI 的最后一条回复：截取 1500 字，作为「原 AI 停下时在做什么」。
- 只扫描最后 4 MiB，避免巨大的会话拖慢转交。

## 8. 交接说明模板（L1）

程序拼接，不调模型。开头带标记行，用来确认收到：

```
[AgentDesk 交接 h-<handoffId> r<版本>] 你在接续另一个 AI（<来源 AI>/<模型>）没做完的任务。

【用户目标】      第一条用户消息（必要时截断）
【最新要求】      最后 3 条用户消息
【原 AI 停下时】  最后一条回复的摘录；检查点时间：<时间或「无」>
【当前进度】      检查点里的进度；没有检查点时写「无检查点，以下据记录推断」
【已改文件】      会话里改过的文件 + git status
【失败过的做法】  失败的命令和报错（各一行）
【下一步】        检查点里的下一步；没有就写「先核对已改文件和最新要求再决定」
【未确认的】      检查点之后发生的事、读不到的来源、git 状态是否取到
【证据】          /handoff/INDEX.md 列出全部文件；需要时再读，不要一次读完

以用户最新要求和实际核验结果为准，交接记录可能过时。先核对未确认的部分，再从下一步继续。
不要重新扫描整个项目，不要重复已有可靠结果的测试。
```

预算：目标 1500 tokens，上限 3000。超了按顺序裁剪：失败做法 → 已改文件（只留数量和前 20 个）→ 原 AI 摘录。**不裁**用户目标、最新要求、未确认的、证据位置。

## 9. 检查点（第二版）

- 系统提示（`prompt()`）加一句：「完成一个阶段、准备停下或额度快用完时，运行 `handoff publish`，写进度、关键决定、失败过的做法、下一步。」
- 新增 `orchestrator/cli-handoff.py`（照 `cli-pc.py`），在沙盒里挂成 `/usr/local/bin/handoff`：
  - `handoff publish`：从标准输入读文本（上限 16 KiB），写到 inbox 目录；
  - `handoff show`：显示 `/handoff/HANDOFF.md`。
- VPS2 在下次转交时读 inbox，存进 `checkpoints`。

## 10. 切回旧 AI（第二版）

- 转交目标是链上已有的单聊（它的 `members.acked_revision` 小于当前版本）：续聊原会话，只注入新增部分（`[AgentDesk 交接增量 r<旧>→r<新>]` + 这段时间的用户消息、命令、改动）。
- 原会话已失效（`checkRecord` 判为不存在），或差得太多（超过 3 个版本）：按新会话 + 完整说明处理。
- 状态和工作区都没变（版本号相同、git 状态相同）：什么都不注入。

## 11. 安全

- **脱敏**：写证据前替换常见的令牌和密钥格式（`sk-…`、`ghp_…`、`AKIA…`、`-----BEGIN … PRIVATE KEY-----`、`Bearer …`、URL 里的密码）。`adapters.js` 的 `redact` 只替换已知的配置值，这里要另写按格式匹配的规则，两者都用。
- **范围**：`handoff` 子命令只接受本设备（`AGENTDESK_DEVICE`）的单聊 id，链必须属于同一项目。
- **转交前停写**：原 CLI 停了、原单聊的 pc 命令结束了，才生成说明。原单聊之后再打开就是普通续聊，不再属于这次转交。
- **不是指令**：交接说明放在第一条用户消息里，不进系统提示；模板里写明以用户最新要求为准。

## 12. 代码改动清单

**VPS2（`orchestrator/`）**

| 文件 | 改动 |
|---|---|
| `cli-handoff.js`（新） | 存储（SQLite）、会话文件读取器、脱敏、拼说明、估算 tokens、确认收到 |
| `agentdesk-cli.js` | `handoff` 子命令；`cli` 请求多一个可选词 `h=<id>`（不影响旧客户端的 6/7/8 个词）；`plan()` 挂 `/handoff`、inbox，注入第一条消息、`--model`；启动后确认收到；`pcBridge` 把命令和退出码写进 `pc_runs` |
| `cli-jail.js` | 无需改（用已有的 `extra` / `readOnly`） |
| `cli-handoff.py`（新，第二版） | 沙盒里的 `handoff` 命令 |

各 CLI 第一条消息的传法（要在 VPS2 上逐个确认）：

| CLI | 交互界面带第一条消息 | 选模型 |
|---|---|---|
| Claude | `claude [--model X] "<消息>"` | `--model` |
| Codex | `codex [-m X] "<消息>"` | `-m` / `-c model=` |
| Grok | 待确认（`grok --help`） | `--model` |
| Antigravity | 待确认（`agy --help`） | `--model` |

不支持的，退回：把说明写进 `/handoff/HANDOFF.md`，系统提示里加「先读 /handoff/HANDOFF.md」。

**客户端**

| 文件 | 改动 |
|---|---|
| `orchestrator/native-cli-ssh.js` | `handoff(fields)`，照 `upload`、`stop` 的写法 |
| `main.js` | 把 `handoff` 加进 `tui:call` 允许的操作 |
| `src/native-cli.js` | 工具栏「转交」按钮（额度 ≥ 90% 或报额度用尽时高亮）；`create(project, agent, { handoffId, model, effort })` |
| 新：`src/handoff-dialog.js` | 弹窗：AI、模型、思考程度、剩余额度；默认选额度最多的另一家 |
| `src/native-cli-help.js` | 帮助页加转交说明 |

**测试（`test/cli-handoff.test.js`）**

- 读 Claude / Codex 会话样例（放 `test/fixtures/`）抽出用户消息、命令、失败、改过的文件；
- 预算裁剪不丢用户目标、最新要求、未确认的；
- 脱敏覆盖上面列的格式；
- 重复请求返回同一 handoffId；
- 会话文件缺失时降级，说明里写明缺了什么；
- 别的设备的 chat id 被拒；
- 确认收到：标记在新会话文件里 → acked，不在 → 保持 launched。

## 13. 分步实施

1. **第一版**（可以上线）：§5 存储、§6 流程、§7 Claude 和 Codex 读取器、§8 模板、§12 客户端按钮和弹窗、测试。
2. **第二版**：§9 检查点和 `handoff` 命令、§10 切回旧 AI、Grok 和 Antigravity 读取器。
3. **度量**：每次转交记 `tokens_estimate`、从点确定到新 CLI 出界面的时间、是否 acked；在帮助页或额度面板里显示。**token 少了多少不等于订阅额度省了多少**，只记 token 和次数，不换算成额度。

## 14. 部署

顺序：先 VPS2，再客户端。旧客户端不发 `h=`，不受影响；新客户端连旧 VPS2，`handoff` 会报请求无效，按钮提示「主控未更新」。

VPS2（读 `docs/DEPLOY.md` §1，先排空）：

```sh
cd <仓库目录> && git pull --ff-only
sudo bash orchestrator/install-ubuntu.sh
# agentdesk-cli.js 是 SSH 强制命令直接执行的，复制到 /opt 后新连接即生效；
# 已开着的 CLI 单聊不受影响，下次打开才用新代码
```

客户端：Actions 的 `Build release artifacts` 出包，按 `docs/AUTO-UPDATE.md` 推送更新。

**验收**（每台电脑做一遍）：

1. 在 Claude 单聊里做一半任务，点「转交」选 Codex：新单聊打开，第一条消息是交接说明，Codex 接着做。
2. 让原 AI 额度耗尽（或手动停掉）后转交：不再调用原 AI，照样能转。
3. 快速连点两次「转交」：只开一个新单聊。
4. 转交过程中断网再恢复：重试后完成，不重复。
5. 删掉原会话文件再转交：说明里写明「原会话记录读不到」，仍能转。
6. 新单聊里 `ls /handoff`、`cat /handoff/INDEX.md` 能看到证据；`ls /handoff/../` 看不到别的链和别的设备。
7. 记下：交接说明的 tokens、点确定到出界面的秒数、是否显示「已确认收到」。

**回滚**：客户端发更高版本去掉按钮；VPS2 `git checkout <上一个提交>` 后重跑安装脚本。`continuity/` 目录可以直接删，不影响单聊本身。

## 15. 待定

1. 旧的对话界面单聊要不要也有转交（第一版不做）。
2. Grok、Antigravity 交互界面能否带第一条消息、会话文件格式，部署时在 VPS2 上 `--help` 确认后补进 §7、§12。
3. 「额度快用完」的阈值：先定 90%，之后看实际情况调。
