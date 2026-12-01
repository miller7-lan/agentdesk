// Rebuilds process.js and process.css (plus fonts) from a Lancer checkout at commit 0ccc458. Not part of the app or
// of `npm test`; run by hand when updating the vendored code (see README.md):
//
//   node build.mjs <lancer checkout at 0ccc458> <folder whose node_modules has the packages listed in README.md>
//
// Upstream files are bundled as they are. TEXT lists the few replacements (the product name in the title bar);
// each must match exactly once, so an upstream change fails the build.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [lancer, modules] = process.argv.slice(2);
if (!lancer || !modules) throw new Error("usage: node build.mjs <lancer checkout> <node_modules parent folder>");
const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(modules, "package.json"));
const esbuild = require("esbuild");
const desktop = path.join(lancer, "apps/desktop");

// AgentDesk's avatars (window.AgentDeskAvatarImages: member id -> PNG data URL, drawn by src/avatars.js) replace
// Lancer's brand marks and portraits wherever a member is shown; its sidebar assistants become AgentDesk's members.
const AVATAR = "(window as any).AgentDeskAvatarImages";
const TEXT = {
  "process-surface.tsx": [
    ["Lancer<span>多任务线 · 会话过程 Chat</span>", "AgentDesk<span>多任务线 · 会话过程</span>"],
  ],
  "process-glyph.tsx": [
    ['    const icon = data.icons[actor?.icon ?? "openai"];\n    if (!icon) return null;',
      `    const portrait = ${AVATAR}?.[key];\n    if (portrait) return (<span className="ic ic-portrait" key={key} aria-hidden="true"><img src={portrait} alt="" draggable={false} /></span>);\n    const icon = data.icons[actor?.icon ?? "openai"];\n    if (!icon) return null;`],
  ],
  // A clicked node's guide line to its conversation row stays clearly visible (AgentDesk's lanes view kept it until the
  // node was clicked again); upstream faded it to 0.18 once the pointer left.
  "process-curve-routes.ts": [
    ['opacity: kind === "selection" ? (state.hovered ? 0.75 : 0.18) : dim,', 'opacity: kind === "selection" ? (state.hovered ? 0.75 : 0.6) : dim,'],
  ],
  "shell-session-row.tsx": [
    ["<ShellAssistantAvatar identity={active?.id ?? session.actor} avatar={active?.avatar} />",
      `<ShellAssistantAvatar identity={active?.id ?? session.actor} avatar={active?.avatar ?? ${AVATAR}?.[session.actor]} />`],
  ],
  "process-conversation-row.tsx": [
    ["avatar={data.assistants?.profiles.find((p) => p.id === data.assistantId)?.avatar}",
      `avatar={data.assistants?.profiles.find((p) => p.id === data.assistantId)?.avatar ?? ${AVATAR}?.[message.actor ?? ""]}`],
    // Upstream's wait rows show its demo's title choice; AgentDesk answers the lead in the box above the composer.
    ['{event.kind === "wait" ? (\n            <>', '{false ? (\n            <>'],
  ],
  "shell-sidebar.tsx": [
    ['<img src={lancerMark} alt="Lancer" />\n        Lancer\n', `<img src={${AVATAR}?.brand ?? lancerMark} alt="" />\n        {(window as any).AgentDeskSidebarTitle ?? "AgentDesk"}\n`],
    ["const assistants = data.assistants ?? DEFAULT_LANCER_ASSISTANTS;", "const assistants = data.assistants ?? (window as any).AgentDeskAssistants ?? DEFAULT_LANCER_ASSISTANTS;"],
    ["<span>AI 助手</span>", "<span>成员</span>"],
    ['<img className="shell-sidebar__local" src={lancerMark} alt="Lancer" />', `<img className="shell-sidebar__local" src={${AVATAR}?.brand ?? lancerMark} alt="" />`],
  ],
};
const replace = (file, text) => {
  for (const [from, to] of TEXT[path.basename(file)] || []) {
    const count = text.split(from).length - 1;
    if (count !== 1) throw new Error(`${path.basename(file)}: expected one match for ${from}, found ${count}`);
    text = text.replace(from, to);
  }
  return text;
};

await esbuild.build({
  entryPoints: { process: path.join(here, "entry.tsx") },
  bundle: true,
  format: "iife",
  minify: true,
  legalComments: "eof",
  target: "chrome118",
  charset: "utf8",
  jsx: "automatic",
  outdir: here,
  assetNames: "fonts/[name]",
  nodePaths: [path.join(modules, "node_modules")],
  loader: { ".png": "dataurl", ".svg": "dataurl", ".jpg": "dataurl", ".woff2": "file", ".woff": "file", ".ttf": "file" },
  define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false", "import.meta.env.PROD": "true", "import.meta.env.MODE": '"production"' },
  alias: {
    "@lancer/light-ui/running-border.css": path.join(lancer, "packages/light-ui/src/running-border.css"),
    "@lancer/light-ui": path.join(lancer, "packages/light-ui/src/index.ts"),
  },
  banner: { js: "/* Lancer process surface (MIT, Copyright (c) 2026 Matthew Lam), bundled for AgentDesk; see README.md, LICENSE and NOTICE. */" },
  plugins: [{
    name: "lancer-old",
    setup(build) {
      build.onResolve({ filter: /^OLD\// }, (args) => build.resolve("./" + args.path.slice(4), { resolveDir: path.join(desktop, "src"), kind: args.kind }));
      build.onResolve({ filter: /^OLDCONTRACTS\// }, (args) => build.resolve("./" + args.path.slice(13), { resolveDir: path.join(desktop, "contracts"), kind: args.kind }));
      build.onLoad({ filter: /(process-surface|process-glyph|shell-session-row|process-conversation-row|shell-sidebar|process-curve-routes)\.tsx?$/ }, (args) => ({ contents: replace(args.path, readFileSync(args.path, "utf8")), loader: args.path.endsWith(".ts") ? "ts" : "tsx", resolveDir: path.dirname(args.path) }));
    },
  }],
});
console.log("built process.js and process.css");
