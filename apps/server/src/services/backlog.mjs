import { loadMcpTools } from '../../../../packages/mcp-tools/src/index.mjs'
import { HttpError } from './threads.mjs'

const runIdPattern = /^[A-Za-z0-9_-]{4,64}$/
const CODING_FACTORY = 'orch-coding-pipeline'
const PLANNER_FACTORY = 'project-planner'

function slugifyId(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40)
}

function autoFeedId(projectId) {
  return ('auto-feed-' + slugifyId(projectId)).slice(0, 48)
}

function findOrchProfile(config) {
  const mcp = config.mcp
  if (!mcp || typeof mcp.get !== 'function') return null
  const preferred = mcp.get('agent-orch')
  if (preferred?.tools?.has('orch_list_backlog')) return { profileId: 'agent-orch', profile: preferred }
  for (const [profileId, profile] of mcp.entries()) {
    if (profile?.tools?.has('orch_list_backlog')) return { profileId, profile }
  }
  return null
}

function parseToolOutput(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : { text: raw }
  } catch {
    return { text: raw }
  }
}

async function callOrchTool(config, profileId, toolName, args, signal = AbortSignal.timeout(20_000)) {
  const client = await loadMcpTools(config.mcp, { [profileId]: [toolName] }, signal)
  try {
    const tool = client.tools.find((item) => item.toolName === toolName)
    if (!tool) throw new HttpError(502, `MCP tool ${toolName} is not exposed by ${profileId}`)
    const output = await tool.execute(args, signal)
    return parseToolOutput(output)
  } finally {
    await client.close()
  }
}

function getFactorySafe(factories, id) {
  try {
    return factories.get(id)
  } catch {
    return null
  }
}

function autoFeedState(factories, projectId) {
  const entry = getFactorySafe(factories, CODING_FACTORY)
  if (!entry) return { supported: false, enabled: false, automationId: autoFeedId(projectId), factoryId: CODING_FACTORY, cron: null }
  const id = autoFeedId(projectId)
  const existing = (entry.definition.automations ?? []).find((item) => item.id === id)
  return {
    supported: Boolean(entry.editable),
    enabled: Boolean(existing?.enabled),
    exists: Boolean(existing),
    automationId: id,
    factoryId: CODING_FACTORY,
    cron: existing?.schedules?.[0]?.everyMinutes
      ? `@every ${existing.schedules[0].everyMinutes}m`
      : existing?.schedules?.[0]?.cron ?? null,
  }
}

export function createBacklogService({ config, factories, threads, scheduler, store }) {
  function requireProjectPath(projectId) {
    if (!Object.hasOwn(config.projects, projectId)) throw new HttpError(404, 'Project not found')
    return config.projects[projectId]
  }

  async function getBacklog(projectId) {
    const repoPath = requireProjectPath(projectId)
    const orch = findOrchProfile(config)
    const autoFeed = autoFeedState(factories, projectId)
    if (!orch) {
      return {
        projectId, repoPath, configured: false, tasks: [], counts: {},
        prsChecked: false, truncated: false, nextTask: null, blocked: false,
        mode: '', reason: 'mcp-not-configured', prNumber: null, autoFeed,
      }
    }
    let listRes
    let nextRes
    try {
      ;[listRes, nextRes] = await Promise.all([
        callOrchTool(config, orch.profileId, 'orch_list_backlog', { repo_path: repoPath }),
        callOrchTool(config, orch.profileId, 'orch_next_task', { repo_path: repoPath }),
      ])
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(502, 'Could not read backlog from agent-orch: ' + error.message)
    }
    return {
      projectId,
      repoPath,
      configured: true,
      tasks: Array.isArray(listRes.tasks) ? listRes.tasks : [],
      counts: listRes.counts && typeof listRes.counts === 'object' ? listRes.counts : {},
      prsChecked: Boolean(listRes.prs_checked),
      truncated: Boolean(listRes.truncated),
      nextTask: Array.isArray(nextRes.items) && nextRes.items.length ? nextRes.items[0] : null,
      blocked: Boolean(nextRes.blocked),
      mode: nextRes.mode ?? '',
      reason: nextRes.reason ?? '',
      prNumber: nextRes.pr_number ?? null,
      autoFeed,
    }
  }

  async function runNext(projectId, body = {}) {
    const repoPath = requireProjectPath(projectId)
    const orch = findOrchProfile(config)
    if (!orch) throw new HttpError(503, 'agent-orch MCP server is not configured')
    const mode = body?.mode === 'blueprint' ? 'blueprint' : 'orch'
    if (mode === 'orch') {
      const args = { repo_path: repoPath }
      if (typeof body?.baseBranch === 'string' && body.baseBranch.trim()) args.base_branch = body.baseBranch.trim()
      const result = await callOrchTool(config, orch.profileId, 'orch_start_run', args)
      const runId = result.run_id ?? result.runId ?? null
      store.recordAudit('default', 'project.run_started', 'Started orch run from Control Room', { projectId, mode, runId })
      return { mode, projectId, runId, status: result.status ?? 'queued', detail: result }
    }
    const nextRes = await callOrchTool(config, orch.profileId, 'orch_next_task', { repo_path: repoPath })
    const item = Array.isArray(nextRes.items) && nextRes.items[0]
    if (!item) throw new HttpError(409, 'Queue is not ready: ' + (nextRes.reason || nextRes.mode || 'no-todo'))
    if (!getFactorySafe(factories, CODING_FACTORY)) throw new HttpError(404, 'Install orch-coding-pipeline factory first')
    const title = `${item.id || item.task_id || 'TASK'}: ${item.title || 'Coding task'}`.slice(0, 180)
    const prompt = String(item.prompt || item.brief || item.title || '').slice(0, 12_000)
    const thread = threads.create({ title, prompt, projectId, blueprintId: 'coding-workflow' }, CODING_FACTORY)
    store.recordAudit(CODING_FACTORY, 'project.run_started', 'Started coding-pipeline thread from Control Room', { projectId, mode, threadId: thread.id, taskId: item.task_id ?? item.id })
    return { mode, projectId, factoryId: CODING_FACTORY, threadId: thread.id, thread }
  }

  async function getOrchRun(projectId, runId) {
    requireProjectPath(projectId)
    if (!runIdPattern.test(runId)) throw new HttpError(400, 'Invalid run ID')
    const orch = findOrchProfile(config)
    if (!orch) throw new HttpError(503, 'agent-orch MCP server is not configured')
    const status = await callOrchTool(config, orch.profileId, 'orch_get_run_status', { run_id: runId })
    if (status.status === 'succeeded' || status.status === 'failed') {
      const result = await callOrchTool(config, orch.profileId, 'orch_get_run_result', { run_id: runId })
      return { ...status, result }
    }
    return status
  }

  function startPlan(projectId, body = {}) {
    requireProjectPath(projectId)
    const goal = typeof body?.goal === 'string' ? body.goal.trim() : ''
    if (!goal || goal.length > 12_000) throw new HttpError(400, 'Goal must contain 1 to 12,000 characters')
    if (!getFactorySafe(factories, PLANNER_FACTORY)) throw new HttpError(404, 'Install project-planner factory first')
    const title = (typeof body?.title === 'string' && body.title.trim() ? body.title.trim() : goal.split('\n')[0]).slice(0, 180)
    const thread = threads.create({ title, prompt: goal, projectId, blueprintId: 'coding-workflow' }, PLANNER_FACTORY)
    store.recordAudit(PLANNER_FACTORY, 'project.plan_started', 'Started project-planner thread from Control Room', { projectId, threadId: thread.id })
    return { factoryId: PLANNER_FACTORY, projectId, threadId: thread.id, thread }
  }

  async function setAutoFeed(projectId, body = {}) {
    const repoPath = requireProjectPath(projectId)
    if (typeof body?.enabled !== 'boolean') throw new HttpError(400, 'enabled boolean is required')
    const orch = findOrchProfile(config)
    if (!orch) throw new HttpError(503, 'agent-orch MCP server is not configured')
    const entry = getFactorySafe(factories, CODING_FACTORY)
    if (!entry) throw new HttpError(404, 'Install orch-coding-pipeline factory first')
    if (!entry.editable) throw new HttpError(422, 'orch-coding-pipeline is not editable')

    let revision = entry.revision
    const bindings = { ...(entry.definition.mcp ?? {}) }
    const currentTools = new Set(bindings[orch.profileId] ?? [])
    if (!currentTools.has('orch_next_task')) {
      currentTools.add('orch_next_task')
      bindings[orch.profileId] = [...currentTools]
      revision = (await factories.saveMcp(CODING_FACTORY, bindings, revision)).revision
    }

    const id = autoFeedId(projectId)
    const existing = (factories.get(CODING_FACTORY).definition.automations ?? []).find((item) => item.id === id)
    if (existing) {
      await factories.updateAutomation(CODING_FACTORY, id, { enabled: body.enabled, revision })
    } else {
      await factories.saveAutomation(CODING_FACTORY, id, {
        name: 'Auto-feed ' + projectId,
        cron: typeof body.cron === 'string' && body.cron.trim() ? body.cron.trim() : '@every 10m',
        timezone: typeof body.timezone === 'string' && body.timezone.trim() ? body.timezone.trim() : 'UTC',
        blueprintId: 'coding-workflow',
        projectId,
        prompt: 'Execute the queued backlog task returned by orch_next_task against this repository.',
        enabled: body.enabled,
        revision,
        poll: {
          kind: 'mcp',
          tool: `${orch.profileId}/orch_next_task`,
          arguments: { repo_path: repoPath },
          itemsPath: 'items',
          idPath: 'id',
          titlePath: 'title',
          promptPath: 'prompt',
        },
      })
    }
    scheduler.tick()
    store.recordAudit(CODING_FACTORY, 'project.auto_feed_updated', 'Updated project auto-feed automation', { projectId, automationId: id, enabled: body.enabled })
    return { projectId, factoryId: CODING_FACTORY, automationId: id, enabled: body.enabled }
  }

  return { getBacklog, runNext, getOrchRun, startPlan, setAutoFeed }
}
