// `/v3/config` 是 WorkBuddy 的模型目录端点，形状不是 OpenAI 的 `/models`：
// 顶层 { code, msg, data: { agents, models } }，而 `agents[name=cli].models`
// 才是当前凭据被授权的模型 ID 列表，`data.models` 是全量描述。
//
// 因此必须求交集，不能把 data.models 全暴露出去——写死目录会在请求阶段被拒。
import { codeBuddyHeaders } from './upstream.js'

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
const LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const THINKING_LEVELS = ['off', ...LEVELS]
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
export const COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: true,
  maxTokensField: 'max_tokens',
  thinkingFormat: 'openai',
}

export const API = 'openai-completions'
export const BASE_URL = 'https://copilot.tencent.com/v2'
export const CONFIG_URL = 'https://copilot.tencent.com/v3/config'

/**
 * 网络不可用时的兜底目录。只在目录端点失败时使用；一旦拿到真实目录就以真实目录为准。
 * 条目格式：[id, 显示名, 上下文, 最大输出, 是否支持图片]。
 */
const FALLBACK = [
  ['hy3', 'Hy3', 192000, 64000, true],
  ['glm-5.2', 'GLM-5.2', 1000000, 48000, false],
  ['glm-5.1', 'GLM-5.1', 200000, 48000, false],
  ['glm-5v-turbo', 'GLM-5v-Turbo', 200000, 64000, true],
  ['minimax-m3-pay', 'MiniMax-M3', 512000, 128000, true],
  ['minimax-m2.7', 'MiniMax-M2.7', 200000, 48000, true],
  ['kimi-k3-2', 'Kimi-K3', 1000000, 32000, true],
  ['kimi-k2.7', 'Kimi-K2.7-Code', 256000, 32000, true],
  ['kimi-k2.6', 'Kimi-K2.6', 256000, 32000, true],
  ['deepseek-v4-pro', 'DeepSeek V4 Pro', 1000000, 50000, true],
  ['deepseek-v4-flash', 'DeepSeek V4 Flash', 1000000, 50000, true],
]

/** 一个 pi-ai 可用的模型描述。 */
export function model({ provider, id, name, contextWindow, maxTokens, images, reasoning = true, thinkingLevelMap, defaultReasoningEffort, thinkingFormat }) {
  return {
    id,
    name,
    api: API,
    provider,
    baseUrl: BASE_URL,
    reasoning,
    ...(reasoning ? { thinkingLevelMap: { off: null, ...(thinkingLevelMap ?? {}) } } : {}),
    ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    input: images ? ['text', 'image'] : ['text'],
    cost: { ...NO_COST },
    contextWindow,
    maxTokens,
    compat: { ...COMPAT, ...(thinkingFormat ? { thinkingFormat } : {}) },
  }
}

/** 兜底目录的模型列表。 */
export function fallbackModels(provider) {
  return FALLBACK.map(([id, name, contextWindow, maxTokens, images]) =>
    model({ provider, id, name, contextWindow, maxTokens, images }))
}

const firstPositive = (...values) => values.find((value) => Number.isSafeInteger(value) && value > 0)
const firstText = (...values) => values.find((value) => typeof value === 'string' && value.trim())?.trim()

/**
 * 把一个 `data.models[]` 条目转成该模型的推理能力。
 *
 * 实测：中国区当前**所有模型都是 onlyReasoning: true**——只能以思考模式工作，
 * 没有 off 档位，也不给 thinkingLevelMap。如果只写 `{ off: null }`，
 * pi-ai 会认为一个可用档位都没有，于是不发 `reasoning_effort`，
 * 思考预算不受控，输出被推理内容吃光（表现为「有回复但正文为空 / 本轮出错」）。
 *
 * 所以 onlyReasoning 必须补上默认档位：优先用服务端声明的 effort，
 * 否则用 high（服务端文档里思考模型的常规档）。
 */
function reasoningOf(raw, fallback) {
  const declares = raw.supportsReasoning ?? fallback?.reasoning ?? raw.onlyReasoning === true
  if (!declares) return { reasoning: false }

  const declared = raw.thinkingLevelMap && typeof raw.thinkingLevelMap === 'object' ? raw.thinkingLevelMap : undefined
  const onlyReasoning = raw.onlyReasoning === true
  const effort = LEVELS.includes(raw.reasoning?.effort) ? raw.reasoning.effort : undefined
  const thinkingFormat = typeof raw.thinkingFormat === 'string' ? raw.thinkingFormat : undefined

  if (declared) {
    const thinkingLevelMap = Object.fromEntries(THINKING_LEVELS.map((level) => [level,
      Object.hasOwn(declared, level) && (typeof declared[level] === 'string' || declared[level] === null) ? declared[level] : null]))
    return {
      reasoning: true,
      thinkingLevelMap,
      ...(effort && thinkingLevelMap[effort] !== null ? { defaultReasoningEffort: effort } : {}),
      ...(thinkingFormat ? { thinkingFormat } : {}),
    }
  }

  // 没有服务端映射：自己给一整套档位，值就用档位名（OpenAI 风格的 reasoning_effort）。
  // onlyReasoning 的模型不能提供 off，其余模型可以。
  const levels = onlyReasoning ? LEVELS : THINKING_LEVELS
  const thinkingLevelMap = Object.fromEntries(levels.map((level) => [level, level === 'off' ? null : level]))
  const defaultReasoningEffort = effort ?? (onlyReasoning ? 'high' : undefined)
  return {
    reasoning: true,
    thinkingLevelMap,
    ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    ...(thinkingFormat ? { thinkingFormat } : {}),
  }
}

/**
 * 按 `agents[cli].models` 过滤 `data.models`，保留服务端顺序。
 * @param {any} data - 响应里的 `data`
 * @param {string} provider - 路由 key
 */
export function modelsFromConfig(data, provider) {
  const agents = Array.isArray(data?.agents) ? data.agents : data?.agent?.agents
  const cli = Array.isArray(agents) ? agents.find((agent) => agent?.name === 'cli') : undefined
  const allowed = Array.isArray(cli?.models) ? cli.models : []
  const byId = new Map((Array.isArray(data?.models) ? data.models : []).map((entry) => [entry?.id, entry]))
  return allowed.flatMap((id) => {
    const raw = byId.get(id)
    if (!raw) return []
    const fallback = fallbackModels(provider).find((entry) => entry.id === id)
    const contextWindow = firstPositive(raw.maxInputTokens, raw.maxAllowedSize, fallback?.contextWindow)
    const maxTokens = firstPositive(raw.maxOutputTokens, fallback?.maxTokens)
    if (!contextWindow || !maxTokens) return []
    return [model({
      provider,
      id,
      name: firstText(raw.name, fallback?.name, id),
      contextWindow,
      maxTokens,
      images: raw.supportsImages === true || fallback?.input.includes('image') === true,
      ...reasoningOf(raw, fallback),
    })]
  })
}

async function readBounded(response) {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel()
    throw new Error('WorkBuddy 模型目录超过 4 MiB')
  }
  const text = await response.text()
  if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) throw new Error('WorkBuddy 模型目录超过 4 MiB')
  return text
}

/**
 * 拉一次真实目录。
 *
 * 目录请求不经过 pi-ai，所以认证头必须自己拼：
 *   - 令牌模式：authorization + 账号维度头（X-User-Id 等），少了账号头上游认不出是谁；
 *   - API Key 模式：authorization + x-api-key。
 * @param {{ credential: { value: string, kind: 'session'|'api-key', headers?: Record<string,string> },
 *           provider: string, fetchImpl?: typeof fetch, signal?: AbortSignal,
 *           headers?: Record<string, string> }} request
 *        headers 是调用方给的额外头（客户端指纹由 fetchCatalog 自己补）。
 * @returns {Promise<any[]>} 过滤后的模型列表
 */
export async function fetchCatalog({ credential, provider, fetchImpl = globalThis.fetch, signal, headers = {} }) {
  const auth = credential.kind === 'api-key'
    ? { authorization: `Bearer ${credential.value}`, 'x-api-key': credential.value }
    : { authorization: `Bearer ${credential.value}` }
  const response = await fetchImpl(CONFIG_URL, {
    headers: { ...codeBuddyHeaders(), accept: 'application/json', ...headers, ...auth },
    signal,
  })
  if (!response.ok) throw new Error(`WorkBuddy 模型目录返回 HTTP ${response.status}`)
  let body
  try {
    body = JSON.parse(await readBounded(response))
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('WorkBuddy 模型目录不是有效 JSON', { cause: error })
    throw error
  }
  if (body?.code !== 0) throw new Error(`WorkBuddy 模型目录错误：${body?.msg ?? body?.code}`)
  const models = modelsFromConfig(body.data, provider)
  if (models.length === 0) throw new Error('WorkBuddy 没有返回当前凭据可用的 CLI 模型')
  return models
}
