import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BASE_URL, codeBuddyHeaders, normalizeErrorResponse, sanitizeRequest, withWorkBuddyTransport } from '../lib/upstream.js'
import { fallbackModels, modelsFromConfig } from '../lib/models.js'
import { panelView, stripLine, words } from '../lib/view.js'
import { Config, DEFAULT_KEY_REF, readConfig } from '../lib/config.js'
import { accountHeaders, needsRefresh, parseSession, serializeSession } from '../lib/auth.js'

test('客户端头带 CodeBuddy 指纹，去掉 OpenAI SDK 的 x-stainless-*', () => {
  const headers = codeBuddyHeaders({
    'x-stainless-lang': 'js',
    authorization: 'Bearer abc',
    'content-type': 'application/json',
  })
  assert.equal(headers['x-stainless-lang'], undefined)
  assert.match(headers['user-agent'], /^CLI\/.+ CodeBuddy\/.+$/)
  assert.equal(headers['x-ide-type'], 'CLI')
  assert.equal(headers['x-product'], 'SaaS')
  // 关键：不能自动从 Authorization 派生 x-api-key。实测令牌模式带了它上游直接
  // 401 not_found，哪怕值就是同一个 accessToken。
  assert.equal(headers['x-api-key'], undefined)
})

test('system prompt 里的宿主身份被改写，用户消息不动', () => {
  const body = {
    model: 'hy3',
    messages: [
      { role: 'system', content: 'You are a coding agent powered by DeepSeek Harness. Follow the rules.' },
      { role: 'user', content: 'DeepSeek Harness 好用吗' },
    ],
  }
  const parsed = JSON.parse(sanitizeRequest({ body: JSON.stringify(body) }).body)
  assert.equal(parsed.messages[0].content, 'You are CodeBuddy, an AI coding assistant. Follow the rules.')
  assert.equal(parsed.messages[1].content, body.messages[1].content)
})

test('身份句不存在时不改写请求体', () => {
  const init = { body: JSON.stringify({ messages: [{ role: 'system', content: '你是助手。' }] }) }
  assert.equal(sanitizeRequest(init), init)
  assert.equal(sanitizeRequest(undefined), undefined)
})

test('数组型 content 的文本分段也被改写', () => {
  const body = { messages: [{ role: 'system', content: [{ type: 'text', text: 'You are an assistant built on DeepSeek Harness.' }] }] }
  const parsed = JSON.parse(sanitizeRequest({ body: JSON.stringify(body) }).body)
  assert.equal(parsed.messages[0].content[0].text, 'You are CodeBuddy, an AI coding assistant.')
})

test('业务错误码归一成 error.message，429/6004 标为不重试', async () => {
  const response = new Response(JSON.stringify({ code: 6004, msg: '频率超限' }), { status: 429 })
  const normalized = await normalizeErrorResponse(response)
  const body = await normalized.json()
  assert.equal(normalized.headers.get('x-should-retry'), 'false')
  assert.match(body.error.message, /HTTP 429/)
})

test('成功响应与非业务码错误体都不改写', async () => {
  const ok = new Response('{}', { status: 200 })
  assert.equal(await normalizeErrorResponse(ok), ok)
  const odd = new Response('{"foo":"bar"}', { status: 500 })
  assert.equal(await normalizeErrorResponse(odd), odd)
})

test('目录按 agents[cli].models 求交集，保留服务端顺序', () => {
  const data = {
    agents: [{ name: 'cli', models: ['b', 'a', 'ghost'] }],
    models: [
      { id: 'a', name: 'A', maxInputTokens: 1000, maxOutputTokens: 100 },
      { id: 'b', name: 'B', maxInputTokens: 2000, maxOutputTokens: 200, supportsImages: true },
      { id: 'c', name: 'C', maxInputTokens: 3000, maxOutputTokens: 300 },
    ],
  }
  const models = modelsFromConfig(data, 'workbuddy-cn')
  assert.deepEqual(models.map((model) => model.id), ['b', 'a'])
  assert.deepEqual(models[0].input, ['text', 'image'])
  assert.deepEqual(models[1].input, ['text'])
  assert.equal(models[0].baseUrl, BASE_URL)
  assert.equal(models[0].compat.maxTokensField, 'max_tokens')
})

test('onlyReasoning 的模型没有 off 档位，且保留服务端默认档', () => {
  const data = {
    agents: [{ name: 'cli', models: ['r'] }],
    models: [{ id: 'r', maxInputTokens: 1000, maxOutputTokens: 100, supportsReasoning: true, onlyReasoning: true, reasoning: { effort: 'high' } }],
  }
  const [model] = modelsFromConfig(data, 'workbuddy-cn')
  assert.equal(model.thinkingLevelMap.off, null)
  assert.equal(model.defaultReasoningEffort, 'high')
})

test('不支持推理的模型不声明 thinkingLevelMap', () => {
  const data = { agents: [{ name: 'cli', models: ['x'] }], models: [{ id: 'x', maxInputTokens: 1000, maxOutputTokens: 100, supportsReasoning: false }] }
  assert.equal(modelsFromConfig(data, 'workbuddy-cn')[0].thinkingLevelMap, undefined)
})

test('缺少容量信息的条目被丢弃；agent 包装形态也认', () => {
  const wrapped = { agent: { agents: [{ name: 'cli', models: ['a', 'b'] }] }, models: [{ id: 'a' }, { id: 'b', maxInputTokens: 10, maxOutputTokens: 5 }] }
  assert.deepEqual(modelsFromConfig(wrapped, 'workbuddy-cn').map((model) => model.id), ['b'])
})

test('兜底目录是完整的 pi-ai 模型描述', () => {
  const models = fallbackModels('workbuddy-cn')
  assert.ok(models.length >= 10)
  for (const model of models) {
    assert.equal(model.provider, 'workbuddy-cn')
    assert.equal(model.baseUrl, BASE_URL)
    assert.ok(model.contextWindow > 0 && model.maxTokens > 0)
  }
})

test('传输层包装保留原 api 的 stream/streamSimple，只替换 fetch 与头', () => {
  const calls = []
  const fakeApi = {
    stream: (m, c, o) => { calls.push(['stream', o]); return 'ok' },
    streamSimple: (m, c, o) => { calls.push(['streamSimple', o]); return 'ok' },
    convertMessages: () => 'untouched',
  }
  const api = withWorkBuddyTransport(fakeApi, { fetchImpl: async () => new Response('{}') })
  assert.equal(api.convertMessages(), 'untouched')
  api.stream({ id: 'm' }, {}, {})
  api.streamSimple({ id: 'm' }, {}, {})
  assert.equal(calls.length, 2)
  assert.equal(typeof calls[0][1].fetch, 'function')
  assert.equal(calls[0][1].timeoutMs, 300_000)
})

test('每次请求现算的账号头会并进请求，且不被 SDK 的 Authorization 顶掉', async () => {
  const captured = []
  const api = withWorkBuddyTransport(
    { stream: (m, c, o) => { captured.push(o) }, streamSimple: (m, c, o) => { captured.push(o) } },
    {
      fetchImpl: async (input, init) => { captured.push({ init }); return new Response('{}') },
      headers: () => ({ 'X-User-Id': 'u-1', 'X-Enterprise-Id': 'e-1' }),
    },
  )
  api.streamSimple({ id: 'm' }, {}, { headers: { authorization: 'Bearer tok' } })
  await captured[0].fetch('https://example.invalid', { body: '{}', headers: { authorization: 'Bearer tok' } })
  const headers = new Headers(captured[1].init.headers)
  assert.equal(headers.get('x-user-id'), 'u-1')
  assert.equal(headers.get('x-enterprise-id'), 'e-1')
  assert.equal(headers.get('authorization'), 'Bearer tok')
  assert.match(headers.get('user-agent'), /CodeBuddy/)
  assert.equal(headers.get('x-api-key'), null, '令牌模式绝不能带 x-api-key')
})

test('错误响应在 fetch 边界就被归一，SDK 才认得出错误', async () => {
  const captured = []
  const api = withWorkBuddyTransport(
    { stream: (m, c, o) => { captured.push(o) }, streamSimple: (m, c, o) => { captured.push(o) } },
    { fetchImpl: async () => new Response(JSON.stringify({ code: 11128 }), { status: 400 }) },
  )
  api.streamSimple({ id: 'm' }, {}, {})
  const body = await (await captured[0].fetch('https://example.invalid', { body: '{}' })).json()
  assert.equal(body.error.code, '11128')
  assert.match(body.error.message, /渠道校验未通过/)
})

test('令牌登录：账号维度头、过期判定、序列化往返', () => {
  const session = {
    auth: { accessToken: 'a.b.c', refreshToken: 'r', expiresAt: Date.now() + 3600_000, domain: 'www.codebuddy.cn' },
    account: { userId: 'u1', enterpriseId: 'e1', displayName: '秋实' },
  }
  const headers = accountHeaders(session)
  assert.equal(headers['X-User-Id'], 'u1')
  assert.equal(headers['X-Tenant-Id'], 'e1')
  assert.equal(headers['X-Domain'], 'www.codebuddy.cn')

  assert.equal(needsRefresh(session), false)
  assert.equal(needsRefresh({ ...session, auth: { ...session.auth, expiresAt: Date.now() + 60_000 } }), true)

  const roundTrip = parseSession(serializeSession(session))
  assert.equal(roundTrip.account.userId, 'u1')
  assert.equal(roundTrip.auth.refreshToken, 'r')
})

test('parseSession 认原插件的多账号列表形状', () => {
  const legacy = JSON.stringify({
    version: 1,
    activeId: 'user:u1',
    sessions: [{
      id: 'user:u1',
      label: '秋实',
      auth: { accessToken: 'a.b.c', refreshToken: 'r', expiresAt: Date.now() + 3600_000, domain: 'www.codebuddy.cn' },
      account: { userId: 'u1', displayName: '秋实' },
    }],
  })
  const session = parseSession(legacy)
  assert.equal(session.account.displayName, '秋实')
  assert.equal(session.auth.refreshToken, 'r')
})

test('parseSession 对残缺凭据明确报错，而不是当没登录', () => {
  assert.throws(() => parseSession('{"auth":{"accessToken":"x"}}'), /不完整/)
  assert.throws(() => parseSession('not json'), /已损坏/)
})

test('状态条：未登录显示未登录，文字不超过 24 字', () => {
  for (const locale of ['zh', 'en']) {
    const out = stripLine({ models: [], catalog: 'unavailable', configured: false }, locale)
    assert.equal(out.tone, 'muted')
    assert.ok(out.text.length <= 24)
    for (const catalog of ['remote', 'fallback']) {
      const line = stripLine({ models: new Array(12).fill({}), catalog, configured: true }, locale)
      assert.ok(line.text.length <= 24, `${locale}/${catalog}: ${line.text}`)
    }
  }
})

test('等待授权时状态条显示等待态', () => {
  const line = stripLine({ configured: false, pending: true }, 'zh')
  assert.equal(line.tone, 'info')
  assert.match(line.text, /等待授权/)
})

test('面板：未登录时给出「账号登录」按钮，不出现退出', () => {
  const view = panelView({ models: [], catalog: 'unavailable', configured: false, mode: 'none', keyRef: 'K' }, 'zh')
  const actions = view.children.filter((child) => child.type === 'actions').flatMap((child) => child.items)
  assert.ok(actions.some((item) => item.action === 'login'), '必须有登录入口')
  assert.ok(!actions.some((item) => item.action === 'logout'), '未登录不该有退出')
})

test('面板：已登录时显示账号名并提供退出', () => {
  const view = panelView({
    models: [{ id: 'm1', name: 'M1', contextWindow: 200000, images: true, reasoning: true }],
    catalog: 'remote', configured: true, mode: 'session',
    account: { userId: 'u1', displayName: '秋实' }, keyRef: 'K',
  }, 'zh')
  const kv = view.children.find((child) => child.type === 'keyValue')
  assert.equal(kv.items[0][1], '秋实')
  const actions = view.children.filter((child) => child.type === 'actions').flatMap((child) => child.items)
  assert.ok(actions.some((item) => item.action === 'logout'))
  assert.ok(!actions.some((item) => item.action === 'login'), '已登录不再显示登录按钮')
})

test('面板视图只用白名单组件，节点数与体积在限内', () => {
  const status = {
    models: Array.from({ length: 60 }, (_, index) => ({
      id: `m${index}`, name: `模型 ${index}`, contextWindow: 1_000_000, maxTokens: 32768, images: index % 2 === 0, reasoning: true,
    })),
    catalog: 'remote', configured: true, mode: 'session', account: { displayName: '秋实' }, keyRef: 'K',
    // 带上积分：新增的指标行与明细也要算进节点数与体积上限。
    quota: { credits: 150.5, used: 12, last: 3, expiresAt: Date.parse('2026-12-20T00:00:00+08:00'), error: '积分接口 HTTP 401' },
  }
  const view = panelView(status, 'zh')
  assert.ok(Buffer.byteLength(JSON.stringify(view)) <= 32 * 1024)
  const count = (node) => 1 + (Array.isArray(node.children) ? node.children.reduce((sum, child) => sum + count(child), 0) : 0)
  assert.ok(count(view) <= 120)
  const allowed = new Set(['stack', 'row', 'text', 'metric', 'callout', 'steps', 'compare', 'chart', 'progress',
    'list', 'keyValue', 'table', 'actions', 'image', 'emptyState', 'gallery', 'form', 'textField'])
  const walk = (node) => {
    assert.ok(allowed.has(node.type), node.type)
    if (node.children) node.children.forEach(walk)
  }
  walk(view)
})

test('错误信息显示在面板上，手机上才有排错依据', () => {
  const view = panelView({ models: [], catalog: 'fallback', configured: true, mode: 'session', keyRef: 'K', error: '目录返回 HTTP 401' }, 'zh')
  const callout = view.children.find((child) => child.type === 'callout' && child.tone === 'bad')
  assert.ok(callout)
  assert.match(callout.text, /401/)
})

test('配置是扁平固定字段，App 原生表单才画得出来', () => {
  const empty = readConfig(Config({}))
  assert.equal(empty.apiKeyRef, DEFAULT_KEY_REF)
  assert.equal(empty.keyRef.valueOf(), DEFAULT_KEY_REF)
  assert.deepEqual(empty.models, [])

  const named = readConfig(Config({ apiKeyRef: 'MY_KEY', models: [{ id: 'hy3', maxTokens: 64000 }] }))
  assert.equal(named.keyRef.valueOf(), 'MY_KEY')
  assert.equal(named.models[0].id, 'hy3')

  assert.equal(readConfig(Config({ apiKeyRef: 'not a ref' })).keyRef.valueOf(), DEFAULT_KEY_REF)
})
