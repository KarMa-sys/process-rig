import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import { HttpError } from './threads.mjs'

const projectIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-_.]+$/g, '')
    .slice(0, 64)
}

async function resolveRootPaths(roots) {
  const resolved = []
  for (const root of roots ?? []) {
    try {
      resolved.push(await realpath(resolve(root)))
    } catch {
      resolved.push(resolve(root))
    }
  }
  return resolved
}

function isWithinRoots(targetReal, resolvedRoots) {
  return resolvedRoots.some((root) => targetReal === root || targetReal.startsWith(root + sep))
}

function inspectProject(id, dirPath, source) {
  return {
    id,
    name: basename(dirPath) || id,
    path: dirPath,
    source,
    isGit: existsSync(join(dirPath, '.git')),
    hasOrchToml: existsSync(join(dirPath, '.orch.toml')),
    hasBacklog: existsSync(join(dirPath, 'BACKLOG.md')),
  }
}

async function saveMap(filePath, map) {
  const tmp = filePath + '.tmp'
  const payload = JSON.stringify(Object.fromEntries([...map.entries()].sort(([a], [b]) => a.localeCompare(b))), null, 2) + '\n'
  await writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 })
  await rename(tmp, filePath)
}

export async function openProjects(config) {
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 })
  const storePath = join(config.dataDir, 'projects.json')
  const envIds = new Set(Object.keys(config.projects))
  const dynamic = new Map()
  const projectRoots = [...(config.projectRoots ?? [])]

  const raw = await readFile(storePath, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (raw) {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const resolvedRoots = await resolveRootPaths(projectRoots)
      for (const [id, dir] of Object.entries(parsed)) {
        if (!projectIdPattern.test(id) || typeof dir !== 'string' || !dir) continue
        if (envIds.has(id)) continue
        try {
          const real = await realpath(resolve(dir))
          const info = await stat(real)
          if (!info.isDirectory() || !isWithinRoots(real, resolvedRoots)) continue
          dynamic.set(id, real)
          config.projects[id] = real
        } catch {
          // Drop stale entries whose paths disappeared or escaped allowed roots.
        }
      }
    }
  }

  function list() {
    const entries = Object.entries(config.projects)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, dir]) => inspectProject(id, dir, envIds.has(id) ? 'env' : 'dynamic'))
    return { projects: entries, projectRoots }
  }

  async function attach(body = {}) {
    if (!projectRoots.length) {
      throw new HttpError(403, 'Configure BSF_PROJECT_ROOTS to attach repositories dynamically')
    }
    const rawPath = typeof body?.path === 'string' ? body.path.trim() : ''
    if (!rawPath) throw new HttpError(400, 'Repository path is required')
    let real
    try {
      real = await realpath(resolve(rawPath))
    } catch {
      throw new HttpError(422, 'Repository directory does not exist: ' + rawPath)
    }
    let info
    try {
      info = await stat(real)
    } catch {
      throw new HttpError(422, 'Repository directory is not accessible: ' + rawPath)
    }
    if (!info.isDirectory()) throw new HttpError(422, 'Repository path must be a directory')

    const resolvedRoots = await resolveRootPaths(projectRoots)
    if (!isWithinRoots(real, resolvedRoots)) {
      throw new HttpError(403, 'Repository path is outside allowed project roots')
    }

    const requestedId = typeof body?.id === 'string' && body.id.trim() ? body.id.trim() : slugify(basename(real))
    if (!projectIdPattern.test(requestedId)) {
      throw new HttpError(400, 'Invalid project ID (use 1-64 alphanumeric, dot, underscore, or hyphen characters)')
    }
    if (envIds.has(requestedId) && config.projects[requestedId] !== real) {
      throw new HttpError(409, 'Project ID is already managed by BSF_PROJECTS')
    }
    if (envIds.has(requestedId)) {
      return inspectProject(requestedId, real, 'env')
    }

    dynamic.set(requestedId, real)
    config.projects[requestedId] = real
    await saveMap(storePath, dynamic)
    return inspectProject(requestedId, real, 'dynamic')
  }

  async function detach(id) {
    if (envIds.has(id)) throw new HttpError(409, 'Cannot detach a project configured in BSF_PROJECTS')
    if (!Object.hasOwn(config.projects, id)) throw new HttpError(404, 'Project not found')
    dynamic.delete(id)
    delete config.projects[id]
    await saveMap(storePath, dynamic)
    return { detached: id }
  }

  return { list, attach, detach }
}
