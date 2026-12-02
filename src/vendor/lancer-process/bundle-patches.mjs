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
  // Scroll (0.9.7): the slot div is recreated about once a second; the old slot leaves the page first, so the panel is
  // briefly detached (a detached element reads scrollTop 0) and then moved into the new slot, which resets its scroll:
  // 群聊详情 jumped back to the top (screenshot 21.51.18; the 0.9.5 fix read the positions too late). lancer-shell.js
  // records every scroll as it happens (window.AgentDeskScrolled); after the move the recorded positions come back.
  ['A.parentElement!==t.current&&t.current.appendChild(A)',
    'A.parentElement!==t.current&&(t.current.appendChild(A),window.AgentDeskScrolled?.forEach((p,x)=>{A.contains(x)&&(x.scrollTop=p[0],x.scrollLeft=p[1])}))'],
  // Company marks (0.9.6): the member tag in the conversation list and the thread title get the AI company's logo in
  // front of them, outside the coloured tag so an orange mark never sits on the orange lead tag.
  ['o?(0,J.jsx)("span",{className:"lt",style:{background:s.color},children:s.name}):null',
    'o?(0,J.jsxs)("span",{className:"lt-wrap",children:[s.logo?(0,J.jsx)("img",{className:"lt-logo",src:s.logo,alt:"",draggable:!1}):null,(0,J.jsx)("span",{className:"lt",style:{background:s.color},children:s.name})]}):null'],
  ['(0,_A.jsx)("span",{className:"tg",style:{background:h?.color},children:l.assistants?h?.parentLaneId?"分支":"会话":h?.name})',
    '!l.assistants&&h?.logo?(0,_A.jsx)("img",{className:"lt-logo tg-logo",src:h.logo,alt:"",draggable:!1}):null,(0,_A.jsx)("span",{className:"tg",style:{background:h?.color},children:l.assistants?h?.parentLaneId?"分支":"会话":h?.name})'],
  // 全部会话 (0.9.9): the interleaved view listed only rows tied to events, so nothing the person typed showed there.
  // Their messages from every line join in at their time.
  ['.flatMap(o=>A.messages[o.lane]?.find(r=>r.eventId===o.id)??[]);',
    '.flatMap(o=>A.messages[o.lane]?.find(r=>r.eventId===o.id)??[]).concat(Object.values(A.messages).flat().filter(r=>r.kind==="user"&&r.time<=e.time)).sort((o,r)=>o.time-r.time);'],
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
