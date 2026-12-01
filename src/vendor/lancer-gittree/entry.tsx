// AgentDesk's wrapper around Lancer's GitTree (process-tree.tsx and friends, unchanged apart from the Chinese
// strings applied at build time by build.mjs). It is NOT upstream code: upstream mounts the tree inside its React
// app with its own state store; here a plain DOM page mounts it with window.LancerGitTree.render(element, props).
//
// props: { data, focus, selected, onSelectEvent(id|null), onSelectLane(id|null), title, subtitle }
//   data      a ProcessFixture (lanes, actors, icons, events) in Lancer's live layout (one row per event)
//   focus     lane id shown in full while the others dim, or null for all lanes
//   selected  event id that stays highlighted
import { useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ProcessDataContext } from "LANCER/process-glyph";
import { ProcessLaneHeads, ProcessLegend, ProcessTree } from "LANCER/process-tree";
import type { ProcessFixture, ProcessSurfaceActions, ProcessViewState } from "LANCER/process-types";
import "LANCER/gittree.css";

interface Props {
  readonly data: ProcessFixture;
  readonly focus?: string | null;
  readonly selected?: string | null;
  readonly title?: string;
  readonly subtitle?: string;
  readonly onSelectEvent?: (id: string | null) => void;
  readonly onSelectLane?: (id: string | null) => void;
}

function View({ data, focus = null, selected = null, title, subtitle, onSelectEvent, onSelectLane }: Props) {
  const [hovered, setHovered] = useState<string | null>(null);
  const state: ProcessViewState = {
    time: data.events.length + 1,
    lane: focus ?? "all",
    focus,
    highlighted: selected,
    hovered,
    open: new Set(),
  };
  const actions: ProcessSurfaceActions = {
    onSelectLane: (id) => onSelectLane?.(id === focus || id === "all" ? null : id),
    onSelectEvent: (id, hover) => {
      if (hover) { setHovered(id || null); return; }
      onSelectEvent?.(id || null);
    },
    onToggle: (id) => onSelectEvent?.(id || null),
    onSelectSession: (id) => onSelectLane?.(id || null),
  };
  const single = data.lanes.length === 1;
  return (
    <ProcessDataContext value={data}>
      <section className="lancer-gittree" aria-label="泳道">
        {title ? (
          <div className="lancer-tree-toolbar">
            <div className="lancer-tree-title">
              <h2>{title}</h2>
              {subtitle ? <p>{subtitle}</p> : null}
            </div>
            {focus ? (
              <button type="button" onClick={() => onSelectLane?.(null)}>全部泳道</button>
            ) : null}
          </div>
        ) : null}
        {data.events.length === 0 ? <p className="lancer-tree-empty">还没有事件。</p> : null}
        <div className="process-tree-scroll">
          <div className="process-tree-columns" style={{ minWidth: Math.max(260, data.lanes.length * 140) }}>
            {!single && data.lanes.length > 0 ? <ProcessLaneHeads state={state} actions={actions} /> : null}
            <ProcessTree state={state} actions={actions} overview={false} />
          </div>
        </div>
        <ProcessLegend />
      </section>
    </ProcessDataContext>
  );
}

const roots = new WeakMap<Element, Root>();
declare global {
  interface Window { LancerGitTree: { render(element: Element, props: Props): void; unmount(element: Element): void } }
}
window.LancerGitTree = {
  render(element, props) {
    let root = roots.get(element);
    if (!root) { root = createRoot(element); roots.set(element, root); }
    root.render(<View {...props} />);
  },
  unmount(element) {
    roots.get(element)?.unmount();
    roots.delete(element);
  },
};
