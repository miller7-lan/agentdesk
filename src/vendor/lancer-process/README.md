# Lancer 多任务线界面（第三方代码）

来源：[raylee-ai/lancer](https://github.com/raylee-ai/lancer)，提交 `0ccc458`（2026-11-17，新版 Lancer 已去掉这个界面），MIT 许可证，全文见同目录 [LICENSE](LICENSE)，上游说明见 [NOTICE](NOTICE)。界面怎么接进 AgentDesk 见 [docs/LANCER-UI.md](../../../docs/LANCER-UI.md)。

## 这里有什么

| 文件 | 内容 |
|---|---|
| `process.js`、`process.css` | 上游 `apps/desktop/src/features/conversation/lancer-process/` 的「多任务线 · 会话过程」界面（`LancerProcessSurface`：侧栏、接力条、对话、事件行、GitTree 任务树、图例、飞行动画）及它用到的上游样式，连同 React 19、lucide-react、@dnd-kit、shiki、react-markdown 等依赖（各自的许可声明保留在 `process.js` 末尾），用 esbuild 打包成浏览器脚本，全局名 `LancerProcess` |
| `fonts/` | 上游自带的 Inter 和 JetBrains Mono 字体文件 |
| `entry.tsx` | AgentDesk 写的包装层，**不是**上游代码：`LancerProcess.render(元素, 参数)` 挂载；展开、高亮、悬停、焦点这些界面状态留在这里，数据刷新不会把展开的行收起；接上游的实时飞行（`useLiveEmissions`）；把 AgentDesk 自己的输入框、标题栏按钮放进上游的插槽 |
| `build.mjs` | 重新打包脚本 |

## 对上游的改动（打包时替换，`build.mjs` 里逐条列出，每条必须恰好匹配一次，上游一变就打包失败）

- 标题栏产品名：`Lancer … Chat` 改成 `AgentDesk`。
- 头像：成员出现的地方（事件图标、会话行、对话头像、侧栏顶部和底部）优先用 `window.AgentDeskAvatarImages[成员]`，即 AgentDesk 自己的头像；侧栏「AI 助手」改成「成员」，列表用 `window.AgentDeskAssistants`；侧栏顶部文字用 `window.AgentDeskSidebarTitle`（项目名）。
- 等待行：上游展开后显示它演示用的标题选择（「标题 A · 一周通勤穿搭」），去掉；AgentDesk 在输入框上方的待回答框里回答组长。
- 「要求返工」节点：审查或验收要求返工不再画成红色错误，用橙色盾牌加回退箭头，图例和标签都叫「要求返工」（`bundle-patches.mjs`，打包后直接改 `process.js`，重新打包会自动再打一次）。
- 引导线：点中节点后，节点到对话行的连线上游在鼠标移开后降到 0.18 不透明度，改成 0.3，一直看得见又不压住对话文字。

## 重新打包

```sh
git clone https://github.com/raylee-ai/lancer lancer-old && (cd lancer-old && git checkout 0ccc458)
mkdir process-deps && cd process-deps && npm init -y && npm i react@19.1.0 react-dom@19.1.0 lucide-react@0.460.0 esbuild@0.24.0 \
  @dnd-kit/core @dnd-kit/sortable @dnd-kit/utilities lru-cache shiki@4.4.3 react-markdown@10.1.0 remark-gfm@4.0.1 && cd ..
node src/vendor/lancer-process/build.mjs lancer-old process-deps
```

缺包时 esbuild 会报出包名，按报错补装即可。
