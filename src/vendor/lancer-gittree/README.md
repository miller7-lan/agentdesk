# Lancer GitTree（第三方代码）

来源：[raylee-ai/lancer](https://github.com/raylee-ai/lancer)，提交 `78307bf`（2026-12-01 拉取），MIT 许可证，全文见同目录 [LICENSE](LICENSE)。

## 这里有什么

| 文件 | 内容 |
|---|---|
| `gittree.js`、`gittree.css` | 上游 `apps/web/src/components/lancer-gittree/` 的 `process-tree.tsx`、`process-glyph.tsx`、`process-math.ts`、`process-curve-routes.ts`、`geometry.ts`、`labels.ts`、`process-types.ts`、`gittree.css`，连同 React 19 和 lucide-react（各自的许可声明保留在 `gittree.js` 末尾），用 esbuild 打包成浏览器脚本，全局名 `LancerGitTree` |
| `entry.tsx` | AgentDesk 写的包装层，**不是**上游代码：用 `LancerGitTree.render(元素, 参数)` 挂载，取代上游应用里的状态存储 |
| `path-stub.js` | 上游 `packages/shared/src/path.ts` 里的 `fileBasename`（树只用到这一个函数） |
| `build.mjs` | 重新打包脚本 |

## 对上游的改动（打包时替换，`build.mjs` 里逐条列出，每条必须恰好匹配一次）

- 界面文字改成中文（事件名、状态、图例、文件提示）。
- 悬停提示框的位置：AgentDesk 的面板有毛玻璃效果，`position: fixed` 会以面板为基准，而且面板外的部分会被裁掉；改为按面板换算坐标，并放在节点旁边。

## 重新打包

```sh
git clone https://github.com/raylee-ai/lancer && (cd lancer && git checkout 78307bf)
mkdir gittree-deps && cd gittree-deps && npm init -y && npm i react@19.1.0 react-dom@19.1.0 lucide-react@0.460.0 esbuild@0.24.0 && cd ..
node src/vendor/lancer-gittree/build.mjs lancer gittree-deps
```

页面里由 `src/lanes.js` 的 `gitTreeData` 把群聊任务转成它要的数据，`src/orchestrator.js` 的 `mountLanes` 挂载。
