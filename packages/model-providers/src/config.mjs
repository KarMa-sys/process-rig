import { createHash } from 'node:crypto'
import { isIP } from 'node:net'

export const SECURITY_TIERS = ['local-only', 'enterprise-protected', 'standard']
const TIER_RANK = { standard: 1, 'enterprise-protected': 2, 'local-only': 3 }

export function isLocalEndpoint(value) {
  let url
  try {
    url = new URL(String(value ?? ''))
  } catch {
    return false
  }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) return false
  const host = url.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.lan')) return true
  const ipType = isIP(host)
  if (ipType === 4) {
    const [a, b] = host.split('.').map(Number)
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 169 && b === 254)
  }
  if (ipType === 6) {
    return host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')
  }
  return false
}

export function strictestSecurityTier(...tiers) {
  let best = 'standard'
  for (const tier of tiers) {
    if (tier && Object.hasOwn(TIER_RANK, tier) && TIER_RANK[tier] > TIER_RANK[best]) best = tier
  }
  return best
}

export function enforceSecurityTier(selection, requiredTier = 'standard', subject = 'worker') {
  if (!selection?.profile) return
  const { profile } = selection
  const profileTier = profile.securityTier || (profile.isLocal ? 'local-only' : 'standard')
  if (profileTier === 'local-only' && !profile.isLocal) {
    throw new Error(`Provider '${profile.id}' is marked local-only but its endpoint is not local`)
  }
  if (requiredTier === 'local-only' && !(profile.isLocal && profileTier === 'local-only')) {
    throw new Error(`Security tier 'local-only' blocks ${subject} from routing to non-local provider '${profile.id}'`)
  }
  if (requiredTier === 'enterprise-protected' && !['local-only', 'enterprise-protected'].includes(profileTier)) {
    throw new Error(`Security tier 'enterprise-protected' blocks ${subject} from routing to provider '${profile.id}' (${profileTier})`)
  }
}

const types = {
  openai: { baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY' },
  'openai-responses': { baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY' },
  'chatgpt-plan': { baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'BSF_CHATGPT_PLAN_ACCESS_TOKEN' },
  anthropic: { baseUrl: 'https://api.anthropic.com/v1', apiKeyEnv: 'ANTHROPIC_API_KEY' },
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKeyEnv: 'GEMINI_API_KEY' },
}
export const providerId = /^[a-z][a-z0-9-]{0,39}$/
export const validModelId = (value) => typeof value === 'string' && value.length <= 240 && /^[^\s\x00-\x1f]+$/.test(value)
export function builtinCredentialTemplates() {
  return [
    ['builtin-openai', 'openai-responses', 'OpenAI', 'gpt-6.2-sol'],
    ['builtin-anthropic', 'anthropic', 'Anthropic', 'claude-sonnet-5-6'],
    ['builtin-gemini', 'gemini', 'Gemini', 'gemini-3.8-flash'],
  ].map(([id, type, label, defaultModel]) => ({
    id, type, label, defaultModel, models: [defaultModel], baseUrl: types[type].baseUrl, maxOutputTokens: 16_384,
  }))
}
const legacyRoles = { plumb: 'astra', rivet: 'sol', folio: 'luna' }
const fingerprint = (profile) => createHash('sha256').update(JSON.stringify([profile.type, profile.baseUrl])).digest('hex')

function endpoint(value) {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Model base URL must be HTTP(S) without credentials, query, or fragment')
  }
  return url.href.replace(/\/+$/, '')
}

export function readModels(env) {
  const raw = JSON.parse(env.BSF_PROVIDERS || '{}')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 24) {
    throw new Error('BSF_PROVIDERS must be a JSON object with up to 24 profiles')
  }
  const profiles = new Map()
  for (const [id, input] of Object.entries(raw)) {
    if (!providerId.test(id) || !input || typeof input !== 'object' || Array.isArray(input) || !Object.hasOwn(types, input.type)) {
      throw new Error('Invalid model provider profile ID or type')
    }
    const defaults = types[input.type]
    const baseUrl = endpoint(input.baseUrl ?? defaults.baseUrl)
    if (input.type === 'chatgpt-plan' && baseUrl !== defaults.baseUrl) {
      throw new Error('ChatGPT plan connections must use the official OpenAI Responses endpoint')
    }
    const keyEnv = input.apiKeyEnv ?? (baseUrl === defaults.baseUrl ? defaults.apiKeyEnv : undefined)
    if (keyEnv !== undefined && (typeof keyEnv !== 'string' || !/^[A-Z_][A-Z0-9_]{0,79}$/.test(keyEnv))) {
      throw new Error('Invalid credential environment variable in model provider ' + id)
    }
    const models = input.models ?? []
    if (!Array.isArray(models) || models.length > 500 || models.some((model) => !validModelId(model)) ||
      (input.defaultModel !== undefined && !validModelId(input.defaultModel))) {
      throw new Error('Invalid model IDs in provider ' + id)
    }
    if (input.label !== undefined && (typeof input.label !== 'string' || !input.label.trim() || input.label.length > 80)) {
      throw new Error('Invalid label for model provider ' + id)
    }
    const maxOutputTokens = input.maxOutputTokens ?? 4096
    if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 256 || maxOutputTokens > 131072) {
      throw new Error('Invalid maxOutputTokens for model provider ' + id)
    }
    if (input.tokenField !== undefined && (input.type !== 'openai' || !['max_tokens', 'max_completion_tokens'].includes(input.tokenField))) {
      throw new Error('Invalid tokenField for model provider ' + id)
    }
    const tokenField = input.tokenField ?? (baseUrl === types.openai.baseUrl ? 'max_completion_tokens' : 'max_tokens')
    const apiKey = keyEnv && env[keyEnv]
    if (apiKey && [...models, input.defaultModel].some((model) => model?.includes(apiKey))) {
      throw new Error('A model ID cannot contain a provider credential')
    }
    const isLocal = isLocalEndpoint(baseUrl)
    const securityTier = input.securityTier ?? (isLocal ? 'local-only' : 'standard')
    if (!SECURITY_TIERS.includes(securityTier)) {
      throw new Error('Invalid securityTier for model provider ' + id)
    }
    if (securityTier === 'local-only' && !isLocal) {
      throw new Error(`Provider '${id}' is marked local-only but baseUrl is not a local endpoint`)
    }
    profiles.set(id, {
      id, type: input.type, label: input.label?.trim() ?? id, baseUrl, apiKey,
      configured: !keyEnv || Boolean(env[keyEnv]), models: [...new Set([...(input.defaultModel ? [input.defaultModel] : []), ...models])],
      defaultModel: input.defaultModel, maxOutputTokens, tokenField, isLocal, securityTier,
    })
  }
  if (env.BSF_MODEL_BASE_URL) {
    if (profiles.has('legacy')) throw new Error('The legacy model profile ID is reserved while BSF_MODEL_BASE_URL is set')
    const legacyUrl = endpoint(env.BSF_MODEL_BASE_URL)
    const legacyLocal = isLocalEndpoint(legacyUrl)
    profiles.set('legacy', { id: 'legacy', type: 'openai', label: 'Legacy endpoint', baseUrl: legacyUrl,
      apiKey: env.BSF_MODEL_API_KEY, configured: true, models: [], maxOutputTokens: 4096, tokenField: 'max_tokens',
      isLocal: legacyLocal, securityTier: legacyLocal ? 'local-only' : 'standard' })
  }
  const defaultProvider = env.BSF_DEFAULT_PROVIDER || (profiles.has('legacy') ? 'legacy' : profiles.keys().next().value)
  if (defaultProvider && !profiles.has(defaultProvider)) throw new Error('Unknown BSF_DEFAULT_PROVIDER')
  const roleSettings = (prefix) => Object.fromEntries(Object.entries(legacyRoles).flatMap(([role, legacy]) => {
    const legacyValue = env[prefix + legacy.toUpperCase()]
    return [[role, env[prefix + role.toUpperCase()] || legacyValue], [legacy, legacyValue]]
  }))
  const roleModels = roleSettings('BSF_MODEL_')
  const roleProviders = roleSettings('BSF_PROVIDER_')
  for (const role of Object.keys(roleModels)) {
    if (roleProviders[role] && !profiles.has(roleProviders[role])) throw new Error('Unknown provider configured for ' + role)
    if (roleModels[role] && !validModelId(roleModels[role])) throw new Error('Invalid role model configured for ' + role)
  }
  return profiles.size ? { profiles, roleModels, roleProviders, defaultProvider } : null
}

function qualified(value, profiles) {
  if (typeof value !== 'string') return null
  const separator = value.indexOf(':')
  if (separator < 1) return null
  const provider = value.slice(0, separator)
  return profiles.has(provider) ? { provider, model: value.slice(separator + 1) } : null
}

export function resolveModel(config, worker, pinned) {
  if (!config || !worker) return null
  const { profiles } = config
  const explicit = qualified(worker.model, profiles) || (worker.provider
    ? { provider: worker.provider, model: worker.model === 'auto' ? undefined : worker.model } : null)
  const fromRole = config.roleModels[worker.id]
  const selection = pinned ?? explicit ?? qualified(fromRole, profiles) ?? {
    provider: config.roleProviders[worker.id] || config.defaultProvider,
    model: fromRole || (worker.model === 'auto' ? undefined : worker.model),
  }
  const profile = profiles.get(selection.provider)
  if (!profile) throw new Error('Unknown model provider for ' + worker.name + ': ' + selection.provider)
  const model = selection.model && selection.model !== 'auto' ? selection.model : profile.defaultModel
  if (!validModelId(model)) return null
  if ([...profiles.values()].some(({ apiKey }) => apiKey && model.includes(apiKey))) {
    throw new Error('A model ID cannot contain a provider credential')
  }
  if (pinned?.endpoint && pinned.endpoint !== fingerprint(profile)) {
    throw new Error('The pinned model endpoint changed for ' + worker.name + '. Restore it or start a new thread.')
  }
  return { profile, model }
}

export function pinModel({ profile, model }) {
  return { provider: profile.id, model, endpoint: fingerprint(profile) }
}

export function safeCatalog(config, models) {
  const keys = [...(config?.profiles.values() ?? [])].map(({ apiKey }) => apiKey).filter(Boolean)
  return models.filter((model) => !keys.some((key) => model.includes(key)))
}

export function publicProviders(config) {
  return {
    defaultProvider: config?.defaultProvider ?? null,
    providers: [...(config?.profiles.values() ?? [])].map((profile) => ({
      id: profile.id, label: profile.label, type: profile.type, configured: profile.configured, discovery: profile.configured,
      securityTier: profile.securityTier ?? (profile.isLocal ? 'local-only' : 'standard'),
      isLocal: Boolean(profile.isLocal),
      models: safeCatalog(config, profile.models),
      defaultModel: profile.defaultModel && safeCatalog(config, [profile.defaultModel])[0],
    })),
  }
}
