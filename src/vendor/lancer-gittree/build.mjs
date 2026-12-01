// Rebuilds gittree.js and gittree.css from a Lancer checkout. Not part of the app or of `npm test`; run by hand
// when updating the vendored code (see README.md):
//
//   node build.mjs <lancer checkout> <folder with node_modules for react@19, react-dom@19, lucide-react, esbuild>
//
// The upstream files are bundled as they are. Only the user-visible English strings are replaced with Chinese
// (TEXT below); every replacement must match exactly once, so an upstream change fails the build instead of
// leaving English behind.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [lancer, modules] = process.argv.slice(2);
if (!lancer || !modules) throw new Error("usage: node build.mjs <lancer checkout> <node_modules parent folder>");
const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(modules, "package.json"));
const esbuild = require("esbuild");
const source = path.join(lancer, "apps/web/src/components/lancer-gittree");

const LABELS = {
  running: "进行中", waiting: "等待中", failed: "失败", done: "已完成", submit: "提交", handoff: "交接",
  checkpoint: "检查点", test: "测试", testFail: "测试失败", review: "审查", fork: "分支", merge: "合并",
  artifact: "产出", tool: "工具调用", model: "换模型", compact: "压缩上下文", wait: "等你", xref: "引用",
  error: "出错", retry: "重试", legendTitle: "图例",
};
const EVENT_NAMES = {
  Activity: "活动", Start: "开始", Save: "提交", Handoff: "交接", Checkpoint: "检查点", Test: "测试",
  Review: "审查", Branch: "分支", Merge: "合并", Artifact: "产出", "Tool call": "工具调用",
  "Model switch": "换模型", "Context compaction": "压缩上下文", "Awaiting input": "等你",
  "Cross-reference": "引用", Error: "出错", Retry: "重试",
};
const TEXT = {
  "process-tree.tsx": [
    ['"Unknown"', '"未知"'],
    ['lane.statusLabel === "Not started"', 'lane.statusLabel === "未开始"'],
    ['? "History unavailable"', '? "记录读不到"'],
    ['? "Not started"', '? "未开始"'],
    ['? "Unverified"', '? "未确认"'],
    ["<summary>Event legend</summary>", "<summary>图例</summary>"],
    ['"Test failed"', '"测试失败"'],
    ["`Open ${files[0]}`", "`打开 ${files[0]}`"],
    ["`Choose from ${fileLabel}`", "`从${fileLabel}中选择`"],
    ["`${files.length} files`", "`${files.length} 个文件`"],
    // The tooltip is position: fixed. Inside AgentDesk's panel (backdrop-filter) fixed positions are measured from
    // the panel, not the window, so the viewport coordinates are shifted by that panel's corner.
    ["const rect = element.getBoundingClientRect();\n              setTip({",
      "const rect = element.getBoundingClientRect();\n              const origin = fixedOrigin(element);\n              setTip({"],
    ["(ref.current?.getBoundingClientRect().left ?? rect.left) - 252,", "tipX(rect, ref.current),"],
    ["innerWidth - 250,\n                ),", "innerWidth - 250,\n                ) - origin.left,"],
    ["y: clamp(rect.top + rect.height / 2 - 30, 50, innerHeight - 120),", "y: clamp(rect.top + rect.height / 2 - 30, 50, innerHeight - 120) - origin.top,"],
    ["export function ProcessLaneHeads(", `// AgentDesk: the box that position: fixed is measured from (an ancestor with transform, filter, backdrop-filter…).
function fixedOrigin(node: Element): { left: number; top: number } {
  for (let element = node.parentElement; element; element = element.parentElement) {
    const style = getComputedStyle(element);
    if (style.transform !== "none" || style.filter !== "none" || style.backdropFilter !== "none" || style.perspective !== "none"
      || /paint|layout|strict|content/.test(style.contain) || /transform|filter/.test(style.willChange)) return element.getBoundingClientRect();
  }
  return { left: 0, top: 0 };
}
// AgentDesk: the tree sits in a side panel that clips what lies outside it, so the tooltip goes beside the node
// (right of it when there is room, else left), inside the tree, instead of left of the whole tree.
function tipX(rect: DOMRect, tree: Element | null): number {
  const box = tree?.getBoundingClientRect();
  const right = box ? box.right : innerWidth;
  return rect.right + 258 <= right ? rect.right + 8 : Math.max(box ? box.left + 8 : 8, rect.left - 252);
}
export function ProcessLaneHeads(`],
  ],
  "process-math.ts": Object.entries(EVENT_NAMES).map(([en, zh]) => [`: "${en}",`, `: "${zh}",`]),
  "labels.ts": Object.keys(LABELS).map((key) => [new RegExp(`(\\n  ${key}: )"[^"]*"`), `$1"${LABELS[key]}"`]),
};

const replace = (file, text) => {
  for (const [from, to] of TEXT[path.basename(file)] || []) {
    const count = typeof from === "string" ? text.split(from).length - 1 : (text.match(new RegExp(from, "g")) || []).length;
    if (count !== 1) throw new Error(`${path.basename(file)}: expected one match for ${from}, found ${count}`);
    text = text.replace(from, to);
  }
  return text;
};

await esbuild.build({
  entryPoints: [path.join(here, "entry.tsx")],
  bundle: true,
  format: "iife",
  minify: true,
  legalComments: "eof",
  target: "chrome118",
  charset: "utf8",
  jsx: "automatic",
  outfile: path.join(here, "gittree.js"),
  nodePaths: [path.join(modules, "node_modules")],
  define: { "process.env.NODE_ENV": '"production"' },
  banner: { js: "/* Lancer GitTree (MIT, Copyright (c) 2026 T3 Tools Inc.), bundled for AgentDesk; see README.md and LICENSE. */" },
  plugins: [{
    name: "lancer",
    setup(build) {
      build.onResolve({ filter: /^LANCER\// }, (args) => {
        const name = args.path.slice("LANCER/".length);
        const file = [".tsx", ".ts", ""].map((ext) => path.join(source, name + ext)).find((candidate) => {
          try { return readFileSync(candidate) && true; } catch { return false; }
        });
        return { path: file };
      });
      build.onResolve({ filter: /^@lancer\/shared\/path$/ }, () => ({ path: path.join(here, "path-stub.js") }));
      build.onResolve({ filter: /^\.\.\/\.\.\/lib\/observeResize$/ }, () => ({ path: path.join(lancer, "apps/web/src/lib/observeResize.ts") }));
      build.onLoad({ filter: /lancer-gittree[\\/][^\\/]+\.(tsx?|css)$/ }, (args) => {
        const text = replace(args.path, readFileSync(args.path, "utf8"));
        return { contents: text, loader: args.path.endsWith(".css") ? "css" : args.path.endsWith(".tsx") ? "tsx" : "ts", resolveDir: path.dirname(args.path) };
      });
    },
  }],
});
console.log("built gittree.js and gittree.css");
