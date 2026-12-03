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
  // Member reel (0.10.0): the chips in the title bar called onSelectModel, which nothing provides, so a click did
  // nothing. A click now opens that member's line (← / → are handled in lancer-shell.js).
  ['onClick:()=>e.onSelectModel?.(c)',
    'onClick:()=>{let L=o.lanes.find(x=>x.relay?.includes(c)||x.id===c);e.onSelectModel?e.onSelectModel(c):L&&e.onSelectLane(L.id)}'],
  // Reel speed (0.10.0): the chips eased 8.5 % of the way per frame (about a second to settle); 25 % settles in ~0.3 s.
  ['s.current+=(a-s.current)*.085', 's.current+=(a-s.current)*.25'],
  // The chip lit up followed the last actor *inside* the chosen line (a lead handover in Codex's line lit 组长), so
  // ← / → stepped from the wrong chip and kept choosing the same line. With one line chosen, its member is lit.
  ['function zH({state:A,actions:e,headerActions:t,modelReel:n}){let o=_e(),r=sw(o,A),',
    'function zH({state:A,actions:e,headerActions:t,modelReel:n}){let o=_e(),r=(A.lane!=="all"&&o.lanes.find(x=>x.id===A.lane)?.relay?.[0])||sw(o,A),'],
  // Legend (0.10.0): AgentDesk never emits 跨线引用 (xref) nodes; it was legend-only.
  // (A removal leaves a marker: the replacement must not already occur in the bundle, or patchBundle sees it as done.)
  ['["wait",j("lancer.trajectory.wait")],["xref",j("lancer.trajectory.xref")],', '["wait",j("lancer.trajectory.wait")],/*agentdesk:no-xref*/'],
  // 任务完成 (0.10.0): the lead's passing acceptance — the task is done — gets its own mark, a gold disc with a white
  // star, so the end of a task stands out from the many 审查通过 shields (lanes.js gives it kind "done").
  ['case"review":return(0,yA.jsx)("span",{className:"gs",',
    'case"done":return(0,yA.jsx)("span",{className:"gs gs-done",children:(0,yA.jsxs)("svg",{viewBox:"0 0 14 14",children:[(0,yA.jsx)("circle",{cx:"7",cy:"7",r:"6.5",fill:"#E8A317"}),(0,yA.jsx)("path",{d:"M7.00 3.00 L8.12 5.76 L11.09 5.97 L8.81 7.89 L9.53 10.78 L7.00 9.20 L4.47 10.78 L5.19 7.89 L2.91 5.97 L5.88 5.76 Z",fill:"#fff"})]})});case"review":return(0,yA.jsx)("span",{className:"gs",'],
  ['review:"审查通过",rework:"要求返工",', 'review:"审查通过",rework:"要求返工",done:"任务完成",'],
  ['["rework","要求返工"],', '["rework","要求返工"],["done","任务完成"],'],
  // 模型切换 (0.10.0): on the graph the node shows the AI that took over (switchTo from lanes.js); the legend has no
  // member and fell back to Grok's avatar, reading as 「Grok」, so it gets a neutral ⇄.
  ['case"switch":return(0,yA.jsx)("span",{className:"gw",children:(0,yA.jsx)(nn,{actor:A.actor})})',
    'case"switch":return A.actor?(0,yA.jsx)("span",{className:"gw",children:(0,yA.jsx)(nn,{actor:A.switchTo??A.actor})}):(0,yA.jsx)("span",{className:"gw gw-swap",children:(0,yA.jsx)("svg",{viewBox:"0 0 14 14",width:"14",height:"14",children:(0,yA.jsx)("path",{d:"M2.5 5 H11 M8.5 2.5 L11 5 L8.5 7.5 M11.5 9 H3 M5.5 6.5 L3 9 L5.5 11.5",fill:"none",stroke:"var(--lc, currentColor)",strokeWidth:"1.5",strokeLinecap:"round",strokeLinejoin:"round"})})})'],
  // The legend draws every glyph as if Grok made it (actor:"grok"); 模型切换 shows a member, so it gets none there.
  ['(Pa,{event:{kind:e==="test-fail"?"test":e,actor:"grok",', '(Pa,{event:{kind:e==="test-fail"?"test":e,actor:e==="switch"?"":"grok",'],
  // 进行中 (0.10.x): the tree drew a running member's node like any finished one (screenshot 2026-12-03 08.19.04);
  // only the conversation head knew it was running. The node gets data-running, which group.css rings with a spin.
  ['"data-tree-anchor":w.id,"data-delivery-state"', '"data-running":w.running&&!w.fail?"true":void 0,"data-tree-anchor":w.id,"data-delivery-state"'],
  // 未开始 (0.10.x): a member's rail ran down to its queued steps as if they were done, and they looked like any
  // other node (screenshot 2026-12-03 08.37.08). The rail stops at the last started node; queued nodes (pending,
  // set by lancer-shell.js, which also gives them no reference line) get data-pending, faded in group.css.
  ['let G=Math.min(A.time,v.at(-1).time)', 'let G=Math.min(A.time,(v.filter(x=>!x.pending).at(-1)??b).time)'],
  ['"data-unverified":w.unverified||void 0,title:w.artifacts', '"data-unverified":w.unverified||void 0,"data-pending":w.pending?"true":void 0,title:w.artifacts'],
  // 未开始 in the conversation (2026-12-03 09.08.13): a queued step's row looked finished and a queued acceptance read
  // 「审查通过」(its kind's name). It reads 「未开始 · …」 with 「排队中」, the hollow pending glyph, and data-pending (group.css).
  ['"data-running":!!(e.running&&!e.fail&&e.kind!=="error"),"data-ev":e.id,', '"data-running":!!(e.running&&!e.fail&&e.kind!=="error"),"data-pending":e.pending?"true":void 0,"data-ev":e.id,'],
  ['children:a?(0,J.jsx)(Pa,{event:e,confirmed:t.time>=e.time+(e.waitDuration??0)}):(0,J.jsx)("span",{className:"gg pending-glyph"})', 'children:a&&!e.pending?(0,J.jsx)(Pa,{event:e,confirmed:t.time>=e.time+(e.waitDuration??0)}):(0,J.jsx)("span",{className:"gg pending-glyph"})'],
  ['className:"ti process-stage__title",children:a?B:', 'className:"ti process-stage__title",children:e.pending?`未开始 · ${e.label}`:a?B:'],
  ['(0,J.jsx)("span",{className:"mt",children:a?e.artifactPath', '(0,J.jsx)("span",{className:"mt",children:e.pending?"排队中":a?e.artifactPath'],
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
