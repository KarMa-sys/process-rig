import React, { useCallback, useEffect, useState } from "react";
import { ArrowRight, GitBranch, Play, Plus, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import { request } from "./client";
import "./project-control-room.css";

const resolved = new Set(["completed", "failed", "rejected", "canceled"]);
const workspaceId = "__workspace__";

function statusClass(status) {
  const s = String(status || "").toUpperCase();
  if (s === "DONE") return "pcr-badge pcr-badge-ok";
  if (s === "TODO") return "pcr-badge pcr-badge-info";
  if (s === "IN_PROGRESS" || s === "IN-PROGRESS" || s === "PR_OPEN") return "pcr-badge pcr-badge-warn";
  return "pcr-badge";
}

export default function ProjectControlRoom({ runs, start, refresh }) {
  const [registry, setRegistry] = useState({ projects: [], projectRoots: [] });
  const [selectedId, setSelectedId] = useState("");
  const [backlog, setBacklog] = useState(null);
  const [loadingBacklog, setLoadingBacklog] = useState(false);
  const [showAttach, setShowAttach] = useState(false);
  const [attachPath, setAttachPath] = useState("");
  const [attachId, setAttachId] = useState("");
  const [showPlan, setShowPlan] = useState(false);
  const [planGoal, setPlanGoal] = useState("");
  const [runMode, setRunMode] = useState("orch");
  const [activeJob, setActiveJob] = useState(null);
  const [lastThread, setLastThread] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const loadProjects = useCallback(async () => {
    try {
      const data = await request("/projects");
      const list = data.projects || [];
      setRegistry({ projects: list, projectRoots: data.projectRoots || [] });
      setSelectedId((prev) => (prev && list.some((item) => item.id === prev) ? prev : list[0]?.id || ""));
    } catch (err) {
      setError(err.message);
    }
  }, []);

  const loadBacklog = useCallback(async (projectId) => {
    if (!projectId) { setBacklog(null); return; }
    setLoadingBacklog(true);
    setError("");
    try {
      const data = await request("/projects/" + encodeURIComponent(projectId) + "/backlog");
      setBacklog(data);
    } catch (err) {
      setBacklog(null);
      setError(err.message);
    } finally {
      setLoadingBacklog(false);
    }
  }, []);

  useEffect(() => { loadProjects(); }, [loadProjects]);
  useEffect(() => { loadBacklog(selectedId); setActiveJob(null); setLastThread(null); }, [selectedId, loadBacklog]);

  useEffect(() => {
    if (!activeJob?.runId || !selectedId || ["succeeded", "failed"].includes(activeJob.status)) return;
    const timer = setInterval(async () => {
      try {
        const res = await request("/projects/" + encodeURIComponent(selectedId) + "/orch-runs/" + encodeURIComponent(activeJob.runId));
        setActiveJob((prev) => ({ ...prev, ...res }));
        if (["succeeded", "failed"].includes(res.status)) loadBacklog(selectedId);
      } catch (err) {
        setError(err.message);
        clearInterval(timer);
      }
    }, 2500);
    return () => clearInterval(timer);
  }, [activeJob?.runId, activeJob?.status, selectedId, loadBacklog]);

  async function onAttach(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const created = await request("/projects", { path: attachPath.trim(), ...(attachId.trim() && { id: attachId.trim() }) });
      setAttachPath("");
      setAttachId("");
      setShowAttach(false);
      await loadProjects();
      setSelectedId(created.id);
      refresh?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function onDetach(event, projectId) {
    event.stopPropagation();
    setBusy(true);
    setError("");
    try {
      await request("/projects/" + encodeURIComponent(projectId), undefined, "DELETE");
      await loadProjects();
      refresh?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function onRunNext() {
    if (!selectedId) return;
    setBusy(true);
    setError("");
    setLastThread(null);
    try {
      const res = await request("/projects/" + encodeURIComponent(selectedId) + "/run-next", { mode: runMode });
      if (res.mode === "orch") {
        setActiveJob({ runId: res.runId, status: res.status || "queued" });
      } else {
        setLastThread({ id: res.threadId, factoryId: res.factoryId, label: "Started orch-coding-pipeline thread" });
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function onStartPlan(event) {
    event.preventDefault();
    if (!selectedId || !planGoal.trim()) return;
    setBusy(true);
    setError("");
    try {
      const res = await request("/projects/" + encodeURIComponent(selectedId) + "/plan", { goal: planGoal.trim() });
      setPlanGoal("");
      setShowPlan(false);
      setLastThread({ id: res.threadId, factoryId: res.factoryId, label: "Started project-planner thread" });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function onToggleAutoFeed() {
    if (!selectedId || !backlog?.autoFeed) return;
    setBusy(true);
    setError("");
    try {
      await request("/projects/" + encodeURIComponent(selectedId) + "/auto-feed", { enabled: !backlog.autoFeed.enabled });
      await loadBacklog(selectedId);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const selectedProject = registry.projects.find((item) => item.id === selectedId);
  const freshRuns = runs.filter((run) => !run.projectId);
  const queueReady = Boolean(backlog?.configured && backlog?.nextTask && !backlog?.blocked);

  return <>
    <div className="pcr-header">
      <div>
        <h1>Projects &amp; Backlog</h1>
        <p>Attach repositories live, inspect git-backed backlogs, and dispatch work to <code>agent-orch</code> or Studio blueprints.</p>
      </div>
      <div className="ops-actions">
        <button className="primary" onClick={() => setShowAttach((v) => !v)}><Plus size={16}/> Attach repo</button>
        <a className="secondary" href="#/factory?view=automation">Automations <ArrowRight size={15}/></a>
      </div>
    </div>

    {error && <p className="pcr-error" role="alert">{error}</p>}

    {showAttach && <form className="panel pcr-attach-form" onSubmit={onAttach}>
      <label>Repository path
        <input required value={attachPath} onChange={(e) => setAttachPath(e.target.value)} placeholder="/home/user/projects/my-repo"/>
      </label>
      <label>Project ID (optional)
        <input value={attachId} onChange={(e) => setAttachId(e.target.value)} placeholder="my-repo"/>
      </label>
      <button className="primary" type="submit" disabled={busy}>Attach</button>
      <p className="pcr-roots">Allowed roots: {registry.projectRoots.length ? registry.projectRoots.join(", ") : "none configured (set BSF_PROJECT_ROOTS)"}</p>
    </form>}

    <div className="pcr-grid">
      {registry.projects.map((project) => {
        const projectRuns = runs.filter((run) => run.projectId === project.id);
        const openCount = projectRuns.filter((run) => !resolved.has(run.status)).length;
        const active = project.id === selectedId;
        return <section key={project.id} className={`panel ops-card pcr-card${active ? " pcr-card-active" : ""}`} onClick={() => setSelectedId(project.id)}>
          <div className="pcr-card-head">
            <h2><GitBranch size={17}/> {project.name}</h2>
            {project.source === "dynamic" && <button className="quiet-button" title="Detach repository" disabled={busy} onClick={(e) => onDetach(e, project.id)}><Trash2 size={14}/></button>}
          </div>
          <p className="pcr-path" title={project.path}>{project.path}</p>
          <div className="pcr-badges">
            <span className="pcr-badge">{project.source}</span>
            {project.hasOrchToml && <span className="pcr-badge pcr-badge-ok">.orch.toml</span>}
            {project.hasBacklog && <span className="pcr-badge pcr-badge-info">BACKLOG.md</span>}
          </div>
          <p className="pcr-note">{projectRuns.length} runs · {openCount} open</p>
          <div className="ops-actions">
            <a className="secondary" href={"#/threads?project=" + encodeURIComponent(project.id)} onClick={(e) => e.stopPropagation()}>View runs</a>
            <button className="secondary" onClick={(e) => { e.stopPropagation(); start(undefined, undefined, project.id); }}><Plus size={14}/> New thread</button>
          </div>
        </section>;
      })}
      <section className="panel ops-card">
        <h2><GitBranch size={17}/> Fresh workspace</h2>
        <p className="pcr-note">{freshRuns.length} runs · {freshRuns.filter((run) => !resolved.has(run.status)).length} open</p>
        <div className="ops-actions">
          <a className="secondary" href={"#/threads?project=" + encodeURIComponent(workspaceId)}>View runs</a>
          <button className="secondary" onClick={() => start(undefined, undefined, "")}><Plus size={14}/> New thread</button>
        </div>
      </section>
    </div>

    {selectedProject && <section className="panel pcr-panel">
      <div className="section-heading">
        <div>
          <h2>Backlog &amp; Queue · {selectedProject.name}</h2>
          <p className="pcr-note">{backlog?.counts ? Object.entries(backlog.counts).map(([k, v]) => `${k}: ${v}`).join(" · ") || "No tasks parsed" : "Loading backlog…"}</p>
        </div>
        <button className="secondary" disabled={loadingBacklog} onClick={() => loadBacklog(selectedId)}><RefreshCw size={15}/> Refresh</button>
      </div>

      {backlog && !backlog.configured && <p className="pcr-note">Backlog tools unavailable: configure <code>agent-orch</code> in <code>BSF_MCP_SERVERS</code> to inspect <code>BACKLOG.md</code> and dispatch runs.</p>}

      {backlog?.configured && <>
        <div className="pcr-banner">
          <span>
            {backlog.blocked
              ? <>Queue paused: <strong>{backlog.reason || backlog.mode || "blocked"}</strong>{backlog.prNumber ? ` (PR #${backlog.prNumber})` : ""}</>
              : backlog.nextTask
                ? <>Ready next: <strong>{backlog.nextTask.id}</strong> — {backlog.nextTask.title}</>
                : "Queue idle: no [TODO] tasks in BACKLOG.md"}
          </span>
          {backlog.truncated && <span className="pcr-badge pcr-badge-warn">truncated ≤24 KiB</span>}
        </div>

        <div className="pcr-toolbar">
          <button className="secondary" onClick={() => setShowPlan((v) => !v)}><Sparkles size={15}/> Plan work</button>
          <select className="pcr-select" aria-label="Execution mode" value={runMode} onChange={(e) => setRunMode(e.target.value)}>
            <option value="orch">orch run (Engine)</option>
            <option value="blueprint">orch-coding-pipeline (Glass-Box)</option>
          </select>
          <button className="primary" disabled={busy || !queueReady} onClick={onRunNext}><Play size={15}/> Run next task</button>
          {backlog.autoFeed?.supported && <button className={backlog.autoFeed.enabled ? "primary" : "secondary"} disabled={busy} onClick={onToggleAutoFeed}>
            Auto-Feed: {backlog.autoFeed.enabled ? "ON" : "OFF"}
          </button>}
          {backlog.autoFeed?.enabled && <a className="quiet-button" href="#/factory?view=automation">Schedule <ArrowRight size={14}/></a>}
        </div>

        {showPlan && <form className="pcr-plan-box" onSubmit={onStartPlan}>
          <textarea required placeholder="Describe the feature or milestone to plan into SPEC.md and BACKLOG.md…" value={planGoal} onChange={(e) => setPlanGoal(e.target.value)}/>
          <div className="ops-actions">
            <button className="primary" type="submit" disabled={busy}>Start project-planner thread</button>
            <button className="secondary" type="button" onClick={() => setShowPlan(false)}>Cancel</button>
          </div>
        </form>}

        {activeJob && <div className="pcr-banner">
          <span>Engine job <code>{activeJob.runId}</code>: <strong>{activeJob.status}</strong></span>
          {activeJob.result?.error && <span className="pcr-error">{activeJob.result.error}</span>}
        </div>}

        {lastThread && <div className="pcr-banner">
          <span>{lastThread.label}</span>
          <a className="secondary" href={"#/threads/" + encodeURIComponent(lastThread.id)}>Open thread <ArrowRight size={14}/></a>
        </div>}

        {backlog.tasks.length > 0 ? <ul className="pcr-task-list">
          {backlog.tasks.map((task) => <li className="pcr-task" key={task.id}>
            <details>
              <summary>
                <span className="pcr-task-id">{task.id}</span>
                <span className={statusClass(task.status)}>{task.status}</span>
                <span>{task.title}</span>
                {task.pr_number && <span className="pcr-badge pcr-badge-warn">PR #{task.pr_number}</span>}
              </summary>
              <div className="pcr-task-body">
                {task.phase && <p><strong>Phase:</strong> {task.phase}</p>}
                {task.brief && <p>{task.brief}</p>}
                {task.spec_excerpt && <pre>{task.spec_excerpt}</pre>}
              </div>
            </details>
          </li>)}
        </ul> : <p className="pcr-note">No tasks found in <code>BACKLOG.md</code> for this repository.</p>}
      </>}
    </section>}
  </>;
}
