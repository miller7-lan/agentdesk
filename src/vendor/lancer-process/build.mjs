// Rebuilds process.js and process.css (plus fonts) from a Lancer checkout at commit 0ccc458. Not part of the app or
// of `npm test`; run by hand when updating the vendored code (see README.md):
//
//   node build.mjs <lancer checkout at 0ccc458> <folder whose node_modules has the packages listed in README.md>
//
// Upstream files are bundled as they are. TEXT lists the few replacements (the product name in the title bar);
// each must match exactly once, so an upstream change fails the build.
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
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
  // A clicked node's guide line to its conversation row stays visible (AgentDesk's lanes view kept it until the node
  // was clicked again); upstream faded it to 0.18 once the pointer left. 0.3: seen, without cutting through the text.
  "process-curve-routes.ts": [
    ['opacity: kind === "selection" ? (state.hovered ? 0.75 : 0.18) : dim,', 'opacity: kind === "selection" ? (state.hovered ? 0.75 : 0.3) : dim,'],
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
// AgentDesk glyph, legend and label for 「要求返工」 (bundle-patches.mjs), applied to the built bundle.
const { patchBundle } = await import("./bundle-patches.mjs");
patchBundle(path.join(here, "process.js"));
// Upstream's stylesheet was a whole app's: universal and element rules (`*{margin:0;padding:0}`, `button{height:26px;
// white-space:nowrap}`) and variables on :root and body applied to all of AgentDesk while the surface showed, which
// squeezed AgentDesk's own buttons and lines on top of each other (2026-12-02). Element and universal rules now apply
// only inside the surface and not inside the elements AgentDesk places in it (entry.tsx marks them
// data-agentdesk-owned); :root variables and the body font move onto the surface itself.
const SCOPE = "@scope (.lancer-process) to ([data-agentdesk-owned])";
function topLevel(css) {
  const rules = [];
  let depth = 0, start = 0, quote = "";
  for (let i = 0; i < css.length; i += 1) {
    const c = css[i];
    if (quote) { if (c === "\\") i += 1; else if (c === quote) quote = ""; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (css.startsWith("/*", i)) { const end = css.indexOf("*/", i + 2); i = end < 0 ? css.length : end + 1; continue; }
    if (c === "{") depth += 1;
    else if (c === "}") { depth -= 1; if (depth === 0) { rules.push(css.slice(start, i + 1)); start = i + 1; } }
  }
  return { rules, rest: css.slice(start) };
}
const ELEMENT = /^(\*|html|body|button|input|select|textarea|a|img|svg|p|h[1-6]|ul|ol|li|pre|code|table)(?![\w-])/;
const cssFile = path.join(here, "process.css");
const { rules, rest } = topLevel(readFileSync(cssFile, "utf8"));
const kept = [], scoped = [];
for (const rule of rules) {
  const open = rule.indexOf("{");
  const selector = rule.slice(0, open).trim();
  const body = rule.slice(open);
  // Upstream's own theme scopes (light/dark resets for buttons, lists…) get the same lower boundary.
  if (selector.startsWith("@scope") && !/\)\s*to\s*\(/.test(selector)) { kept.push(selector + " to ([data-agentdesk-owned])" + body); continue; }
  if (selector.startsWith("@")) { kept.push(rule); continue; }
  const parts = selector.split(",").map((part) => part.trim());
  if (parts.some((part) => /^(html|body|#root)$/.test(part)) && parts.every((part) => /^(html|body|#root)$/.test(part)) && !/font/.test(body)) { kept.push(rule); continue; }
  if (selector === ":root" || selector === "body") { kept.push(".lancer-process" + body); continue; }
  if (parts.every((part) => !ELEMENT.test(part))) { kept.push(rule); continue; }
  scoped.push(rule);
}
writeFileSync(cssFile, kept.join("") + SCOPE + "{" + scoped.join("") + "}" + rest);
console.log("scoped " + scoped.length + " element rules and " + kept.filter((rule) => rule.startsWith("@scope")).length + " upstream scopes; moved :root/body onto the surface");
console.log("built process.js and process.css");
