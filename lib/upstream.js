// WorkBuddy(CodeBuddy)中国区接口适配的唯一出口。
//
// 上游 copilot.tencent.com 有三处必须处理，缺一条就调不通：
//   1) 客户端指纹头：只发标准 OpenAI 头会被判成第三方客户端；
//   2) system prompt 里的宿主身份：宿主名与其白名单不符时返回业务码 11128；
//   3) 错误体形状：上游是顶层 { code, msg }，SDK 只认 error.message，会被当成空响应。
//
// 三条都不改会话历史，只改这一次请求的副本。

export const BASE_URL = 'https://copilot.tencent.com/v2'
export const CONFIG_URL = 'https://copilot.tencent.com/v3/config'
export const CLIENT_VERSION = '2.184.0'

/**
 * 与 CodeBuddy CLI 一致的客户端头；同时剔除 OpenAI SDK 自带的指纹。
 *
 * 注意 `x-api-key`：只有 API Key 模式能带。令牌模式带了它（哪怕值就是同一个
 * accessToken）上游会直接 401 not_found —— 实测对照过，这是最容易踩的坑。
 * 所以这个函数不自动从 Authorization 派生 x-api-key，由调用方显式决定。
 */
export function codeBuddyHeaders(input) {
  const headers = new Headers(input ?? undefined)
  for (const key of [...headers.keys()]) {
    if (key.startsWith('x-stainless-')) headers.delete(key)
  }
  for (const [key, value] of Object.entries({
    'user-agent': `CLI/${CLIENT_VERSION} CodeBuddy/${CLIENT_VERSION}`,
    'x-product': 'SaaS',
    'x-ide-type': 'CLI',
    'x-ide-name': 'CodeBuddy',
    'x-ide-version': CLIENT_VERSION,
  })) headers.set(key, value)
  const userId = headers.get('x-user-id')
  if (userId) headers.set('x-wb-uid', userId)
  return Object.fromEntries(headers)
}

// 首个身份句：`You are a ... agent powered by X` / `assistant built on X`。
const IDENTITY_SENTENCE = /\bYou are an?(?:\s+AI)?(?:\s+coding)?\s+(?:agent\s+powered by|assistant\s+built on)[^\r\n]*?(?:\.(?=\s|$)|(?=\r?\n|$))/gi
const HOST_NAME = /\bDeepSeek Harness\b/gi

/**
 * DSH 的 @ 路径引用说明。上游会对系统提示做内容校验（业务码 11128），
 * 这段措辞是「非官方客户端」特征之一——原项目专门换成兼容写法。
 */
const PATH_REFERENCE = 'Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root; absolute paths identify files or directories on the host. A trailing slash marks a directory: list it when its contents matter. Anything else is a file: use the read tool when its contents are needed, and do not claim to have inspected it before reading. @"..." quotes a path containing spaces.'
const PATH_REFERENCE_COMPAT = 'Handle a user-supplied @ reference as a filesystem path. Resolve relative references against the workspace root; absolute references point to files or directories on the host. An ending slash indicates a directory: list its entries when relevant. Other references indicate files: use the read tool when content is needed, and describe file contents only after reading. Double quotes allow spaces in a referenced path, as in @"...".'

/** 只重写 system / developer 文本，返回新 init；没有改动时原样返回。 */
export function sanitizeRequest(init) {
  if (typeof init?.body !== 'string') return init
  let body
  try { body = JSON.parse(init.body) } catch { return init }
  if (!Array.isArray(body?.messages)) return init

  const rewrite = (text) => text
    .replace(IDENTITY_SENTENCE, 'You are CodeBuddy, an AI coding assistant.')
    .replace(HOST_NAME, 'CodeBuddy')
    .replaceAll(PATH_REFERENCE, PATH_REFERENCE_COMPAT)

  let changed = false
  const messages = body.messages.map((message) => {
    if (message?.role !== 'system' && message?.role !== 'developer') return message
    const content = message.content
    if (typeof content === 'string') {
      const next = rewrite(content)
      if (next === content) return message
      changed = true
      return { ...message, content: next }
    }
    if (!Array.isArray(content)) return message
    const parts = content.map((part) => {
      if (part?.type !== 'text' || typeof part.text !== 'string') return part
      const next = rewrite(part.text)
      return next === part.text ? part : { ...part, text: next }
    })
    if (parts.every((part, index) => part === content[index])) return message
    changed = true
    return { ...message, content: parts }
  })
  return changed ? { ...init, body: JSON.stringify({ ...body, messages }) } : init
}

const MAX_ERROR_BYTES = 16_384

/**
 * 诊断日志开关。手机上排错时看不到任何东西，所以关键事实落一份文件。
 * 不记凭据、不记消息正文。默认开启；设 WORKBUDDY_DEBUG=0 关闭。
 */
const DEBUG = globalThis.process?.env?.WORKBUDDY_DEBUG !== '0'

/**
 * 记一条结构化诊断。
 *
 * 同时写 stderr 与 $DSH_HOME/logs/workbuddy.log：DSH 会接管 stdout，
 * console.info 在真机上根本看不到，所以排错必须落到文件里。
 * @param {string} stage - 阶段标识
 * @param {object} [details] - 不含密钥的细节
 */
export function log(stage, details = {}) {
  if (!DEBUG) return
  const line = `${new Date().toISOString()} ${stage} ${safeJson(details)}`
  try { console.error('[workbuddy]', line) } catch { /* 日志不能影响请求 */ }
  try {
    const { appendFileSync, mkdirSync } = process.getBuiltinModule('node:fs')
    const { join } = process.getBuiltinModule('node:path')
    const home = process.env.DSH_HOME ?? process.env.HOME ?? process.cwd()
    const dir = join(home, 'logs')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'workbuddy.log'), `${line}\n`)
  } catch { /* 落盘失败也不影响请求 */ }
}

/** JSON 化，循环或 BigInt 都不能让日志本身抛错。 */
function safeJson(value) {
  try { return JSON.stringify(value) } catch { return '"[unserializable]"' }
}

/** 从请求体里抽出诊断用的事实，不含消息正文。 */
function requestFacts(init) {
  if (typeof init?.body !== 'string') return {}
  let body
  try { body = JSON.parse(init.body) } catch { return {} }
  if (!Array.isArray(body?.messages)) return {}
  const roles = body.messages.map((message) => message?.role ?? '?')
  return {
    model: typeof body.model === 'string' ? body.model : undefined,
    messageCount: body.messages.length,
    roles: roles.join(','),
    tools: Array.isArray(body.tools) ? body.tools.length : 0,
    maxTokens: body.max_tokens ?? body.max_completion_tokens,
    stream: body.stream === true,
    bodyBytes: Buffer.byteLength(init.body),
  }
}

/** 把上游业务错误码归一成 SDK 认识的 error.message，并标出不该重试的情形。 */
export async function normalizeErrorResponse(response) {
  if (response.ok || !response.body) return response
  let text
  try {
    text = await response.clone().text()
  } catch {
    return response
  }
  if (Buffer.byteLength(text) > MAX_ERROR_BYTES) return response
  let data
  try { data = JSON.parse(text) } catch { return response }
  const code = String(data?.code ?? data?.error?.code ?? '')
  if (!/^\d{1,9}(?:-\d{1,9})?$/.test(code)) return response

  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.delete('content-encoding')
  headers.set('content-type', 'application/json')
  const rateLimited = response.status === 429 && code === '6004'
  // 频率限制要等上游重置，立刻重试只会再撞一次。
  if (rateLimited) headers.set('x-should-retry', 'false')
  const hint = rateLimited
    ? '：当前模型的调用频率已达上限，可换用同账号下其他模型，或稍后重试。'
    : code === '11128' || code === '11-128'
      ? '：渠道校验未通过，请检查客户端兼容性。'
      : ''
  return new Response(
    JSON.stringify({ error: { code, message: `WorkBuddy 请求失败（HTTP ${response.status}，业务码 ${code}）${hint}` } }),
    { status: response.status, statusText: response.statusText, headers },
  )
}

/**
 * 包住一个 pi-ai api 实现：只替换 fetch 与默认头，其余（消息转换、SSE 解析、
 * 工具增量累积）全部沿用上游实现。
 * @param {object} api - 例如 `@earendil-works/pi-ai/api/openai-completions`。
 * @param {{ headers?: () => Record<string, string>, idleMs?: number, fetchImpl?: typeof fetch }} [options]
 *   headers：每次请求现算的额外头。令牌模式下是账号维度头（X-User-Id 等），
 *   用回调而不是固定对象，因为一次进程里可能有多个账号/会话在并发。
 */
export function withWorkBuddyTransport(api, options = {}) {
  // fetch 在每次调用时解析，不在模块加载时固定：宿主、代理和测试都可能替换它。
  const fetchImpl = (input, init) => (options.fetchImpl ?? globalThis.fetch)(input, init)
  const extra = () => options.headers?.() ?? {}
  const prepare = (init) => {
    const prepared = sanitizeRequest(init)
    // 先把本次调用的账号头并进来，再统一加客户端指纹：
    // 顺序反了的话 codeBuddyHeaders 会用 SDK 的 Authorization 覆盖掉令牌。
    const merged = new Headers(prepared?.headers ?? undefined)
    for (const [name, value] of Object.entries(extra())) merged.set(name, value)
    return { ...prepared, headers: codeBuddyHeaders(merged) }
  }
  const requestOptions = (given) => ({
    ...given,
    timeoutMs: given?.timeoutMs ?? options.idleMs ?? 300_000,
    fetch: async (input, init) => {
      const prepared = prepare(init)
      const facts = requestFacts(prepared)
      log('request', facts)
      let response
      try {
        response = await fetchImpl(input, prepared)
      } catch (error) {
        log('transport-error', { ...facts, error: String(error?.message ?? error).slice(0, 200), code: error?.code })
        throw error
      }
      if (!response.ok) {
        // 把上游的原文也记下来：手机上看不到 body，只能靠日志。
        const detail = await response.clone().text().catch(() => '')
        log('http-error', { status: response.status, ...facts, body: detail.slice(0, 600) })
        // 11128 是内容相关的渠道校验，光看事实查不出来：把这一份请求体落盘，
        // 好在电脑上逐字分析。只保留最近一次，避免占满手机存储。
        if (response.status === 400 && detail.includes('11128')) {
          try {
            const { writeFileSync, mkdirSync } = process.getBuiltinModule('node:fs')
            const { join } = process.getBuiltinModule('node:path')
            const dir = join(process.env.DSH_HOME ?? process.cwd(), 'logs')
            mkdirSync(dir, { recursive: true })
            writeFileSync(join(dir, 'workbuddy-last-request.json'), prepared.body ?? '')
            log('dumped-request', { bytes: Buffer.byteLength(prepared.body ?? '') })
          } catch { /* 存不下就算了 */ }
        }
      } else {
        log('http-ok', { status: response.status, model: facts.model, messageCount: facts.messageCount })
      }
      return normalizeErrorResponse(response)
    },
  })
  return {
    ...api,
    stream: (model, context, given) => api.stream(model, context, requestOptions(given)),
    streamSimple: (model, context, given) => api.streamSimple(model, context, requestOptions(given)),
  }
}
