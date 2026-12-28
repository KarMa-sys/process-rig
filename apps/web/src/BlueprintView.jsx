import React, { useId, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowRight, ChevronRight, CircleStop, Clock3, Code2, Diamond, FileCode2, FolderTree, ListTree,
  Focus, GitBranch, Minus, Play, Plus, Workflow,
} from "lucide-react";
import "./blueprint.css";

const liveStates = { queued: "Queued", running: "Running", waiting: "Awaiting review", "needs-input": "Needs input", "hook-wait": "Waiting for hook" };
const markerNames = {
  start: "Start",
  end: "End",
  stage: "Worker stage",
  gate: "Human approval",
  scope: "Nested scope",
};

function routes(to) {
  return Array.isArray(to) ? to : typeof to === "string" ? [{ stage: to }] : [];
}

function stageKey(id) {
  return JSON.stringify([id]);
}

function buildGraph(blueprint, scope, workers, threads) {
  const byId = new Map(blueprint.stages.map(stage => [stage.id, stage]));
  const scopes = new Map(blueprint.stages.map(stage => [stage.id, []]));
  const crew = new Map(workers.map(worker => [worker.id, worker]));
  const running = threads.filter(thread => thread.blueprintId === blueprint.id && Object.hasOwn(liveStates, thread.status));
  const nodes = [{ key: "start", type: "start", title: "Start", threads: [] }];
  const edges = [];
  const parent = scope?.id ?? null;
  const stages = blueprint.stages.filter(stage => (stage.parentId ?? null) === parent);
  const parallel = scope?.parallel === true;
  const rejectionRoutes = [];

  for (const thread of running) {
    let stage = byId.get(thread.stageId);
    while (stage?.parentId != null) {
      scopes.get(stage.parentId)?.push(thread);
      stage = byId.get(stage.parentId);
    }
  }

  function addEdge(from, to, when, dependency = false) {
    edges.push({ from, to, when, dependency, id: edges.length });
  }

  function toStage(from, choices, skipped = []) {
    for (const choice of routes(choices)) {
      const destination = choice.stage === "end" ? "end" : stageKey(choice.stage);
      const conditions = [...skipped, choice.when].filter(Boolean);
      addEdge(from, destination, conditions.join(" · "));
    }
  }

  if (parallel) {
    const hasDependents = new Set(stages.flatMap(stage => stage.needs ?? []));
    for (const stage of stages) {
      const key = stageKey(stage.id);
      const needs = stage.needs ?? [];
      if (!needs.length) addEdge("start", key);
      for (const dependency of needs) addEdge(stageKey(dependency), key, undefined, true);
      if (!hasDependents.has(stage.id)) addEdge(key, "end");
    }
  } else {
    toStage("start", scope?.start ?? blueprint.start);
  }

  for (const stage of stages) {
    const key = stageKey(stage.id);
    const current = running.filter(thread => thread.stageId === stage.id);
    const worker = crew.get(stage.worker);
    const isScope = stage.kind === "scope";
    const gates = (stage.gates || []).map(gate => ({
      key: JSON.stringify([stage.id, gate.id]), type: "gate",
      title: gate.when ? "Conditional approval" : "Approval required",
      subtitle: "Human review", stage, gate,
      threads: current.filter(thread => thread.status === "waiting" && thread.gate?.id === gate.id),
    }));

    nodes.push({
      key, type: isScope ? "scope" : "stage", title: stage.name, stage, worker,
      subtitle: isScope ? [stage.parallel ? "Parallel scope" : "Nested scope", worker?.name || stage.worker].filter(Boolean).join(" · ") : worker?.name || stage.worker,
      threads: [
        ...current.filter(thread => thread.status !== "waiting" || !gates.some(gate => gate.threads.includes(thread))),
        ...(isScope ? scopes.get(stage.id) : []),
      ],
    }, ...gates);

    if (parallel) continue;
    for (const gate of gates) {
      rejectionRoutes.push({ gate, stage });
    }
    for (const [index, prior] of [key, ...gates.map(gate => gate.key)].entries()) {
      const skipped = [];
      for (const node of gates.slice(index)) {
        const conditions = [...skipped, node.gate.when].filter(Boolean);
        addEdge(prior, node.key, conditions.join(" · "));
        if (!node.gate.when) break;
        skipped.push(`Skip approval when this condition is false: ${node.gate.when}`);
      }
      if (skipped.length === gates.length - index) toStage(prior, stage.to, skipped);
    }
  }

  for (const { gate, stage } of rejectionRoutes) {
    if (stage.rejectTo) toStage(gate.key, stage.rejectTo, ["Changes requested"]);
    else if (!blueprint.specDriven && Array.isArray(stage.to)) toStage(gate.key, stage.to, ["Rejected"]);
    else addEdge(gate.key, "rejected", "Rejected");
  }
  if (edges.some(edge => edge.to === "rejected")) {
    nodes.push({ key: "rejected", type: "end", title: "Run rejected", threads: [] });
  }
  nodes.push({ key: "end", type: "end", title: parallel ? "Join" : "End", threads: [] });
  const keys = new Set(nodes.map(node => node.key));
  const activeScope = scopes.get(scope?.id) ?? [];
  const liveCount = scope ? activeScope.length + running.filter(thread => thread.stageId === scope.id).length : running.length;
  return { nodes, edges: edges.filter(edge => keys.has(edge.from) && keys.has(edge.to)), liveCount, parallel };
}

function arrangeGraph(graph, vertical) {
  const outgoing = new Map(graph.nodes.map(node => [node.key, []]));
  for (const edge of graph.edges) outgoing.get(edge.from).push(edge);

  const order = [];
  const visiting = new Set();
  const visited = new Set();
  function visit(key) {
    if (visited.has(key)) return;
    visiting.add(key);
    visited.add(key);
    for (const edge of outgoing.get(key)) {
      if (visiting.has(edge.to)) edge.loopback = true;
      else visit(edge.to);
    }
    visiting.delete(key);
    order.push(key);
  }
  for (const node of graph.nodes) visit(node.key);

  // Removing only DFS back edges keeps every non-loop path pointing forward.
  const ranks = new Map(graph.nodes.map(node => [node.key, 0]));
  for (const key of order.reverse()) {
    for (const edge of outgoing.get(key)) {
      if (!edge.loopback) ranks.set(edge.to, Math.max(ranks.get(edge.to), ranks.get(key) + 1));
    }
  }
  const layerCount = Math.max(...ranks.values()) + 1;
  const layers = Array.from({ length: layerCount }, () => []);
  for (const node of graph.nodes) layers[ranks.get(node.key)].push(node);

  const bypassLanes = graph.edges.filter(edge => !edge.loopback && ranks.get(edge.to) > ranks.get(edge.from) + 1).length;
  const loopCount = graph.edges.filter(edge => edge.loopback).length;
  const before = 30 + Math.min(bypassLanes, 6) * 12;
  const after = 30 + Math.min(loopCount, 6) * 12;
  const points = new Map();
  const crossGap = 34;
  const axisGap = vertical ? 58 : 50;
  const sizes = layers.map(layer => layer.map(node => {
    const pin = node.type === "start" || node.type === "end";
    const width = node.nested ? node.nested.layout.width + 20 : pin ? 44 : vertical ? 216 : 196;
    const height = node.nested ? node.nested.layout.height + 64 : pin ? 44 : vertical ? 96 : 132;
    return { node, width, height, along: vertical ? height : width, across: vertical ? width : height };
  }));
  const crossSize = layer => layer.reduce((sum, point) => sum + point.across, 0) + (layer.length - 1) * crossGap;
  const widest = Math.max(...sizes.map(crossSize));
  const secondarySize = before + widest + after;
  let primarySize = 28;

  for (const [rank, layer] of sizes.entries()) {
    const depth = Math.max(...layer.map(point => point.along));
    let cross = before + (widest - crossSize(layer)) / 2;
    for (const { node, along, across, width, height } of layer) {
      points.set(node.key, { primary: primarySize + depth / 2, secondary: cross + across / 2, width, height, rank });
      cross += across + crossGap;
    }
    primarySize += depth + axisGap;
  }
  primarySize += 28 - axisGap;
  return {
    points, secondarySize, loopCount,
    width: vertical ? secondarySize : primarySize,
    height: vertical ? primarySize : secondarySize,
  };
}

function edgePath(edge, layout, vertical, laneIndex) {
  const source = layout.points.get(edge.from);
  const target = layout.points.get(edge.to);
  const primaryHalf = point => (vertical ? point.height : point.width) / 2;
  const p1 = source.primary + primaryHalf(source);
  const p2 = target.primary - primaryHalf(target);
  const s1 = source.secondary;
  const s2 = target.secondary;
  const point = (p, s) => vertical ? `${s},${p}` : `${p},${s}`;
  const start = `M ${point(p1, s1)}`;
  if (edge.loopback || target.rank - source.rank > 1) {
    const gutter = 20 + Math.min(laneIndex, 5) * 12;
    const lane = edge.loopback ? layout.secondarySize - gutter : gutter;
    const curve = edge.loopback ? 9 : 21;
    return `${start} C ${point(p1 + 20, s1)} ${point(p1 + 20, lane)} ${point(p1 + curve, lane)} L ${point(p2 - curve, lane)} C ${point(p2 - 20, lane)} ${point(p2 - 20, s2)} ${point(p2, s2)}`;
  }
  const middle = (p1 + p2) / 2;
  return `${start} C ${point(middle, s1)} ${point(middle, s2)} ${point(p2, s2)}`;
}

function Connections({ graph, layout, vertical, selected, markerId }) {
  let loopLane = 0;
  let bypassLane = 0;
  return <svg className="bp-connections" viewBox={`0 0 ${layout.width} ${layout.height}`} aria-hidden="true">
    <defs>
      <marker id={markerId} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
        <path d="M 0 0 L 7 4 L 0 8" fill="none" stroke="context-stroke" strokeWidth="1.35"/>
      </marker>
    </defs>
    {graph.edges.map(edge => {
      const active = edge.from === selected || edge.to === selected;
      const bypass = layout.points.get(edge.to).rank - layout.points.get(edge.from).rank > 1;
      const lane = edge.loopback ? loopLane++ : bypass ? bypassLane++ : 0;
      return <path
        key={edge.id}
        className={`bp-connection${active ? " bp-connection-active" : ""}${edge.when ? " bp-connection-conditional" : ""}${edge.loopback ? " bp-connection-loopback" : ""}${edge.dependency ? " bp-connection-dependency" : ""}`}
        d={edgePath(edge, layout, vertical, lane)}
        markerEnd={`url(#${markerId})`}
      ><title>{edge.when || (edge.loopback ? "Return transition" : edge.dependency ? "Branch dependency" : "Transition")}</title></path>;
    })}
  </svg>;
}

const nodeIcons = { start: Play, stage: FileCode2, scope: FolderTree, gate: Diamond, end: CircleStop };
const statusPriority = ["needs-input", "waiting", "hook-wait", "running", "queued"];
const threadHref = thread => "#/threads/" + encodeURIComponent(thread.id);

const TIER_RANK = { standard: 1, "enterprise-protected": 2, "local-only": 3 };
function effectiveNodeTier(stage, worker) {
  const s = stage?.securityTier;
  const w = worker?.securityTier;
  if (s && w) return (TIER_RANK[s] || 0) >= (TIER_RANK[w] || 0) ? s : w;
  return s || w || "standard";
}

function modelLabel(worker) {
  if (worker?.modelError) return "Policy / model error";
  if (worker?.provider && worker?.model && worker.model !== "auto") return `${worker.provider} · ${worker.model}`;
  if (worker?.provider) return worker.provider;
  if (worker?.model && worker.model !== "auto") return worker.model;
  return "Auto model";
}

function SecurityBadge({ tier, error }) {
  const label = error ? "blocked" : tier || "standard";
  const cls = error ? "bp-tier-error" : `bp-tier-${label}`;
  return <span className={`bp-tier-badge ${cls}`} title={`Security tier: ${label}`}>{label}</span>;
}

function AgentCatalog({ workers }) {
  return <div className="bp-catalog" role="region" aria-label="Agent and function catalog">
    <table>
      <thead>
        <tr>
          <th>Worker</th>
          <th>Role</th>
          <th>Provider</th>
          <th>Model</th>
          <th>Security tier</th>
          <th>Skills</th>
          <th>Tools / MCPs</th>
        </tr>
      </thead>
      <tbody>
        {workers.map(worker => {
          const mcpNames = Object.entries(worker.mcpServers || {}).map(([id, names]) =>
            Array.isArray(names) ? `${id}(${names.length})` : id
          );
          const tools = [...(worker.tools || []), ...mcpNames];
          const skills = (worker.skills || []).map(skill => skill.name || skill.path || skill);
          return <tr key={worker.id}>
            <td><strong>{worker.name || worker.id}</strong><small className="bp-cat-id">{worker.id}</small></td>
            <td>{worker.role || "custom"}</td>
            <td>{worker.provider || "—"}</td>
            <td className="bp-cat-mono">{worker.modelError ? <span className="bp-cat-err">{worker.modelError}</span> : (worker.model || "auto")}</td>
            <td><SecurityBadge tier={worker.securityTier || "standard"} error={Boolean(worker.modelError)}/></td>
            <td>{skills.length ? skills.join(", ") : "—"}</td>
            <td>{tools.length ? tools.join(", ") : "—"}</td>
          </tr>;
        })}
      </tbody>
    </table>
  </div>;
}

function BlueprintNode({ node, selected, onSelect, position, children }) {
  const Icon = nodeIcons[node.type];
  const state = statusPriority.find(status => node.threads.some(thread => thread.status === status));
  const [thread] = node.threads;
  const showMeta = node.type === "stage" || node.type === "scope";
  const tier = showMeta ? effectiveNodeTier(node.stage, node.worker) : null;
  const routing = showMeta ? modelLabel(node.worker) : null;

  return <div className={`bp-node-wrap bp-node-wrap-${node.type}`} style={position}>
    <button
      type="button"
      className={`bp-node bp-${node.type}`}
      aria-pressed={selected}
      title={showMeta ? `${node.title} · ${routing} · ${tier}` : node.title}
      onClick={onSelect}
    >
      <span className="bp-node-icon"><Icon size={17} aria-hidden="true"/></span>
      <span className="bp-node-text">
        {node.subtitle && <small>{node.subtitle}</small>}
        <strong>{node.title}</strong>
        {showMeta && <span className="bp-node-meta">
          <span className="bp-model-chip" title={routing}>{routing}</span>
          <SecurityBadge tier={tier} error={Boolean(node.worker?.modelError)}/>
        </span>}
      </span>
    </button>
    {children}
    {node.threads.length === 1 && <a
      className={`bp-live-badge bp-status-${state}`}
      href={threadHref(thread)}
      title={`${liveStates[state]} · ${thread.title}`}
      aria-label={`Open thread: ${thread.title}`}
    ><span aria-hidden="true"/><strong>{thread.title}</strong></a>}
    {node.threads.length > 1 && (
      <span className={`bp-live-badge bp-status-${state}`} title={liveStates[state]}>
        <span aria-hidden="true"/>{node.threads.length} threads
      </span>
    )}
    {!node.threads.length && !["start", "end"].includes(node.type) &&
      <span className="bp-idle-count">0 active</span>}
  </div>;
}

function makeBoard(blueprint, scope, workers, threads, vertical, expanded) {
  const graph = buildGraph(blueprint, scope, workers, threads);
  if (expanded) {
    for (const node of graph.nodes) {
      if (node.type === "scope") node.nested = makeBoard(blueprint, node.stage, workers, threads, true, true);
    }
  }
  return { graph, layout: arrangeGraph(graph, vertical), id: scope?.id ?? null, vertical };
}

function Board({ board, active, onSelect }) {
  const markerId = useId();
  const { graph, layout, vertical } = board;
  return <>
    <Connections graph={graph} layout={layout} vertical={vertical} selected={active?.board === board ? active.key : null} markerId={markerId}/>
    {graph.nodes.map(node => {
      const { primary, secondary, width, height } = layout.points.get(node.key);
      const left = (vertical ? secondary : primary) - width / 2;
      const top = (vertical ? primary : secondary) - height / 2;
      return <BlueprintNode key={node.key} node={node} selected={active?.board === board && node.key === active.key}
        onSelect={() => onSelect(board.id, node.key)} position={{ left, top, width, height }}>
        {node.nested && <div className="bp-nested" style={{ width: node.nested.layout.width, height: node.nested.layout.height }}>
          <Board board={node.nested} active={active} onSelect={onSelect}/>
        </div>}
      </BlueprintNode>;
    })}
  </>;
}

function findBoard(board, id) {
  if (board.id === id) return board;
  for (const node of board.graph.nodes) {
    const nested = node.nested && findBoard(node.nested, id);
    if (nested) return nested;
  }
}

function Fact({ label, children }) {
  if (!children) return null;
  return <div className="bp-fact"><dt>{label}</dt><dd>{children}</dd></div>;
}

function Inspector({ id, node, transitions, dependencies, parallel, editable, onNext, onScope }) {
  const Icon = nodeIcons[node.type];
  const stage = node.stage;
  const gate = node.gate;
  const isTerminal = node.type === "start" || node.type === "end";

  return <section className="bp-inspector" aria-labelledby={id}>
    <div className="bp-inspector-header">
      <span className={`bp-node-icon bp-inspector-icon bp-${node.type}`}><Icon size={20} aria-hidden="true"/></span>
      <div><small>{node.type === "scope" && node.stage.parallel ? "Parallel scope" : markerNames[node.type]}</small><h3 id={id}>{node.title}</h3></div>
    </div>
    <dl>
      {(node.type === "stage" || node.type === "scope") && <>
        <Fact label="Worker">{node.worker?.name || stage.worker}</Fact>
        <Fact label="Role">{node.worker?.role}</Fact>
        {editable && <Fact label="Definition"><a className="bp-next" href={"#/factory?" + new URLSearchParams({ view: "source", stage: stage.id })}>Edit stage <ChevronRight size={14}/></a></Fact>}
        <Fact label="Provider">{node.worker?.providerLabel ? `${node.worker.providerLabel} (${node.worker.provider})` : node.worker?.provider}</Fact>
        <Fact label="Model">{node.worker?.model === "auto" ? undefined : node.worker?.model}</Fact>
        <Fact label="Security tier"><SecurityBadge tier={effectiveNodeTier(stage, node.worker)} error={Boolean(node.worker?.modelError)}/></Fact>
        {node.worker?.modelError && <Fact label="Policy / error"><span className="bp-cat-err">{node.worker.modelError}</span></Fact>}
        <Fact label="Skills">{node.worker?.skills?.length ? node.worker.skills.map(skill => skill.name || skill.path || skill).join(", ") : undefined}</Fact>
        <Fact label="Tools">{node.worker?.tools?.length ? node.worker.tools.join(", ") : undefined}</Fact>
        <Fact label="MCPs">{node.worker?.mcpServers && Object.keys(node.worker.mcpServers).length ? Object.keys(node.worker.mcpServers).join(", ") : undefined}</Fact>
        <Fact label="Description">{stage.description}</Fact>
        <Fact label="Inputs">{stage.inputs}</Fact>
        <Fact label="Expected output">{stage.outputs}</Fact>
        {stage.prompt && <div className="bp-fact">
          <dt className="bp-sr-only">Instructions</dt>
          <dd><details><summary>Stage instructions</summary><p>{stage.prompt}</p></details></dd>
        </div>}
      </>}
      {gate && <>
        <Fact label="During">{stage.name}</Fact>
        <Fact label="Opens when">{gate.when}</Fact>
        <Fact label="Review prompt">{gate.prompt}</Fact>
        <Fact label="Expected decision">{gate.outputs}</Fact>
      </>}
      {isTerminal && <Fact label="Behavior">
        {node.key === "rejected" ? "Rejecting the approval closes the run." : parallel
          ? node.type === "start" ? "Branches without dependencies can begin together." : "The scope waits for every branch before continuing."
          : node.type === "start" ? "New threads enter the blueprint here." : "The workflow finishes after all stages and approvals complete."}
      </Fact>}
      {node.type === "scope" && <div className="bp-fact">
        <dt>Nested stages</dt>
        <dd><button className="bp-next" type="button" onClick={() => onScope(stage.id)}>Open scope<ArrowRight size={14}/></button></dd>
      </div>}
      {dependencies.length > 0 && <div className="bp-fact">
        <dt>Starts after</dt>
        <dd><ul className="bp-transition-list">{dependencies.map(target => <li key={target.key}>
          <button className="bp-next" type="button" onClick={() => onNext(target.key)}>{target.title}<ChevronRight size={14}/></button>
        </li>)}</ul></dd>
      </div>}
      {transitions.length > 0 && <div className="bp-fact">
        <dt>{transitions.length === 1 ? "Next" : "Outgoing transitions"}</dt>
        <dd><ol className="bp-transition-list">{transitions.map(({ edge, target }) => <li key={edge.id}>
          <button className="bp-next" type="button" onClick={() => onNext(target.key)}>{target.title}<ChevronRight size={14}/></button>
          {edge.dependency && <small>Waits for this branch to finish</small>}
          {edge.loopback && <small className="bp-loop-label">Returns to an earlier stage</small>}
          {edge.when && <small>{edge.when}</small>}
        </li>)}</ol></dd>
      </div>}
    </dl>
    {!isTerminal && <div className="bp-inspector-threads">
      <h4>Threads here <span>{node.threads.length}</span></h4>
      {node.threads.length
        ? <ul>{node.threads.map(thread => <li key={thread.id}>
            <a href={threadHref(thread)}>
              <span><strong>{thread.title}</strong><small className={`bp-status-${thread.status}`}>{liveStates[thread.status]}</small></span>
              <ChevronRight size={16}/>
            </a>
          </li>)}</ul>
        : <p>No active threads.</p>}
    </div>}
  </section>;
}

export default function BlueprintView({ blueprint, threads = [], workers = [], start, editable }) {
  const [selection, select] = useState(null);
  const [trail, setTrail] = useState([]);
  const [expanded, setExpanded] = useState(true);
  const [viewMode, setViewMode] = useState("graph");
  const [navigator, setNavigator] = useState(false);
  const [vertical, setVertical] = useState(() => matchMedia("(max-width: 620px)").matches);
  const [manualZoom, setZoom] = useState(null);
  const [widthZoom, setWidthZoom] = useState(100);
  const canvasRef = useRef(null);
  const graphRef = useRef(null);
  const inspectorId = useId();
  const scope = blueprint.stages.find(stage => stage.id === trail.at(-1));
  const board = makeBoard(blueprint, scope, workers, threads, vertical, expanded);
  const { graph, layout } = board;
  const inspected = findBoard(board, selection?.scope) ?? board;
  const inspectedGraph = inspected.graph;
  const byKey = new Map(inspectedGraph.nodes.map(node => [node.key, node]));
  const defaultNode = byKey.get(inspectedGraph.edges.find(edge => edge.from === "start")?.to);
  const active = byKey.get(selection?.key) || defaultNode || inspectedGraph.nodes[0];
  const transitions = inspectedGraph.edges.filter(edge => edge.from === active.key).map(edge => ({ edge, target: byKey.get(edge.to) }));
  const dependencies = inspectedGraph.edges.filter(edge => edge.to === active.key && edge.dependency).map(edge => byKey.get(edge.from));
  const gateCount = graph.nodes.filter(node => node.type === "gate").length;
  const stageCount = graph.nodes.filter(node => node.type === "stage" || node.type === "scope").length;
  const hasScopes = graph.nodes.some(node => node.type === "scope");
  const inspect = (scope, key) => select({ scope, key });
  const zoom = manualZoom ?? widthZoom;

  useLayoutEffect(() => {
    const media = matchMedia("(max-width: 620px)");
    const change = () => setVertical(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const graph = graphRef.current;
    function fitWidth() {
      setWidthZoom(Math.max(25, Math.min(100, Math.floor(canvas.clientWidth / graph.offsetWidth * 100))));
    }
    fitWidth();
    const observer = new ResizeObserver(fitWidth);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [layout.width]);

  function goToScope(nextTrail, focused = null) {
    setTrail(nextTrail);
    select(focused ? { scope: nextTrail.at(-1) ?? null, key: stageKey(focused) } : null);
    setZoom(null);
    canvasRef.current.scrollTo(0, 0);
  }

  function fit() {
    const graph = graphRef.current;
    const canvas = canvasRef.current;
    if (!graph || !canvas) return;
    const fitted = Math.floor(Math.min(canvas.clientWidth / graph.offsetWidth, canvas.clientHeight / graph.offsetHeight) * 100);
    setZoom(Math.max(25, Math.min(fitted, 100)));
    canvas.scrollTo(0, 0);
  }

  return <section className="bp-view" aria-label={blueprint.name}>
    <div className="bp-toolbar">
      <div className="bp-toolbar-label">
        <span className="bp-toolbar-icon"><Workflow size={20} aria-hidden="true"/></span>
      <div>
        <h2>{blueprint.name}</h2>
        <div className="bp-toolbar-facts">
          <span>{stageCount} {graph.parallel ? (stageCount === 1 ? "branch" : "branches") : stageCount === 1 ? "stage" : "stages"}</span>
          {gateCount > 0 && <span><Diamond size={11} aria-hidden="true"/>{gateCount} {gateCount === 1 ? "approval" : "approvals"}</span>}
        </div>
      </div>
      </div>
      <div className="bp-actions">
      <button type="button" className="secondary" aria-pressed={viewMode === "catalog"} onClick={() => setViewMode(viewMode === "graph" ? "catalog" : "graph")}>
        <ListTree size={15}/> {viewMode === "graph" ? "Catalog" : "Graph"}
      </button>
      <a className="secondary" href="#/factory?view=source&file=factory.yaml"><Code2 size={15}/> Definition</a>
      {hasScopes && viewMode === "graph" && <button type="button" className="secondary" onClick={() => { setExpanded(!expanded); select(null); }}>
        <FolderTree size={15}/> {expanded ? "Collapse scopes" : "Expand scopes"}
      </button>}
      {start && <button type="button" className="primary bp-run" onClick={() => start(blueprint.id)}><Play size={15}/> Start run</button>}
      </div>
    </div>
    {viewMode === "catalog" && <AgentCatalog workers={workers}/>}
    {viewMode === "graph" && <>
    {!!trail.length && <div className="bp-breadcrumbs" aria-label="Scope path">
      <button type="button" onClick={() => goToScope([], trail[0])}>{blueprint.name}</button>
      {trail.map((id, index) => <React.Fragment key={id}>
        <ChevronRight size={13} aria-hidden="true"/>
        {id === scope?.id
          ? <strong aria-current="location">{scope.name}</strong>
          : <button type="button" onClick={() => goToScope(trail.slice(0, index + 1), trail[index + 1])}>
              {blueprint.stages.find(stage => stage.id === id)?.name || id}
            </button>}
      </React.Fragment>)}
    </div>}
    <div className="bp-workspace">
      <div className="bp-canvas-area">
        <div ref={canvasRef} className="bp-canvas" role="region" aria-label="Workflow diagram" tabIndex={0}>
          <div className="bp-graph" ref={graphRef} style={{ zoom: zoom / 100, width: layout.width, height: layout.height }}>
            <Board board={board} active={{ board: inspected, key: active.key }} onSelect={inspect}/>
          </div>
        </div>
        {navigator && <nav className="bp-navigator" aria-label="Blueprint stages">
          <svg className="bp-miniature" viewBox={`0 0 ${layout.width} ${layout.height}`} aria-hidden="true">
            {graph.edges.map(edge => <path key={edge.id} d={edgePath(edge, layout, vertical, 0)} className="bp-connection"/>)}
            {[...layout.points].map(([key, point]) => {
              const x = (vertical ? point.secondary : point.primary) - point.width / 2;
              const y = (vertical ? point.primary : point.secondary) - point.height / 2;
              return <rect key={key} x={x} y={y} width={point.width} height={point.height} rx={6}
                fill={inspected === board && key === active.key ? "var(--bp-accent)" : "var(--bp-border)"}/>;
            })}
          </svg>
          {blueprint.stages.filter(stage => {
            if (!scope) return true;
            let parent = stage.parentId;
            while (parent && parent !== scope.id) parent = blueprint.stages.find(candidate => candidate.id === parent)?.parentId;
            return parent === scope.id;
          }).map(stage => <button key={stage.id} type="button" onClick={() => {
            const parents = [];
            let parent = blueprint.stages.find(candidate => candidate.id === stage.parentId);
            while (parent) {
              parents.unshift(parent.id);
              parent = blueprint.stages.find(candidate => candidate.id === parent.parentId);
            }
            goToScope(parents, stage.id);
            setNavigator(false);
          }}>{stage.name}</button>)}
        </nav>}
        <div className="bp-controls">
          <div className="bp-zoom" aria-label="Canvas zoom">
            <button type="button" disabled={zoom <= 25} onClick={() => setZoom(Math.max(25, zoom - 10))} aria-label="Zoom out"><Minus size={16}/></button>
            <button type="button" title="Reset zoom" onClick={() => setZoom(100)} aria-label={`Reset zoom, currently ${zoom}%`}>{zoom}%</button>
            <button type="button" disabled={zoom >= 150} onClick={() => setZoom(Math.min(150, zoom + 10))} aria-label="Zoom in"><Plus size={16}/></button>
            <button type="button" aria-pressed={navigator} aria-label="Stage navigator" onClick={() => setNavigator(!navigator)}><ListTree size={16}/></button>
            <button type="button" onClick={fit} aria-label="Fit workflow to canvas" title="Fit to canvas"><Focus size={16}/></button>
          </div>
          <span className="bp-live"><span aria-hidden="true"/>{graph.liveCount} in progress</span>
        </div>
      </div>
      <Inspector id={inspectorId} node={active} transitions={transitions} dependencies={dependencies} parallel={inspectedGraph.parallel} editable={editable}
        onNext={key => inspect(inspected.id, key)} onScope={id => {
          const parents = [id];
          let parent = active.stage.parentId;
          while (parent) {
            parents.unshift(parent);
            parent = blueprint.stages.find(stage => stage.id === parent)?.parentId;
          }
          goToScope(parents);
        }}/>
    </div>
    <div className="bp-legend">
      <span><GitBranch size={14} aria-hidden="true"/> Transition</span>
      {graph.edges.some(edge => edge.when) && <span><i className="bp-legend-condition" aria-hidden="true"/> Conditional transition</span>}
      {graph.edges.some(edge => edge.dependency) && <span><i className="bp-legend-dependency" aria-hidden="true"/> Branch dependency</span>}
      <span><FileCode2 size={14} aria-hidden="true"/> Worker stage</span>
      {graph.nodes.some(node => node.type === "scope") && <span><FolderTree size={14} aria-hidden="true"/> Nested scope</span>}
      {gateCount > 0 && <span className="bp-legend-gate"><Diamond size={14} aria-hidden="true"/> Human approval</span>}
      <span className="bp-legend-live"><Clock3 size={14} aria-hidden="true"/> Live threads</span>
    </div>
    </>}
  </section>;
}
