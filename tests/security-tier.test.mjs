import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  enforceSecurityTier,
  isLocalEndpoint,
  readModels,
  strictestSecurityTier,
} from '../packages/model-providers/src/config.mjs'
import { loadFactory } from '../packages/ofs-loader/src/index.mjs'
import { startServer } from '../apps/server/src/index.mjs'
import { readConfig } from '../apps/server/src/config.mjs'

test('isLocalEndpoint and readModels enforce local-only fail-closed checks', () => {
  assert.equal(isLocalEndpoint('http://127.0.0.1:11434/v1'), true)
  assert.equal(isLocalEndpoint('http://192.168.8.239:11434/v1'), true)
  assert.equal(isLocalEndpoint('http://dgx.lan:11434/v1'), true)
  assert.equal(isLocalEndpoint('https://openrouter.ai/api/v1'), false)
  assert.equal(isLocalEndpoint('https://api.openai.com/v1'), false)

  assert.throws(
    () => readModels({
      BSF_PROVIDERS: JSON.stringify({
        spoof: {
          type: 'openai',
          baseUrl: 'https://openrouter.ai/api/v1',
          defaultModel: 'test',
          securityTier: 'local-only',
        },
      }),
    }),
    /local-only/,
  )

  const cfg = readModels({
    OPENROUTER_API_KEY: 'sk-test-123',
    BSF_PROVIDERS: JSON.stringify({
      spark: { type: 'openai', baseUrl: 'http://192.168.8.239:11434/v1', defaultModel: 'qwen4:35b-a3b' },
      cloud: { type: 'openai', baseUrl: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY', defaultModel: 'google/gemini-2.5-flash' },
      corp: { type: 'openai', baseUrl: 'https://corp.example.com/v1', defaultModel: 'corp-1', securityTier: 'enterprise-protected' },
    }),
  })
  const spark = { profile: cfg.profiles.get('spark'), model: 'qwen4:35b-a3b' }
  const cloud = { profile: cfg.profiles.get('cloud'), model: 'google/gemini-2.5-flash' }
  const corp = { profile: cfg.profiles.get('corp'), model: 'corp-1' }

  assert.equal(spark.profile.securityTier, 'local-only')
  assert.equal(spark.profile.isLocal, true)
  assert.equal(cloud.profile.securityTier, 'standard')
  assert.equal(cloud.profile.isLocal, false)
  assert.equal(strictestSecurityTier('standard', 'enterprise-protected', 'local-only'), 'local-only')

  enforceSecurityTier(spark, 'local-only', 'planner')
  enforceSecurityTier(spark, 'enterprise-protected', 'planner')
  enforceSecurityTier(corp, 'enterprise-protected', 'planner')
  assert.throws(() => enforceSecurityTier(cloud, 'local-only', 'planner'), /local-only/)
  assert.throws(() => enforceSecurityTier(cloud, 'enterprise-protected', 'planner'), /enterprise-protected/)
})

test('ofs-loader parses x-orch.securityTier and rejects invalid values', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pr-tier-'))
  try {
    await mkdir(join(dir, 'workers', 'planner'), { recursive: true })
    await mkdir(join(dir, 'stages'), { recursive: true })
    await writeFile(join(dir, 'workers', 'planner', 'worker.md'), `---
workerRole: foreman
description: Planner
x-orch:
  securityTier: standard
---
Plan cleanly.
`)
    await writeFile(join(dir, 'stages', 'plan.md'), 'Draft plan.\n')
    await writeFile(join(dir, 'factory.yaml'), `schemaVersion: '0.2.0'
name: Tier Test
repositories: []
workerDefaults:
  model: auto
x-orch:
  defaultSecurityTier: standard
blueprint:
  worker: planner
  start: { to: plan }
  stages:
    plan:
      worker: planner
      prompt: { file: stages/plan.md }
      x-orch:
        securityTier: local-only
      to: end
`)
    const loaded = await loadFactory(dir)
    assert.equal(loaded.workers[0].securityTier, 'standard')
    assert.equal(loaded.blueprints[0].stages[0].securityTier, 'local-only')

    await writeFile(join(dir, 'workers', 'planner', 'worker.md'), `---
workerRole: foreman
description: Bad tier
x-orch:
  securityTier: ultra-secret
---
Bad.
`)
    await assert.rejects(() => loadFactory(dir), /invalid securityTier/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('server rejects HTTP 422 when a local-only stage targets a non-local provider', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pr-srv-tier-'))
  const dataDir = join(dir, 'data')
  const factoryDir = join(dir, 'factory')
  await mkdir(join(factoryDir, 'workers', 'planner'), { recursive: true })
  await mkdir(join(factoryDir, 'stages'), { recursive: true })
  await writeFile(join(factoryDir, 'workers', 'planner', 'worker.md'), `---
workerRole: foreman
description: Planner
---
Plan cleanly.
`)
  await writeFile(join(factoryDir, 'stages', 'plan.md'), 'Draft plan.\n')
  await writeFile(join(factoryDir, 'factory.yaml'), `schemaVersion: '0.2.0'
name: Local Only Guard
repositories: []
workerDefaults:
  model: auto
blueprint:
  worker: planner
  start: { to: plan }
  stages:
    plan:
      worker: planner
      prompt: { file: stages/plan.md }
      x-orch:
        securityTier: local-only
      to: end
`)

  const config = readConfig({
    BSF_HOST: '127.0.0.1',
    BSF_PORT: '0',
    BSF_DATA_DIR: dataDir,
    BSF_FACTORY_DIR: factoryDir,
    OPENROUTER_API_KEY: 'sk-test-123',
    BSF_PROVIDERS: JSON.stringify({
      cloud: { type: 'openai', baseUrl: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY', defaultModel: 'google/gemini-2.5-flash' },
    }),
    BSF_DEFAULT_PROVIDER: 'cloud',
  })
  const running = await startServer(config)
  try {
    const port = running.server.address().port
    const resp = await fetch(`http://127.0.0.1:${port}/api/v1/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Secret task', prompt: 'Should fail closed' }),
    })
    assert.equal(resp.status, 422)
    const body = await resp.json()
    assert.match(body.error, /local-only/)
  } finally {
    await running.close()
    await rm(dir, { recursive: true, force: true })
  }
})
