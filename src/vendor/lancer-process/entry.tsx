// AgentDesk's wrapper around Lancer's process surface (the "多任务线 · 会话过程" interface of Lancer up to
// commit 0ccc458, 2026-11-17). Not upstream code. Upstream drives the surface from its own app state; here a plain
// DOM page calls window.LancerProcess.render(element, props) whenever its data changes.
//
// props:
//   data        a ProcessFixture (lanes, sidebar, events, messages, actors, icons) built by src/lancer-shell.js
//   lane        the task line shown in the conversation ("all" interleaves every line)
//   time        the clock the tree is drawn at (events with time <= it are shown)
//   composer    an HTMLElement (AgentDesk's own composer) placed where Lancer's composer goes
//   conversation an HTMLElement placed instead of Lancer's conversation (single chats: the terminal)
//   headerActions an HTMLElement for the title bar's right side
//   sidebar     an HTMLElement placed instead of Lancer's sidebar (AgentDesk's two-level project menu)
//   toolPanel   an HTMLElement for the right column beside the conversation (AgentDesk's task detail panel)
//   on*         onSelectSession(id), onSelectLane(id), onSelectEvent(id), onToggle(id, open), onLaunch(), onNewThread(zone)
// New events (and an event whose state changes) fly to their node as in upstream's live sessions: the events present
// at the first render, and whenever sessionKey changes, are the baseline and do not fly.
// UI state that belongs to the surface (which rows are open, the highlighted and hovered node, lane focus) stays
// here, so a data refresh does not close what the person opened.
import { useLayoutEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LancerProcessSurface } from "OLD/features/conversation/lancer-process/process-surface";
import type { ProcessFixture, ProcessSurfaceActions, ProcessViewState } from "OLD/features/conversation/lancer-process/process-types";
import { setLocale } from "OLDCONTRACTS/i18n";
import { MODEL_BRAND_MARKS } from "OLD/ui/model-brand-marks";
import { PROCESS_LANE_COLORS } from "OLD/features/conversation/lancer-process/process-palette";
import { useLiveEmissions } from "OLD/features/conversation/lancer-process/live-emissions";
import "OLD/styles.css";

setLocale("zh-CN");
document.documentElement.lang = "zh-CN";

interface Props {
  readonly data: ProcessFixture;
  readonly lane: string;
  readonly time: number;
  readonly sessionKey?: string;
  readonly composer?: HTMLElement | null;
  readonly conversation?: HTMLElement | null;
  readonly headerActions?: HTMLElement | null;
  readonly sidebar?: HTMLElement | null;
  readonly toolPanel?: HTMLElement | null;
  readonly onSelectSession?: (id: string) => void;
  readonly onSelectLane?: (id: string) => void;
  readonly onSelectEvent?: (id: string) => void;
  readonly onToggle?: (id: string, open: boolean) => void;
  readonly onLaunch?: () => void;
  readonly onNewThread?: (zone?: string) => void;
}

// Puts an existing DOM node (owned by AgentDesk) inside the React tree without React touching its children.
function Slot({ node, className }: { readonly node?: HTMLElement | null; readonly className?: string }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!node || !host.current) return;
    // Lancer's stylesheet is scoped to its surface minus anything marked here (build.mjs), so AgentDesk's own elements
    // keep AgentDesk's styles inside the surface.
    node.setAttribute("data-agentdesk-owned", "");
    if (node.parentElement !== host.current) host.current.appendChild(node);
  }, [node]);
  return <div ref={host} className={className} />;
}

function View(props: Props) {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [focus, setFocus] = useState("");
  const sessionKey = props.sessionKey ?? "agentdesk";
  const emission = useLiveEmissions(props.data.events, sessionKey);
  const state: ProcessViewState = {
    time: props.time,
    lane: props.lane,
    focus: focus || (props.lane === "all" ? "" : props.lane),
    highlighted,
    hovered,
    open,
    traceSelection: Boolean(highlighted),
    flightTimes: emission.times,
    ...(emission.sampledAt !== undefined ? { flightSampledAt: emission.sampledAt } : {}),
    ...(emission.seeds ? { flightSeeds: emission.seeds } : {}),
  };
  const actions: ProcessSurfaceActions = {
    onToggle: (id) => {
      const opening = !open.has(id);
      setOpen((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
      props.onToggle?.(id, opening);
    },
    onSelectLane: (lane) => { setFocus(lane === "all" ? "" : lane); props.onSelectLane?.(lane); },
    onSelectEvent: (id, hover) => {
      if (hover) { setHovered(id || null); return; }
      // Clicking the highlighted node again clears its guide line; any other node moves it there and brings its
      // conversation row into view (after AgentDesk has switched the conversation to that node's task line).
      const next = id && id !== highlighted ? id : null;
      setHighlighted(next);
      if (!next) return;
      setOpen((current) => new Set([...current, next]));
      props.onToggle?.(next, true);
      props.onSelectEvent?.(next);
      let tries = 0;
      const reveal = () => {
        const row = document.querySelector(`.process-conversation-surface [data-scroll-target="${CSS.escape(next)}"]`);
        if (row) row.scrollIntoView({ block: "center", behavior: "smooth" });
        else if ((tries += 1) < 20) requestAnimationFrame(reveal);
      };
      requestAnimationFrame(reveal);
    },
    onSelectSession: (id) => props.onSelectSession?.(id),
    onLaunch: () => props.onLaunch?.(),
    onNewThread: (zone) => props.onNewThread?.(zone),
  };
  return (
    <LancerProcessSurface
      data={props.data}
      state={state}
      actions={actions}
      sessionKey={sessionKey}
      emissions
      composer={props.composer ? <Slot node={props.composer} className="agentdesk-composer-slot" /> : undefined}
      conversation={props.conversation ? <Slot node={props.conversation} className="agentdesk-conversation-slot" /> : undefined}
      headerActions={props.headerActions ? <Slot node={props.headerActions} className="agentdesk-header-slot" /> : undefined}
      sidebar={props.sidebar ? <Slot node={props.sidebar} className="side agentdesk-sidebar-slot" /> : undefined}
      toolPanel={props.toolPanel ? <Slot node={props.toolPanel} className="agentdesk-tool-slot" /> : undefined}
    />
  );
}

const roots = new WeakMap<Element, Root>();
declare global {
  interface Window { LancerProcess: { render(element: Element, props: Props): void; unmount(element: Element): void; icons: typeof MODEL_BRAND_MARKS; laneColors: readonly string[] } }
}
window.LancerProcess = {
  // Lobe Icons brand marks (MIT) and the lane palette, for the data AgentDesk builds.
  icons: MODEL_BRAND_MARKS,
  laneColors: PROCESS_LANE_COLORS,
  render(element, props) {
    let root = roots.get(element);
    if (!root) { root = createRoot(element); roots.set(element, root); }
    root.render(<View {...props} />);
  },
  unmount(element) { roots.get(element)?.unmount(); roots.delete(element); },
};
