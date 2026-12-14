// WorkBuddy 中国区 → DSH Provider。
//
// 调用链只有一条：
//   ctx.llm（路由表）
//     └─ PiAiAdapter（复用 pi-ai 适配器：消息转换、SSE 解析、工具增量累积都不用自己写）
//          └─ provider workbuddy-cn（api: openai-completions）
//               └─ withWorkBuddyTransport：换客户端指纹头、改 system prompt 身份、归一错误码
//                    └─ POST https://copilot.tencent.com/v2/chat/completions
//
// 两条凭据路径：
//   1) 账号令牌登录（主要）：免费版账号也能用，面板上「账号登录」走浏览器授权；
//      accessToken 约 2 小时过期，靠 refreshToken 自动续。
//   2) API Key（备选）：需要付费版才能生成，长期有效。
// 每次请求都把账号维度头（X-User-Id 等）带上，上游才知道是谁在调用。
import { AsyncLocalStorage } from 'node:async_hooks'
import { credentialRef, isCredentialRefName, parseCredentialKey } from '@deepseek-ai/dsh-credentials'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { assertUsableApiKey, LlmError, resolveImageAttachmentAccess, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { InMemoryCredentialStore, createProvider } from '@earendil-works/pi-ai'
import * as openAICompletionsApi from '@earendil-works/pi-ai/api/openai-completions'
import * as auth from './auth.js'
import { DEFAULT_KEY_REF, LEGACY_KEY_REF, Config, PROVIDER, readConfig } from './config.js'
import { BASE_URL, fallbackModels, fetchCatalog } from './models.js'
import { fetchQuota } from './credits.js'
import { log, withWorkBuddyTransport } from './upstream.js'
import { installNative } from './native.js'

export { Config, PROVIDER }
export const DISPLAY_NAME = 'WorkBuddy 中国区'
export const name = 'llm-workbuddy'
// 顶层只声明 llm：把 dshGo 写在这里会让没有桥接的主机整个插件起不来。
export const inject = ['llm']

const STREAM_IDLE_TIMEOUT_MS = 300_000
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

// 手搓 profile 绕过了官方 resolveProfiles 的默认值填充：缺前两项时请求版本的目标宽高会
// 算成 NaN，附件服务抛 INVALID_ATTACHMENT_REF。值复刻 dsh-llm-pi-ai 的默认常量（包根未导出）。
const IMAGE_BUDGET = {
  requestImagePixelBudget: 2048 * 2048,
  requestImageMaxBytes: 1024 * 1024,
  maxRequestImageBytes: 20 * 1024 * 1024,
  maxRequestImages: 50,
  imageOffloadCountQuantum: 10,
}

// 每次请求自己的账号维度头：resolveApiKey 写入，fetch 读取。用 ALS 而不是全局变量，
// 并发调用（主对话 + 子代理）才不会串号。
const callContext = new AsyncLocalStorage()

const workBuddyApi = withWorkBuddyTransport(openAICompletionsApi, {
  headers: () => callContext.getStore()?.headers ?? {},
  idleMs: STREAM_IDLE_TIMEOUT_MS,
})

/** 把设置里的模型覆盖应用到目录条目上；空列表表示沿用目录。 */
export function withOverrides(models, entries) {
  if (!Array.isArray(entries) || entries.length === 0) return models
  const byId = new Map(models.map((model) => [model.id, model]))
  return entries.map((entry) => {
    const base = byId.get(entry.id)
    return {
      ...base,
      id: entry.id,
      name: entry.name ?? base?.name ?? entry.id,
      api: 'openai-completions',
      provider: PROVIDER,
      baseUrl: BASE_URL,
      contextWindow: entry.contextWindow ?? base?.contextWindow ?? 262144,
      maxTokens: entry.maxTokens ?? base?.maxTokens ?? 32768,
      input: Array.isArray(entry.input) && entry.input.length > 0 ? [...entry.input] : (base?.input ?? ['text']),
      cost: base?.cost ?? { ...NO_COST },
      compat: base?.compat,
      reasoning: base?.reasoning ?? false,
      ...(base?.thinkingLevelMap ? { thinkingLevelMap: base.thinkingLevelMap } : {}),
      ...(base?.defaultReasoningEffort ? { defaultReasoningEffort: base.defaultReasoningEffort } : {}),
    }
  })
}

/** 把错误压成一行能显示在面板上的文字。 */
export function brief(error) {
  const text = error instanceof Error ? error.message : String(error ?? '')
  return text.length > 300 ? `${text.slice(0, 300)}…` : text
}

export function apply(ctx, config) {
  const settings = () => readConfig(config)

  /**
   * 原生面板读的状态。
   * mode: 'session' 账号登录 | 'api-key' API Key | 'none' 都没配
   */
  const state = {
    models: [],
    catalog: 'unavailable',
    configured: false,
    mode: 'none',
    account: undefined,
    pending: false,
    keyRef: DEFAULT_KEY_REF,
    error: undefined,
    loaded: false,
    quota: undefined,
  }
  const listeners = new Set()
  const snapshotOf = () => ({
    models: state.models,
    catalog: state.catalog,
    configured: state.configured,
    mode: state.mode,
    account: state.account,
    pending: state.pending,
    keyRef: state.keyRef,
    error: state.error,
    quota: state.quota,
  })
  const announce = () => {
    const snapshot = snapshotOf()
    for (const listener of listeners) listener(snapshot)
  }

  /**
   * 凭据服务。用 ctx.get 延迟取：cordis 的 inject 回调拿到的 host 携带了依赖，
   * 但启动早期外层 ctx 上还没有这个服务。这里优先用注入到的 host。
   */
  let hostCtx
  const credentialStore = () => (hostCtx ?? ctx).get('credentials')

  /** 登录态固定存在这个凭据名下，不跟 apiKeyRef 走。 */
  const SESSION_REF = 'WORKBUDDY_LOGIN_SESSION'
  /**
   * 登录态也存一份到 records（grant 记录）。
   *
   * 为什么要有这条路：dsh-go 的引擎对 `dsh-credentials-local` 打了两个补丁
   * （credentials-decimal-refs、credentials-disposal），`refs` 节的写入在手机上
   * 曾出现 `Expected YAML collection at refs`。records 走的是另一条渲染路径
   * （整块替换），不受 refs 结构影响，所以优先用它，refs 只作为兼容回落。
   */
  const SESSION_RECORD = 'workbuddy-cn/login-session'

  /** 从 records 读登录态（需要 credentialKey，非所有实现都有）。 */
  const readSessionRecord = async (store) => {
    if (typeof store?.readRecord !== 'function') return undefined
    try {
      const key = parseCredentialKey(SESSION_RECORD)
      const record = await store.readRecord(key)
      if (record?.kind !== 'grant' || !record.payload) return undefined
      const { payload } = record
      if (typeof payload?.serialized !== 'string') return undefined
      return auth.parseSession(payload.serialized)
    } catch (error) {
      // 记录不存在是正常情况；格式坏了才值得提示。
      if (!/not.?found|absent|missing/i.test(String(error?.message))) state.error = brief(error)
      return undefined
    }
  }

  /** 写登录态到 records；失败时抛错，由调用方决定是否回落到 refs。 */
  const writeSessionRecord = async (store, session) => {
    if (typeof store?.modifyRecord !== 'function') throw new Error('这台主机不支持记录式凭据')
    await store.modifyRecord(parseCredentialKey(SESSION_RECORD), async () => ({
      kind: 'grant',
      payload: { version: 1, serialized: auth.serializeSession(session) },
    }))
  }

  /** 读已保存的登录态：records 优先，其次 refs，再兼容原插件的账号列表。 */
  const readSession = async () => {
    const store = credentialStore()
    log('read-session-start', { hasStore: store !== undefined, hasResolve: typeof store?.resolve === 'function', hasReadRecord: typeof store?.readRecord === 'function' })

    const fromRecord = await readSessionRecord(store)
    if (fromRecord) {
      log('read-session-record', { found: true })
      return fromRecord
    }

    const ref = credentialRef(SESSION_REF)
    let value
    try {
      value = (await store?.resolve(ref))?.value
      log('read-session-ref', { ref: ref.valueOf(), found: value !== undefined })
    } catch (error) {
      log('read-session-ref-error', { ref: ref.valueOf(), error: brief(error) })
    }
    if (!value) {
      try { value = launchEnvironmentOf(hostCtx ?? ctx).get(ref)?.value } catch { /* 没有环境快照 */ }
    }
    if (!value) {
      // 退一步找原插件存的多账号列表：只有 session 名对不上时才走这里。
      const legacy = credentialRef('WORKBUDDY_LOGIN_SESSIONS')
      try {
        const hit = (await store?.resolve(legacy))?.value ?? launchEnvironmentOf(hostCtx ?? ctx).get(legacy)?.value
        log('read-session-legacy', { found: hit !== undefined, length: hit?.length })
        if (hit) value = hit
      } catch (error) {
        log('read-session-legacy-error', { error: brief(error) })
      }
    }
    if (!value) return undefined
    try {
      return auth.parseSession(value)
    } catch (error) {
      state.error = brief(error)
      return undefined
    }
  }

  const writeSession = async (session) => {
    const store = credentialStore()
    if (!store) throw new LlmError(`${name}: 这台主机没有凭据服务，无法保存登录态`, 'MISSING_CREDENTIAL')

    // records 优先；它不碰 refs 的 YAML 结构，在 dsh-go 上更稳。
    let saved = false
    let recordError
    try {
      await writeSessionRecord(store, session)
      saved = true
    } catch (error) {
      recordError = error
    }
    if (!saved) {
      // 回落到 refs；两条都失败就把两条的原因都说清楚。
      try {
        await store.set(credentialRef(SESSION_REF), auth.serializeSession(session))
        saved = true
      } catch (error) {
        throw new LlmError(
          `${name}: 登录成功但保存凭据失败：${brief(error)}（记录式也失败：${brief(recordError)}）`,
          'MISSING_CREDENTIAL',
          { cause: error },
        )
      }
    }

    state.account = session.account
    state.mode = 'session'
    state.configured = true
    state.error = undefined
    // 新凭据立刻生效，别让缓存拖 30 秒。
    forgetCredential()
  }

  /** 读 API Key：先按配置的引用名，再回溯旧名。 */
  const readKey = async () => {
    const store = credentialStore()
    const ref = settings().keyRef
    for (const candidate of [ref, credentialRef(LEGACY_KEY_REF)]) {
      const hit = (await store?.resolve(candidate))?.value ?? launchEnvironmentOf(hostCtx ?? ctx).get(candidate)?.value
      if (hit) return { value: hit, ref: candidate }
    }
    return undefined
  }

  /**
   * 解析本次请求要用的凭据：登录态优先（免费版也能用），其次 API Key。
   *
   * 结果在很短时间内复用：一次模型调用里 adapter 会反复问凭据（listModels、
   * resolveApiKey、集合构建…），每次都读凭据文件既慢又会刷屏日志。
   * 只在没有缓存或缓存过期（30 秒）时真正读盘；登录/退出/续期后清空缓存。
   * @returns {Promise<{ kind: 'session'|'api-key', value: string, headers: Record<string,string> }>}
   */
  let credentialCache
  const forgetCredential = () => { credentialCache = undefined }

  const credential = async (options = {}) => {
    const now = Date.now()
    if (credentialCache && now - credentialCache.at < 30_000) {
      if (credentialCache.value === undefined && options.throwIfMissing === false) return undefined
      if (credentialCache.value !== undefined) return credentialCache.value
    }
    const resolved = await resolveCredential(options)
    credentialCache = { at: now, value: resolved }
    return resolved
  }

  const resolveCredential = async (options) => {
    const session = await readSession()
    if (session) {
      let current = session
      if (auth.needsRefresh(current)) {
        try {
          current = await auth.refresh(current)
          await writeSession(current)
        } catch (error) {
          // 续期失败但 accessToken 还没真过期，就先用旧的。
          if (auth.needsRefresh(current)) {
            state.error = `${brief(error)}；请重新登录`
            if (options.throwIfMissing !== false) {
              throw new LlmError(`${name}: ${state.error}`, 'MISSING_CREDENTIAL', { cause: error })
            }
            return undefined
          }
        }
      }
      state.account = current.account
      state.mode = 'session'
      return {
        kind: 'session',
        value: assertUsableApiKey(current.auth.accessToken, name, 'WorkBuddy 登录令牌'),
        headers: auth.accountHeaders(current),
      }
    }

    const key = await readKey()
    if (key) {
      state.mode = 'api-key'
      return {
        kind: 'api-key',
        value: assertUsableApiKey(key.value, name, key.ref),
        headers: { 'x-api-key': assertUsableApiKey(key.value, name, key.ref) },
      }
    }

    state.mode = 'none'
    if (options.throwIfMissing === false) return undefined
    throw new LlmError(
      `${name}: 还没有登录，也没有 API Key。打开插件面板点「账号登录」（免费版也能用）。`,
      'MISSING_CREDENTIAL',
    )
  }

  /**
   * 面板：账号登录。
   *
   * 关键约束：`link`（打开浏览器）**不能放在延后效果里** —— 桥接的
   * DEFERRED_TYPES 只有 insert/copy/toast/patch，放了会被静默丢弃，表现就是
   * 「点击没反应」。所以必须在 3 秒窗口内直接返回 link：
   *   1) 先创建登录会话，拿到授权地址（一次很快的 POST）；
   *   2) 立刻返回 link；
   *   3) 轮询换令牌交给后台任务。
   */
  const startLogin = async () => {
    if (state.pending) throw new Error('正在等待授权完成，请回到浏览器')
    const controller = new AbortController()
    const flow = auth.login({ signal: controller.signal })

    // 先等授权地址：login() 发起后很快就能拿到，远在 3 秒窗口内。
    const url = await flow.authUrl
    state.pending = true
    state.error = undefined
    announce()

    void flow.session
      .then(async (session) => {
        await writeSession(session)
        await refreshCatalog({ force: true }).catch((error) => { state.error = brief(error) })
        await refreshQuota().catch((error) => { log('quota-refresh-failed', { error: brief(error) }) })
        republish()
        // 登录完成后主动弹一次 toast：用户这时多半已经切回 App，需要确认结果。
        for (const sink of state.toasts ?? []) {
          sink({ type: 'toast', text: `登录成功：${session.account?.displayName ?? 'WorkBuddy'}` })
        }
      })
      .catch((error) => { state.error = brief(error) })
      .finally(() => {
        state.pending = false
        announce()
      })
    return url
  }

  const logout = async () => {
    const store = credentialStore()
    // 两条存储路径都要清：records 是主路径，refs 是兼容回落。
    if (typeof store?.deleteRecord === 'function') {
      try { await store.deleteRecord(parseCredentialKey(SESSION_RECORD)) } catch { /* 不存在就算了 */ }
    }
    await store?.unset?.(credentialRef(SESSION_REF))
    state.account = undefined
    state.mode = 'none'
    state.configured = false
    state.models = []
    state.error = undefined
    state.quota = undefined
    quotaBaseline = undefined
    quotaUsed = undefined
    clearTimeout(quotaTimer)
    forgetCredential()
    announce()
  }

  // 目录缓存：按凭据种类缓存，换账号/换 Key 立即失效。
  let remoteModels
  let remoteTag
  let refreshing

  /**
   * 重新计算并广播状态。
   *
   * 装在 provider 一侧（那里才有 piProvider 的模型表），但登录流程在
   * provider 之外，所以通过 state.republish 暴露出去；没装载时退化成只广播当前快照。
   */
  const republish = () => {
    if (typeof state.republish === 'function') state.republish()
    else announce()
  }

  const refreshCatalog = async (options = {}) => {
    const current = await credential()
    const tag = current.kind === 'session' ? `session:${state.account?.userId ?? '?'}` : `key:${settings().keyRef}`
    if (!options.force && remoteModels !== undefined && remoteTag === tag) return remoteModels
    if (refreshing?.tag === tag) return refreshing.promise
    const promise = fetchCatalog({
      credential: current,
      provider: PROVIDER,
      signal: options.signal,
      // 账号维度头由调用方传入；认证头由 fetchCatalog 按 kind 自己拼。
      headers: current.headers,
    })
      .then((next) => {
        remoteModels = next
        remoteTag = tag
        state.error = undefined
        return next
      })
      .finally(() => { refreshing = undefined })
    refreshing = { tag, promise }
    return promise
  }

  // 积分只有账号登录能查：API Key 没有 billing 权限。
  // 计费落库比请求结束晚，所以按这几个间隔重试；试完仍无增量才显示「计费中」。
  const QUOTA_WAITS_MS = [2_500, 6_000, 12_000]
  let quotaUsed
  let quotaBaseline
  let quotaAttempt = 0
  let quotaTimer
  ctx.effect(() => () => clearTimeout(quotaTimer), `${name}: 积分刷新定时器`)

  const scheduleQuota = () => {
    clearTimeout(quotaTimer)
    quotaTimer = setTimeout(() => {
      quotaTimer = undefined
      void refreshQuota().catch((error) => { log('quota-refresh-failed', { error: brief(error) }) })
    }, QUOTA_WAITS_MS[Math.min(quotaAttempt, QUOTA_WAITS_MS.length - 1)])
    quotaTimer.unref?.()
  }

  const refreshQuota = async (options = {}) => {
    const hit = await credential({ throwIfMissing: false })
    if (hit?.kind !== 'session') {
      state.quota = undefined
      announce()
      return undefined
    }
    const session = await readSession()
    if (!session) return undefined
    const baseline = quotaBaseline
    const quota = await fetchQuota(session, { signal: options.signal })
    // 本次消耗＝今日累计的增量。两个数都来自同一服务端聚合，所以不受本机与服务端
    // 时钟/时区差影响——之前拿记录时间和本机 Date.now() 比大小，永远匹配不上。
    let last = state.quota?.last
    let billing = state.quota?.billing === true
    if (Number.isFinite(quota.used)) {
      if (baseline !== undefined) {
        const delta = Number((quota.used - baseline).toFixed(2))
        if (delta > 0) {
          last = delta
          billing = false
          quotaBaseline = undefined
        } else if (delta < 0) {
          // 跨零点：今日累计被重置，没法归因，保留上次的值而不是显示负数。
          billing = false
          quotaBaseline = undefined
          log('quota-day-rollover', { baseline, used: quota.used })
        } else {
          billing = true
          if (quotaAttempt < QUOTA_WAITS_MS.length - 1) {
            quotaAttempt += 1
            scheduleQuota()
          }
        }
        log('quota-turn', { baseline, used: quota.used, delta, attempt: quotaAttempt, billing })
      }
      quotaUsed = quota.used
    }
    state.quota = {
      credits: quota.credits,
      unlimited: quota.unlimited === true,
      expiresAt: quota.expiresAt,
      used: quota.used,
      last,
      billing,
      error: quota.creditError ?? quota.usageError,
    }
    log('quota', { credits: state.quota.credits, used: state.quota.used, last: state.quota.last, billing: state.quota.billing })
    announce()
    return state.quota
  }

  /** 一次请求成功结束：钉住本轮基线，稍后合并成一次刷新（子代理会连着来好几条）。 */
  const noteRequest = () => {
    if (state.mode !== 'session') return
    // 一轮里后续调用不要覆盖基线，否则先结算的那部分会被漏掉。
    if (quotaBaseline === undefined) quotaBaseline = quotaUsed
    quotaAttempt = 0
    scheduleQuota()
  }

  installNative(ctx, {
    status: snapshotOf,
    login: startLogin,
    logout,
    reload: async (signal) => {
      if (!state.loaded) throw new Error('WorkBuddy 提供方尚未装载')
      return state.reload({ signal, force: true })
    },
    onStatusChange: (listener) => { listeners.add(listener) },
  })

  // credentials 可能比本插件晚就绪：写进 inject 依赖，保证回调在它可用之后才跑。
  // 否则首轮读凭据拿到的永远是 undefined（真机上表现为「未登录」，但面板却显示已登录）。
  ctx.inject(['llm', 'credentials'], (host) => {
    // 从这里开始，所有凭据读写都走注入到的上下文（它保证 credentials 已就绪）。
    hostCtx = host
    const authContext = {
      async env(key) {
        if (isCredentialRefName(key)) {
          const hit = await host.get('credentials')?.resolve(credentialRef(key))
          if (hit !== undefined) return hit.value
        }
        return launchEnvironmentOf(host).get(key)?.value
      },
      async fileExists() { return false },
    }

    const catalog = () => withOverrides(remoteModels ?? fallbackModels(PROVIDER), settings().models)

    const profile = () => {
      const configured = settings().models
      return {
        provider: PROVIDER,
        displayName: DISPLAY_NAME,
        apiKeyEnv: settings().keyRef,
        headers: {},
        modelErrors: new Map(),
        configuredMaxTokens: new Map(configured.flatMap((entry) =>
          Number.isSafeInteger(entry.maxTokens) && entry.maxTokens > 0 ? [[entry.id, entry.maxTokens]] : [])),
        streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
        ...IMAGE_BUDGET,
        // 注意：这里不能写死 `reasoning: 'high'`。profile.reasoning 会应用到该路由
        // 的每个模型上，遇到不支持思考的模型时适配器直接报
        // UNSUPPORTED_REASONING_EFFORT。档位改由每个模型的 thinkingLevelMap
        // 声明（见 models.js 的 reasoningOf），只有声明了档位的模型才收得到。
        retryPolicy: resolveRetryPolicy(undefined, `${name}: provider "${PROVIDER}" retryPolicy`),
        piProvider: createProvider({
          id: PROVIDER,
          name: DISPLAY_NAME,
          baseUrl: BASE_URL,
          models: catalog(),
          api: workBuddyApi,
          // pi-ai 集合会读 provider.auth.apiKey；这里把同一个值交回去，否则直接
          // "Provider is not configured"。真正的头由 withWorkBuddyTransport 换成账号维度头。
          auth: {
            apiKey: {
              name: `${DISPLAY_NAME} 凭据`,
              resolve: async () => {
                const hit = await credential({ throwIfMissing: false })
                return hit ? { auth: { apiKey: hit.value } } : undefined
              },
            },
          },
        }),
      }
    }

    let snapshot = new Map([[PROVIDER, profile()]])
    const publish = () => {
      snapshot = new Map([[PROVIDER, profile()]])
      state.models = state.configured
        ? snapshot.get(PROVIDER).piProvider.getModels().map((model) => ({
          id: model.id,
          name: model.name,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          images: model.input?.includes('image') === true,
          reasoning: model.reasoning === true,
        }))
        : []
      state.catalog = state.configured ? (remoteModels === undefined ? 'fallback' : 'remote') : 'unavailable'
      state.keyRef = settings().apiKeyRef
      announce()
    }
    // 登录流程在 provider 之外，通过这个入口请求重算状态。
    state.republish = publish

    const adapter = new PiAiAdapter({
      profiles: () => snapshot,
      // 这里只把 Key 交出去；账号维度头要在真正发请求的那段 async 链里才有效，
      // 见下面 adapter.stream / prepareCall 的包装（enterWith 在 prepare 阶段设置，
      // 到迭代流时上下文已经断了）。
      resolveApiKey: async () => (await credential()).value,
      auth: { credentials: new InMemoryCredentialStore(), authContext },
      // 图片输入必须交出附件服务：适配器拿不到它就在发请求前直接抛 UNSUPPORTED_CONTENT，
      // 表现为「本轮出错了」且日志里没有任何 request。懒取而不是写进 inject，
      // 免得没有附件服务的宿主（headless / ACP）连纯文本聊天都起不来。
      resolveAttachments: () => (hostCtx ?? ctx).get('attachments'),
      resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(
        attachments,
        (hostPath) => (hostCtx ?? ctx).get('fs')?.processPathFromHostPath(hostPath),
        ref,
      ),
    })

    /**
     * 把一次模型调用包在它自己的 ALS 上下文里：账号头必须在 fetch 现场读到，
     * 而 fetch 发生在流迭代期间，比 prepare 更晚。
     */
    const scoped = (run) => async function* (options) {
      const hit = await credential()
      const store = { headers: hit.headers }
      yield* callContext.run(store, () => {
        const iterator = run(options)[Symbol.asyncIterator]()
        return {
          [Symbol.asyncIterator]() { return this },
          // 每次 next 都要重新进上下文：迭代器在 await 处会丢掉 ALS 作用域。
          next: (value) => callContext.run(store, () => iterator.next(value)),
          return: (value) => callContext.run(store, () => iterator.return?.(value) ?? Promise.resolve({ done: true, value })),
          throw: (error) => callContext.run(store, () => iterator.throw?.(error) ?? Promise.reject(error)),
        }
      })
    }

    /**
     * 带 ALS 与错误留痕的一次调用。prepareCall 与 stream 两条入口都要用：
     * DSH 正常路径走 prepared.stream，只包 adapter.stream 的话真机上
     * 「本轮出错了」一个字都不会落盘。
     */
    const traced = (run) => async function* (options) {
      try {
        yield* scoped(run)(options)
        noteRequest()
      } catch (error) {
        log('stream-error', {
          model: options?.model,
          messageCount: Array.isArray(options?.messages) ? options.messages.length : undefined,
          codes: Array.isArray(options?.messages)
            ? options.messages.map((message) => `${message?.role ?? '?'}${message?.source === undefined ? '-nosrc' : ''}`).join(',')
            : undefined,
          error: String(error?.message ?? error).slice(0, 300),
          code: error?.code,
        })
        throw error
      }
    }

    const listModels = adapter.listModels.bind(adapter)
    adapter.listModels = async (provider) => {
      const hit = await credential({ throwIfMissing: false })
      state.configured = hit !== undefined
      if (hit) {
        try {
          await refreshCatalog()
          publish()
        } catch (error) {
          // 目录整体失败：此时 fallback 表还在，先让面板看到真实原因。
          state.error = brief(error)
          announce()
        }
      }
      return listModels(provider)
    }

    const ensureModel = async (model, signal) => {
      if (snapshot.get(PROVIDER)?.piProvider.getModels().some((entry) => entry.id === model)) return
      // 模型不在表里：先拉一次目录。拉失败必须留痕——真机上这里被静默吞掉，
      // 表现就是「模型明明在账号里有，却报 UNKNOWN_MODEL」。
      try {
        await refreshCatalog({ signal })
        publish()
      } catch (error) {
        state.error = brief(error)
        log('catalog-refresh-failed', { model, error: brief(error) })
        announce()
      }
    }

    const resolveModel = adapter.resolveModel.bind(adapter)
    adapter.resolveModel = async (provider, model, signal) => {
      if (provider === PROVIDER) await ensureModel(model, signal)
      return resolveModel(provider, model, signal)
    }

    const prepareCall = adapter.prepareCall.bind(adapter)
    adapter.prepareCall = async (provider, model, signal) => {
      if (provider === PROVIDER) await ensureModel(model, signal)
      const prepared = await prepareCall(provider, model, signal)
      if (provider !== PROVIDER) return prepared
      // DSH 正常路径走 prepared.stream，这里也要带上 ALS，否则账号头丢失。
      return { ...prepared, stream: traced(prepared.stream) }
    }

    const stream = adapter.stream.bind(adapter)
    adapter.stream = async function* (options) {
      if (options?.provider === PROVIDER) {
        await ensureModel(options.model, options.signal)
        yield* traced(stream)(options)
        return
      }
      yield* stream(options)
    }

    const settingsNs = host.fiber?.entry?.options?.id ?? name
    host.llm.registerConfigurableProviders([{
      provider: PROVIDER,
      displayName: DISPLAY_NAME,
      settingsNs,
      settingsPath: [],
      declared: true,
      defaultBaseURL: BASE_URL,
    }])
    host.llm.registerAdapter([PROVIDER], adapter)
    host.llm.registerModelDiscovery(settingsNs, async (_request, signal) => {
      const next = await refreshCatalog({ signal, force: true })
      publish()
      return next.map((model) => ({
        id: model.id,
        name: model.name,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        inputModalities: [...model.input],
      }))
    })

    state.loaded = true
    state.reload = async (options) => {
      await refreshCatalog(options)
      await refreshQuota(options).catch((error) => { log('quota-refresh-failed', { error: brief(error) }) })
      publish()
      return state.models
    }

    // 启动：先看有没有凭据，再把目录拉一次；都没有就只把状态标成未配置。
    void (async () => {
      const hit = await credential({ throwIfMissing: false })
      state.configured = hit !== undefined
      state.keyRef = settings().apiKeyRef
      if (hit) {
        try { await refreshCatalog() } catch (error) { state.error = brief(error) }
        await refreshQuota().catch((error) => { log('quota-refresh-failed', { error: brief(error) }) })
      }
      publish()
    })().catch(() => {})
  })
}
