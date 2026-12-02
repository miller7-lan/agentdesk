// AgentDesk changes applied to the built process.js (not upstream code). The upstream glyph switch, legend and kind
// labels are plain strings in the bundle; each patch must match exactly once (or be in place already) or it throws.
//
// 「要求返工」(rework): a review or acceptance that sent the work back is not an error. Upstream draws it with the red
// error glyph, which read as a failure on tasks that were in fact accepted (2026-12-02). It gets an amber shield
// with a return arrow, its own legend entry, and its own label.
import { readFileSync, writeFileSync } from "node:fs";

const SHIELD = 'M6.5 1 L12 3 V7 C12 10 9.5 12.3 6.5 13 C3.5 12.3 1 10 1 7 V3 Z';
export const PATCHES = [
  ['case"review":return(0,yA.jsx)("span",{className:"gs",',
    'case"rework":return(0,yA.jsx)("span",{className:"gs gs-rework",children:(0,yA.jsxs)("svg",{viewBox:"0 0 13 14",children:[(0,yA.jsx)("path",{d:"' + SHIELD +
    '",fill:"#d9822b"}),(0,yA.jsx)("path",{d:"M8.8 5.2 H5.2 M6.6 3.8 L5.2 5.2 L6.6 6.6 M5.2 5.2 C5.2 9.6 9 9.6 9 7.4",fill:"none",stroke:"#fff",strokeWidth:"1.3",strokeLinecap:"round"})]})});' +
    'case"review":return(0,yA.jsx)("span",{className:"gs",'],
  ['review:"审查通过",fork:"分叉"', 'review:"审查通过",rework:"要求返工",fork:"分叉"'],
  ['["review",j("lancer.trajectory.review")],', '["review",j("lancer.trajectory.review")],["rework","要求返工"],'],
  // Markdown (0.9.0): messages arrive as plain text, so a lead brief showed raw **…**, `…` and "- " list marks on one
  // line. lancer-shell.js sets `html` (AgentDesk's escaping md() renderer) and the bubble uses it when present.
  ['(0,J.jsx)("div",{className:"tx",children:A.nativeBody??A.text})',
    'A.html&&!A.nativeBody?(0,J.jsx)("div",{className:"tx tx-md",dangerouslySetInnerHTML:{__html:A.html}}):(0,J.jsx)("div",{className:"tx",children:A.nativeBody??A.text})'],
  // Scroll (0.9.4): the slot div can be recreated while the app's own node (群聊详情 panel, conversation) stays the same,
  // and moving a node to a new parent resets every scroll position inside it, so 群聊详情 jumped back to the top about
  // once a second (screenshot 21.51.18). Keep the scroll positions across the move.
  ['A.parentElement!==t.current&&t.current.appendChild(A)',
    'A.parentElement!==t.current&&(()=>{let k=[A,...A.querySelectorAll(".panel-body,[data-agentdesk-scroll],.flow-viewport,.process-tree-viewport,.tl,.timeline,pre")].filter(x=>x.scrollTop||x.scrollLeft).map(x=>[x,x.scrollTop,x.scrollLeft]);t.current.appendChild(A);for(let[x,y,z]of k)x.scrollTop=y,x.scrollLeft=z})()'],
  // Company marks (0.9.6): the member tag in the conversation list and the thread title get the AI company's logo in
  // front of them, outside the coloured tag so an orange mark never sits on the orange lead tag.
  ['o?(0,J.jsx)("span",{className:"lt",style:{background:s.color},children:s.name}):null',
    'o?(0,J.jsxs)("span",{className:"lt-wrap",children:[s.logo?(0,J.jsx)("img",{className:"lt-logo",src:s.logo,alt:"",draggable:!1}):null,(0,J.jsx)("span",{className:"lt",style:{background:s.color},children:s.name})]}):null'],
  ['(0,_A.jsx)("span",{className:"tg",style:{background:h?.color},children:l.assistants?h?.parentLaneId?"分支":"会话":h?.name})',
    '!l.assistants&&h?.logo?(0,_A.jsx)("img",{className:"lt-logo tg-logo",src:h.logo,alt:"",draggable:!1}):null,(0,_A.jsx)("span",{className:"tg",style:{background:h?.color},children:l.assistants?h?.parentLaneId?"分支":"会话":h?.name})'],
];

export function patchBundle(file) {
  let text = readFileSync(file, "utf8");
  for (const [from, to] of PATCHES) {
    if (text.includes(to)) continue;
    const count = text.split(from).length - 1;
    if (count !== 1) throw new Error(`process.js: expected one match for ${from.slice(0, 60)}, found ${count}`);
    text = text.replace(from, to);
  }
  writeFileSync(file, text);
}

if (import.meta.url === `file://${process.argv[1]}`) patchBundle(new URL("./process.js", import.meta.url).pathname);
