// 端到端：真 PiAiAdapter + 假 fetch，验证手机上「登录账号 → 存凭据 → 拉目录 → 能请求」整条链。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, PROVIDER } from '../lib/index.js'

function sse(chunks) {
  const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

const CATALOG = {
  code: 0,
  data: {
    agents: [{ name: 'cli', models: ['only-this'] }],
    models: [
      { id: 'only-this', name: 'Only This', maxInputTokens: 200000, maxOutputTokens: 64000 },
      { id: 'hidden', name: 'Hidden', maxInputTokens: 8192, maxOutputTokens: 2048 },
    ],
  },
}

const json = (payload) => new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })

/** 一个还没过期的登录态。 */
function freshSession(overrides = {}) {
  return {
    auth: {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() + 3600_000,
      domain: 'www.codebuddy.cn',
    },
    account: { userId: 'u-1', displayName: '秋实' },
    ...overrides,
  }
}

function makeHost({ stored = {}, records = {}, failRefSet = false, route, catalog = CATALOG, attachments, fs } = {}) {
  const captured = []
  const credentials = { ...stored }
  const recordStore = { ...records }
  const registered = { adapters: [], directory: [], discoveries: [] }
  const feeds = { strips: new Map(), panels: new Map(), handlers: new Map() }

  const dshGo = {
    strip(id, fn) { feeds.strips.set(id, fn); return () => feeds.strips.delete(id) },
    panel(id, def) { feeds.panels.set(id, def); return () => feeds.panels.delete(id) },
    on(id, fn) { feeds.handlers.set(id, fn); return () => feeds.handlers.delete(id) },
    refresh() {},
  }

  const services = {
    dshGo,
    credentials: {
      async resolve(ref) {
        const value = credentials[ref?.valueOf?.()]
        return value === undefined ? undefined : { value, source: 'test' }
      },
      async set(ref, value) {
        // 复现手机上的 dsh-go：refs 写入抛 YAML 结构错误。
        if (failRefSet) throw new Error('Expected YAML collection at refs. Remaining path: ' + ref.valueOf())
        credentials[ref?.valueOf?.()] = value
      },
      async unset(ref) { delete credentials[ref?.valueOf?.()] },
      async readRecord(key) { return recordStore[key?.valueOf?.()] },
      async modifyRecord(key, mutate) {
        const next = await mutate(recordStore[key?.valueOf?.()])
        if (next === undefined) delete recordStore[key?.valueOf?.()]
        else recordStore[key?.valueOf?.()] = next
        return next
      },
      async deleteRecord(key) { delete recordStore[key?.valueOf?.()] },
      async listRecords() { return [] },
      async describeRecord(key) { return { configured: key?.valueOf?.() in recordStore, writable: true } },
    },
    launchEnvironment: { get: () => undefined },
  }
  if (attachments) services.attachments = attachments
  if (fs) services.fs = fs

  const llm = {
    registerConfigurableProviders: (entries) => { registered.directory.push(...entries); return { replace() {} } },
    registerAdapter: (providers, adapter) => { registered.adapters.push({ providers, adapter }); return { replace() {} } },
    registerModelDiscovery: (ns, fn) => { registered.discoveries.push({ ns, fn }); return () => {} },
  }

  const ctx = {
    ...services,
    fiber: { entry: { options: { id: 'llm-workbuddy' } } },
    get: (name) => services[name],
    inject(names, callback) {
      const list = Array.isArray(names) ? names : Object.keys(names ?? {})
      if (list.every((name) => name in services || name === 'llm')) {
        callback(Object.assign(Object.create(ctx), list.includes('llm') ? { llm } : {}))
      }
      return () => {}
    },
    effect() { return () => {} },
    on() {},
  }

  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    captured.push({ url: String(input), init })
    if (route) {
      const hit = route(String(input), init)
      if (hit !== undefined) return hit
    }
    if (String(input).includes('/v3/config')) return json(catalog)
    return sse([{ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }])
  }

  return {
    ctx, captured, registered, feeds, credentials, records: recordStore,
    restore: () => { globalThis.fetch = originalFetch },
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('令牌登录：请求带 accessToken 与账号维度头，system prompt 被改写，SSE 正常回程', async () => {
  const host = makeHost({
    stored: { WORKBUDDY_LOGIN_SESSION: JSON.stringify(freshSession()) },
    route: (url) => (url.includes('/chat/completions')
      ? sse([
        { id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] },
        { id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: '你好' } }] },
        { id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ])
      : undefined),
  })
  try {
    apply(host.ctx, {})
    const [{ adapter }] = host.registered.adapters
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: PROVIDER,
      model: 'only-this',
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'You are a coding agent powered by DeepSeek Harness.' }] },
        { role: 'user', content: [{ type: 'text', text: '在吗' }] },
      ],
      maxTokens: 512,
    })) chunks.push(chunk)

    const request = host.captured.find((entry) => entry.url.includes('/chat/completions'))
    assert.ok(request, '应当发出一次 chat/completions 请求')
    const headers = new Headers(request.init.headers)
    assert.equal(headers.get('authorization'), 'Bearer access-token', '令牌模式下用 accessToken 而不是 Key')
    assert.equal(headers.get('x-user-id'), 'u-1', '必须带账号维度头')
    assert.equal(headers.get('x-domain'), 'www.codebuddy.cn')
    // 实测：令牌模式带 x-api-key 上游会 401 not_found，所以绝不能补这个头。
    assert.equal(headers.get('x-api-key'), null)
    assert.match(headers.get('user-agent'), /CodeBuddy/)
    assert.equal(headers.get('x-stainless-lang'), null)

    const body = JSON.parse(request.init.body)
    assert.equal(body.max_tokens, 512)
    assert.equal(body.max_completion_tokens, undefined)
    const system = body.messages.find((message) => message.role === 'system')
    assert.match(system.content, /You are CodeBuddy, an AI coding assistant\./)

    assert.match(JSON.stringify(chunks), /你好/)
    assert.ok(chunks.some((chunk) => chunk.type === 'finish'))
  } finally {
    host.restore()
  }
})

test('accessToken 快过期时自动续期，并把新令牌写回凭据', async () => {
  const soon = freshSession({ auth: { accessToken: 'old', refreshToken: 'rt', expiresAt: Date.now() + 60_000, domain: 'www.codebuddy.cn' } })
  const host = makeHost({
    stored: { WORKBUDDY_LOGIN_SESSION: JSON.stringify(soon) },
    route: (url) => (url.includes('/auth/token/refresh')
      ? json({ code: 0, data: { accessToken: 'new-token', refreshToken: 'rt2', expiresIn: 7200 } })
      : undefined),
  })
  try {
    apply(host.ctx, {})
    const [{ adapter }] = host.registered.adapters
    await adapter.listModels(PROVIDER)

    const refreshCall = host.captured.find((entry) => entry.url.includes('/auth/token/refresh'))
    assert.ok(refreshCall, '应当调用续期接口')
    assert.equal(new Headers(refreshCall.init.headers).get('x-refresh-token'), 'rt')

    // 续期后的会话写回 records（主路径）
    const record = host.records['workbuddy-cn/login-session']
    assert.ok(record, '续期后必须持久化')
    const saved = JSON.parse(record.payload.serialized)
    assert.equal(saved.auth.accessToken, 'new-token')
    assert.equal(saved.auth.refreshToken, 'rt2')
  } finally {
    host.restore()
  }
})

test('登录按钮：立刻返回授权链接，后台拿到令牌后写凭据并刷新目录', async () => {
  const session = freshSession({ auth: { accessToken: 'fresh', refreshToken: 'r3', expiresAt: Date.now() + 3600_000 } })
  const host = makeHost({
    route: (url) => {
      if (url.includes('/auth/state')) return json({ code: 0, data: { state: 'st-1', authUrl: 'https://copilot.tencent.com/login?state=st-1' } })
      if (url.includes('/auth/token?state=')) return json({ code: 0, data: session.auth })
      if (url.includes('/login/account')) return json({ code: 0, data: session.account })
      return undefined
    },
  })
  try {
    apply(host.ctx, {})
    const panel = host.feeds.panels.get('workbuddy')

    // 关键：必须直接返回 link，不能包成 pending —— 桥接的延后结果只允许
    // insert/copy/toast/patch，link 会被静默丢弃（真机上就是「点了没反应」）。
    const effects = await panel.actions.login({}, { locale: 'zh-CN' })
    assert.ok(Array.isArray(effects), '应直接返回效果数组，而不是 pending')

    const link = effects.find((effect) => effect.type === 'link')
    assert.ok(link, '必须返回 link 让 App 打开授权页')
    assert.match(link.url, /copilot\.tencent\.com/)
    assert.ok(effects.some((effect) => effect.type === 'toast'))

    // 后台完成登录
    for (let index = 0; index < 120 && !host.records['workbuddy-cn/login-session']; index += 1) await sleep(50)
    const record = host.records['workbuddy-cn/login-session']
    assert.ok(record, '登录成功后必须把会话写进凭据')

    const stored = JSON.parse(record.payload.serialized)
    assert.equal(stored.account.displayName, '秋实')

    const view = panel.view({}, { locale: 'zh-CN' })
    const kv = view.children.find((child) => child.type === 'keyValue')
    assert.equal(kv.items[0][1], '秋实')
  } finally {
    host.restore()
  }
})

test('免费版路径：没有 Key 也能用，只要有登录态', async () => {
  const host = makeHost({ stored: { WORKBUDDY_LOGIN_SESSION: JSON.stringify(freshSession()) } })
  try {
    apply(host.ctx, {})
    const [{ adapter }] = host.registered.adapters
    const models = await adapter.listModels(PROVIDER)
    assert.deepEqual(models.map((model) => model.id), ['only-this'])
    assert.equal(host.credentials.WORKBUDDY_API_KEY, undefined, '不需要任何 API Key')
  } finally {
    host.restore()
  }
})

test('什么都没配：列表为空、状态条未登录，不抛错', async () => {
  const host = makeHost()
  try {
    apply(host.ctx, {})
    const [{ adapter }] = host.registered.adapters
    assert.deepEqual(await adapter.listModels(PROVIDER), [])

    const strip = host.feeds.strips.get('status')
    const emitted = []
    strip({}, (data) => emitted.push(data), { locale: 'zh-CN' })
    assert.equal(emitted.at(-1).tone, 'muted')
    assert.match(emitted.at(-1).text, /未登录/)
  } finally {
    host.restore()
  }
})

test('退出登录后状态与模型列表都清空', async () => {
  const host = makeHost({ stored: { WORKBUDDY_LOGIN_SESSION: JSON.stringify(freshSession()) } })
  try {
    apply(host.ctx, {})
    const [{ adapter }] = host.registered.adapters
    assert.ok((await adapter.listModels(PROVIDER)).length > 0)

    const panel = host.feeds.panels.get('workbuddy')
    await (await panel.actions.logout({}, { locale: 'zh-CN' })).result(new AbortController().signal)
    assert.equal(host.credentials.WORKBUDDY_LOGIN_SESSION, undefined)
    assert.deepEqual(await adapter.listModels(PROVIDER), [])
  } finally {
    host.restore()
  }
})

test('目录报 401 时把错误显示在面板上，而不是静默空列表', async () => {
  const host = makeHost({
    stored: { WORKBUDDY_LOGIN_SESSION: JSON.stringify(freshSession()) },
    route: (url) => (url.includes('/v3/config') ? new Response(JSON.stringify({ code: 401 }), { status: 401 }) : undefined),
  })
  try {
    apply(host.ctx, {})
    const [{ adapter }] = host.registered.adapters
    await adapter.listModels(PROVIDER)
    const view = host.feeds.panels.get('workbuddy').view({}, { locale: 'zh-CN' })
    const callout = view.children.find((child) => child.type === 'callout' && child.tone === 'bad')
    assert.ok(callout, '面板上应出现错误提示')
    assert.match(callout.text, /401/)
  } finally {
    host.restore()
  }
})

test('兼容原插件的多账号列表凭据（WORKBUDDY_LOGIN_SESSIONS）', async () => {
  const legacy = JSON.stringify({
    version: 1,
    activeId: 'user:u-9',
    sessions: [{ id: 'user:u-9', label: '旧账号', ...freshSession({ account: { userId: 'u-9', displayName: '旧账号' } }) }],
  })
  const host = makeHost({ stored: { WORKBUDDY_LOGIN_SESSIONS: legacy } })
  try {
    apply(host.ctx, {})
    const [{ adapter }] = host.registered.adapters
    assert.deepEqual((await adapter.listModels(PROVIDER)).map((model) => model.id), ['only-this'])
    const view = host.feeds.panels.get('workbuddy').view({}, { locale: 'zh-CN' })
    const kv = view.children.find((child) => child.type === 'keyValue')
    assert.equal(kv.items[0][1], '旧账号')
  } finally {
    host.restore()
  }
})

test('API Key 仍然可用（付费版用户）', async () => {
  const host = makeHost({ stored: { WORKBUDDY_API_KEY: 'sk-paid' } })
  try {
    apply(host.ctx, {})
    const [{ adapter }] = host.registered.adapters
    assert.deepEqual((await adapter.listModels(PROVIDER)).map((model) => model.id), ['only-this'])
    const request = host.captured.find((entry) => entry.url.includes('/v3/config'))
    assert.equal(new Headers(request.init.headers).get('x-api-key'), 'sk-paid')
  } finally {
    host.restore()
  }
})

test('登录态优先存进 records，不碰 refs —— 这是手机上报 YAML 错误的解法', async () => {
  // 复现 dsh-go：往 refs 写会抛 "Expected YAML collection at refs"。
  const session = freshSession({ auth: { accessToken: 'from-record', refreshToken: 'r9', expiresAt: Date.now() + 3600_000 } })
  const host = makeHost({
    failRefSet: true,
    route: (url) => {
      if (url.includes('/auth/state')) return json({ code: 0, data: { state: 's', authUrl: 'https://copilot.tencent.com/login?state=s' } })
      if (url.includes('/auth/token?state=')) return json({ code: 0, data: session.auth })
      if (url.includes('/login/account')) return json({ code: 0, data: session.account })
      return undefined
    },
  })
  try {
    apply(host.ctx, {})
    const panel = host.feeds.panels.get('workbuddy')
    await panel.actions.login({}, { locale: 'zh-CN' })

    for (let index = 0; index < 120 && !host.records['workbuddy-cn/login-session']; index += 1) await sleep(50)

    const record = host.records['workbuddy-cn/login-session']
    assert.ok(record, '必须写进 records，而不是依赖 refs')
    assert.equal(record.kind, 'grant')
    assert.equal(JSON.parse(record.payload.serialized).auth.accessToken, 'from-record')
    assert.equal(host.credentials.WORKBUDDY_LOGIN_SESSION, undefined, 'refs 不应被写入')

    // 面板要反映出已登录
    const view = panel.view({}, { locale: 'zh-CN' })
    const kv = view.children.find((child) => child.type === 'keyValue')
    assert.equal(kv.items[0][1], '秋实')
  } finally {
    host.restore()
  }
})

test('records 存过登录态时能直接读出来用', async () => {
  const serialized = JSON.stringify(freshSession({ auth: { accessToken: 'rec-token', refreshToken: 'r', expiresAt: Date.now() + 3600_000 } }))
  const host = makeHost({
    records: { 'workbuddy-cn/login-session': { kind: 'grant', payload: { version: 1, serialized } } },
  })
  try {
    apply(host.ctx, {})
    const [{ adapter }] = host.registered.adapters
    assert.deepEqual((await adapter.listModels(PROVIDER)).map((model) => model.id), ['only-this'])

    const view = host.feeds.panels.get('workbuddy').view({}, { locale: 'zh-CN' })
    assert.equal(view.children.find((child) => child.type === 'keyValue').items[0][1], '秋实')
  } finally {
    host.restore()
  }
})

test('records 不可用时回落到 refs，仍能保存', async () => {
  const session = freshSession({ auth: { accessToken: 'via-refs', refreshToken: 'r', expiresAt: Date.now() + 3600_000 } })
  const host = makeHost({
    route: (url) => {
      if (url.includes('/auth/state')) return json({ code: 0, data: { state: 's', authUrl: 'https://copilot.tencent.com/login?state=s' } })
      if (url.includes('/auth/token?state=')) return json({ code: 0, data: session.auth })
      if (url.includes('/login/account')) return json({ code: 0, data: session.account })
      return undefined
    },
  })
  // 拿掉记录式接口，模拟只支持 refs 的宿主
  delete host.ctx.credentials.modifyRecord
  try {
    apply(host.ctx, {})
    await host.feeds.panels.get('workbuddy').actions.login({}, { locale: 'zh-CN' })
    for (let index = 0; index < 120 && !host.credentials.WORKBUDDY_LOGIN_SESSION; index += 1) await sleep(50)
    assert.ok(host.credentials.WORKBUDDY_LOGIN_SESSION, '记录式不可用时要回落到 refs')
    assert.equal(JSON.parse(host.credentials.WORKBUDDY_LOGIN_SESSION).auth.accessToken, 'via-refs')
  } finally {
    host.restore()
  }
})

test('退出登录同时清掉 records 和 refs', async () => {
  const serialized = JSON.stringify(freshSession())
  const host = makeHost({
    stored: { WORKBUDDY_LOGIN_SESSION: serialized },
    records: { 'workbuddy-cn/login-session': { kind: 'grant', payload: { version: 1, serialized } } },
  })
  try {
    apply(host.ctx, {})
    await (await host.feeds.panels.get('workbuddy').actions.logout({}, { locale: 'zh-CN' })).result(new AbortController().signal)
    assert.equal(host.records['workbuddy-cn/login-session'], undefined, 'records 要清')
    assert.equal(host.credentials.WORKBUDDY_LOGIN_SESSION, undefined, 'refs 也要清')
  } finally {
    host.restore()
  }
})

const VISION_CATALOG = {
  code: 0,
  data: {
    agents: [{ name: 'cli', models: ['vision'] }],
    models: [{ id: 'vision', name: 'Vision', maxInputTokens: 200000, maxOutputTokens: 64000, supportsImages: true }],
  },
}

// 字节对适配器是不透明的：它只做 base64，不解码，所以 PNG 魔数足够当请求版本。
// 尺寸故意超过 2048×2048 预算，好让投影真的走缩放分支——NaN 就是在那条分支上产生的。
const IMAGE_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const IMAGE_REF = {
  attachmentId: `sha256:${'a'.repeat(64)}`,
  mediaType: 'image/png',
  bytes: IMAGE_BYTES.byteLength,
  width: 3000,
  height: 4000,
  name: 'shot.png',
}

/** 真机上由 dsh-attachment-local 提供；这里只交出请求版本与宿主路径。 */
const attachmentStore = {
  async readImageRequest(ref, target) {
    assert.equal(ref.attachmentId, IMAGE_REF.attachmentId)
    // 复刻 dsh-attachment-local 的 validateTarget：桩比真实实现宽松的话，
    // 目标宽高算成 NaN 也会一路畅通，测试就抓不到这类回归。
    for (const [name, value] of [['width', target.width], ['height', target.height], ['maxBytes', target.maxBytes]]) {
      assert.ok(Number.isSafeInteger(value) && value > 0, `Image request ${name} must be a positive integer.`)
    }
    assert.ok(target.width * target.height <= 2048 * 2048, '目标像素不得超过路由预算')
    return {
      attachment: IMAGE_REF,
      data: IMAGE_BYTES,
      mediaType: IMAGE_REF.mediaType,
      bytes: IMAGE_BYTES.byteLength,
      width: target.width,
      height: target.height,
    }
  },
  imageHostPath: () => '/root/.dsh/attachments/shot.png',
}

const imagePrompt = () => ({
  provider: PROVIDER,
  model: 'vision',
  messages: [{
    role: 'user',
    content: [{ type: 'text', text: '识别这张图' }, { type: 'image', attachment: IMAGE_REF }],
  }],
  maxTokens: 512,
})

test('图片输入：prepareCall 路径把图片字节发到上游，而不是在适配器里被拒', async () => {
  const host = makeHost({
    stored: { WORKBUDDY_LOGIN_SESSION: JSON.stringify(freshSession()) },
    catalog: VISION_CATALOG,
    attachments: attachmentStore,
    fs: { processPathFromHostPath: (hostPath) => hostPath },
  })
  try {
    apply(host.ctx, {})
    const [{ adapter }] = host.registered.adapters
    // DSH 正常路径是 prepareCall → prepared.stream，不是 adapter.stream。
    const prepared = await adapter.prepareCall(PROVIDER, 'vision')
    assert.ok(prepared.model.inputModalities.includes('image'), '目录里的 supportsImages 要变成 image 模态')

    const chunks = []
    for await (const chunk of prepared.stream(imagePrompt())) chunks.push(chunk)

    const request = host.captured.find((entry) => entry.url.includes('/chat/completions'))
    assert.ok(request, '图片请求必须真的发出去')
    const user = JSON.parse(request.init.body).messages.find((message) => message.role === 'user')
    const image = user.content.find((part) => part.type === 'image_url')
    assert.ok(image, '上游收 OpenAI 形状的 image_url')
    assert.equal(image.image_url.url, `data:image/png;base64,${Buffer.from(IMAGE_BYTES).toString('base64')}`)
    assert.ok(user.content.some((part) => part.type === 'text' && part.text.includes('识别这张图')))
    assert.ok(chunks.some((chunk) => chunk.type === 'finish'))
  } finally {
    host.restore()
  }
})

test('宿主没有附件服务时，图片失败的原因要落进日志', async () => {
  const host = makeHost({
    stored: { WORKBUDDY_LOGIN_SESSION: JSON.stringify(freshSession()) },
    catalog: VISION_CATALOG,
  })
  const lines = []
  const originalError = console.error
  console.error = (...args) => { lines.push(args.join(' ')) }
  try {
    apply(host.ctx, {})
    const [{ adapter }] = host.registered.adapters
    const prepared = await adapter.prepareCall(PROVIDER, 'vision')
    await assert.rejects(async () => {
      for await (const chunk of prepared.stream(imagePrompt())) void chunk
    }, /attachment service/)
    // 真机上「本轮出错了」不带原因，这条日志是唯一的排障入口。
    assert.ok(lines.some((line) => line.includes('stream-error')), 'prepareCall 路径也要留痕')
  } finally {
    console.error = originalError
    host.restore()
  }
})
