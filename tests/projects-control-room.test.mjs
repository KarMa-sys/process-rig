import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readConfig } from '../apps/server/src/config.mjs'
import { startServer } from '../apps/server/src/index.mjs'

function startMockOrchMcp(state) {
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (req.method === 'DELETE') {
        res.writeHead(204).end()
        return
      }
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      const reply = (result) => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'mock-sid' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
      }
      if (msg.method === 'initialize') {
        return reply({
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-agent-orch', version: '0.1.0' },
        })
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202).end()
        return
      }
      if (msg.method === 'tools/list') {
        return reply({
          tools: [
            {
              name: 'orch_list_backlog',
              description: 'List backlog',
              annotations: { readOnlyHint: true, destructiveHint: false },
              inputSchema: { type: 'object', additionalProperties: false, properties: { repo_path: { type: 'string' } } },
            },
            {
              name: 'orch_next_task',
              description: 'Next task',
              annotations: { readOnlyHint: true, destructiveHint: false },
              inputSchema: { type: 'object', additionalProperties: false, properties: { repo_path: { type: 'string' } } },
            },
            {
              name: 'orch_start_run',
              description: 'Start run',
              annotations: { readOnlyHint: false, destructiveHint: false },
              inputSchema: { type: 'object', additionalProperties: false, properties: { repo_path: { type: 'string' }, base_branch: { type: 'string' } } },
            },
            {
              name: 'orch_get_run_status',
              description: 'Run status',
              annotations: { readOnlyHint: true, destructiveHint: false },
              inputSchema: { type: 'object', additionalProperties: false, properties: { run_id: { type: 'string' } } },
            },
            {
              name: 'orch_get_run_result',
              description: 'Run result',
              annotations: { readOnlyHint: true, destructiveHint: false },
              inputSchema: { type: 'object', additionalProperties: false, properties: { run_id: { type: 'string' } } },
            },
          ],
        })
      }
      if (msg.method === 'tools/call') {
        const name = msg.params?.name
        state.calls.push({ name, args: msg.params?.arguments || {} })
        const jsonContent = (obj) => reply({ isError: false, content: [{ type: 'text', text: JSON.stringify(obj) }] })
        if (name === 'orch_list_backlog') {
          return jsonContent({
            repo_path: msg.params.arguments.repo_path,
            prs_checked: true,
            truncated: false,
            counts: { TODO: state.blocked ? 0 : 1, DONE: 1 },
            tasks: [
              { id: 'TASK-1', status: 'DONE', title: 'Done task', phase: 'P1', brief: 'Already merged' },
              { id: 'TASK-2', status: 'TODO', title: 'Next task', phase: 'P1', brief: 'Do the thing', spec_excerpt: '## Spec' },
            ],
          })
        }
        if (name === 'orch_next_task') {
          if (state.blocked) {
            return jsonContent({ items: [], blocked: true, mode: 'hold', reason: 'open-pr', pr_number: 9 })
          }
          return jsonContent({
            blocked: false,
            mode: 'implement',
            reason: 'empty-queue',
            items: [{ id: 'TASK-2', task_id: 'TASK-2', title: 'Next task', branch: 'feat/task-2', base_branch: 'dev', brief: 'Do the thing', prompt: 'Implement TASK-2' }],
          })
        }
        if (name === 'orch_start_run') {
          return jsonContent({ run_id: 'run1234', status: 'queued' })
        }
        if (name === 'orch_get_run_status') {
          return jsonContent({ run_id: msg.params.arguments.run_id, status: 'succeeded' })
        }
        if (name === 'orch_get_run_result') {
          return jsonContent({ run_id: msg.params.arguments.run_id, status: 'succeeded', output: 'ok' })
        }
      }
      res.writeHead(400).end(JSON.stringify({ error: 'unexpected' }))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({ url: `http://127.0.0.1:${addr.port}/mcp`, close: () => new Promise((r) => server.close(r)) })
    })
  })
}

const codingFactoryFiles = {
  'factory.yaml': [
    "schemaVersion: '0.2.0'",
    'name: Orch Coding Pipeline',
    'description: Test coding pipeline',
    'repositories: []',
    'workerDefaults:',
    '  model: auto',
    'blueprint:',
    '  worker: planner',
    '  start:',
    '    to: plan',
    '  stages:',
    '    plan:',
    '      displayName: Plan',
    '      worker: planner',
    '      prompt: Plan the task.',
    '      to: end',
  ].join('\n'),
  'workers/planner/worker.md': '---\nworkerRole: foreman\ndescription: Planner\n---\nPlan cleanly.\n',
}

test('dynamic project attach, validation, symlink escape rejection, and persistence', async () => {
  const base = await mkdtemp(join(tmpdir(), 'prig-projects-'))
  const rootsDir = join(base, 'allowed')
  const outsideDir = join(base, 'outside')
  const dataDir = join(base, 'data')
  const envRepo = join(rootsDir, 'env-repo')
  const dynRepo = join(rootsDir, 'dyn-repo')
  const linkEscape = join(rootsDir, 'escape-link')
  await Promise.all([
    mkdir(envRepo, { recursive: true }),
    mkdir(dynRepo, { recursive: true }),
    mkdir(outsideDir, { recursive: true }),
  ])
  await Promise.all([
    writeFile(join(dynRepo, '.orch.toml'), 'project_name = "dyn"\n'),
    writeFile(join(dynRepo, 'BACKLOG.md'), '# Backlog\n'),
  ])
  await symlink(outsideDir, linkEscape)

  const env = {
    BSF_HOST: '127.0.0.1',
    BSF_PORT: '0',
    BSF_DATA_DIR: dataDir,
    BSF_PROJECTS: JSON.stringify({ 'env-repo': envRepo }),
    BSF_PROJECT_ROOTS: rootsDir,
  }
  let srv = await startServer(readConfig(env))
  try {
    const urlOf = (s) => `http://127.0.0.1:${s.server.address().port}`
  const baseUrl = urlOf(srv)
    const initial = await (await fetch(baseUrl + '/api/v1/projects')).json()
    assert.deepEqual(initial.projects.map((p) => p.id), ['env-repo'])

    // Reject outside allowed roots
    const escaped = await fetch(baseUrl + '/api/v1/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: outsideDir }),
    })
    assert.equal(escaped.status, 403)

    // Reject symlink escaping allowed roots
    const symRes = await fetch(baseUrl + '/api/v1/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: linkEscape }),
    })
    assert.equal(symRes.status, 403)

    // Reject non-existent dir
    const missing = await fetch(baseUrl + '/api/v1/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: join(rootsDir, 'does-not-exist') }),
    })
    assert.equal(missing.status, 422)

    // Attach valid repo dynamically
    const attached = await fetch(baseUrl + '/api/v1/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: dynRepo }),
    })
    assert.equal(attached.status, 201)
    const body = await attached.json()
    assert.equal(body.id, 'dyn-repo')
    assert.equal(body.source, 'dynamic')
    assert.equal(body.hasOrchToml, true)
    assert.equal(body.hasBacklog, true)

    // Refuse detaching env-managed repo
    const envDel = await fetch(baseUrl + '/api/v1/projects/env-repo', { method: 'DELETE' })
    assert.equal(envDel.status, 409)

    // Standalone backlog without MCP configured returns configured: false
    const standalone = await (await fetch(baseUrl + '/api/v1/projects/dyn-repo/backlog')).json()
    assert.equal(standalone.configured, false)

    // Persistence across server restart
    await srv.close()
    srv = await startServer(readConfig(env))
    const reloaded = await (await fetch(urlOf(srv) + '/api/v1/projects')).json()
    assert.deepEqual(reloaded.projects.map((p) => p.id), ['dyn-repo', 'env-repo'])

    // Detach dynamic repo
    const del = await fetch(urlOf(srv) + '/api/v1/projects/dyn-repo', { method: 'DELETE' })
    assert.equal(del.status, 200)
    const afterDel = await (await fetch(urlOf(srv) + '/api/v1/projects')).json()
    assert.deepEqual(afterDel.projects.map((p) => p.id), ['env-repo'])
  } finally {
    await srv.close()
    await rm(base, { recursive: true, force: true })
  }
})

test('backlog API dispatches orch runs, blueprint threads, orch-runs status, and auto-feed', async () => {
  const base = await mkdtemp(join(tmpdir(), 'prig-backlog-'))
  const repo = join(base, 'repo')
  const dataDir = join(base, 'data')
  await mkdir(repo, { recursive: true })
  const mcpState = { blocked: false, calls: [] }
  const mockMcp = await startMockOrchMcp(mcpState)

  const srv = await startServer(readConfig({
    BSF_HOST: '127.0.0.1',
    BSF_PORT: '0',
    BSF_DATA_DIR: dataDir,
    BSF_PROJECTS: JSON.stringify({ repo }),
    BSF_PROJECT_ROOTS: base,
    BSF_MCP_SERVERS: JSON.stringify({
      'agent-orch': {
        url: mockMcp.url,
        tools: ['orch_list_backlog', 'orch_next_task', 'orch_start_run', 'orch_get_run_status', 'orch_get_run_result'],
        allowWrites: ['orch_start_run'],
      },
    }),
  }))

  try {
    const urlOf = (s) => `http://127.0.0.1:${s.server.address().port}`
  const baseUrl = urlOf(srv)
    // Install editable orch-coding-pipeline factory
    const created = await fetch(baseUrl + '/api/v1/factories', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'orch-coding-pipeline', files: codingFactoryFiles }),
    })
    assert.equal(created.status, 201)

    // GET backlog
    const bl = await (await fetch(baseUrl + '/api/v1/projects/repo/backlog')).json()
    assert.equal(bl.configured, true)
    assert.equal(bl.tasks.length, 2)
    assert.equal(bl.nextTask.id, 'TASK-2')
    assert.equal(bl.blocked, false)
    assert.equal(bl.autoFeed.supported, true)
    assert.equal(bl.autoFeed.enabled, false)

    // run-next in orch mode
    const orchRun = await fetch(baseUrl + '/api/v1/projects/repo/run-next', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'orch' }),
    })
    assert.equal(orchRun.status, 202)
    const runBody = await orchRun.json()
    assert.equal(runBody.runId, 'run1234')

    // GET orch-runs/:runId returns status + result
    const polled = await (await fetch(baseUrl + '/api/v1/projects/repo/orch-runs/run1234')).json()
    assert.equal(polled.status, 'succeeded')
    assert.equal(polled.result.output, 'ok')

    // run-next in blueprint mode creates a thread on orch-coding-pipeline
    const bpRun = await fetch(baseUrl + '/api/v1/projects/repo/run-next', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'blueprint' }),
    })
    assert.equal(bpRun.status, 202)
    const bpBody = await bpRun.json()
    assert.equal(bpBody.factoryId, 'orch-coding-pipeline')
    assert.ok(bpBody.threadId)

    // Blocked queue refuses blueprint run-next with 409
    mcpState.blocked = true
    const blockedRes = await fetch(baseUrl + '/api/v1/projects/repo/run-next', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'blueprint' }),
    })
    assert.equal(blockedRes.status, 409)

    // Toggle auto-feed ON (auto-binds orch_next_task and creates Poll tool automation)
    const feedOn = await fetch(baseUrl + '/api/v1/projects/repo/auto-feed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    })
    assert.equal(feedOn.status, 200)
    const feedOnBody = await feedOn.json()
    assert.equal(feedOnBody.enabled, true)

    // Toggle auto-feed OFF
    const feedOff = await fetch(baseUrl + '/api/v1/projects/repo/auto-feed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    })
    assert.equal(feedOff.status, 200)
    assert.equal((await feedOff.json()).enabled, false)
  } finally {
    await srv.close()
    await mockMcp.close()
    await rm(base, { recursive: true, force: true })
  }
})
