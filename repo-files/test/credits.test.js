// 积分：计费客户端（浏览器指纹、个人/企业两条路、用量分页）与状态条/面板渲染。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { billingHost, fetchQuota, fetchUsage, parseTimestamp } from '../lib/credits.js'
import { panelView, stripLine } from '../lib/view.js'

const SESSION = {
  auth: { accessToken: 'tok', refreshToken: 'rt', expiresAt: Date.now() + 3600_000, domain: 'www.codebuddy.cn' },
  account: { userId: 'u-1', displayName: '秋实' },
}

const json = (payload) => new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })

/** 记账式假 fetch：按 URL 分派，并留下每次请求的头与体。 */
function billingFetch(routes) {
  const calls = []
  const impl = async (input, init) => {
    const url = String(input)
    calls.push({ url, headers: new Headers(init.headers), body: init.body === undefined ? undefined : JSON.parse(init.body) })
    for (const [pattern, respond] of routes) {
      if (url.includes(pattern)) return respond(url, init, calls.length)
    }
    throw new Error(`未预期的请求：${url}`)
  }
  return { impl, calls }
}

const resource = (accounts) => json({ code: 0, data: { Response: { Data: { Accounts: accounts } } } })

test('计费域名只认官方 host，别的域名回落默认——令牌不能被发到别处', () => {
  assert.equal(billingHost(SESSION), 'https://www.codebuddy.cn')
  assert.equal(billingHost({ auth: { domain: 'workbuddy.cn' } }), 'https://workbuddy.cn')
  assert.equal(billingHost({ auth: { domain: 'https://www.workbuddy.cn' } }), 'https://www.workbuddy.cn')
  for (const domain of ['evil.example.com', 'codebuddy.cn.evil.com', 'http://www.codebuddy.cn', '']) {
    assert.equal(billingHost({ auth: { domain } }), 'https://www.codebuddy.cn', domain)
  }
})

test('上游时间：秒、毫秒、不带时区的字符串都认（东八区）', () => {
  assert.equal(parseTimestamp(1_700_000_000), 1_700_000_000_000)
  assert.equal(parseTimestamp(1_700_000_000_000), 1_700_000_000_000)
  assert.equal(parseTimestamp('2026-12-10 09:30:00'), Date.parse('2026-12-10T09:30:00+08:00'))
  assert.equal(parseTimestamp('2026-12-10'), Date.parse('2026-12-10T00:00:00+08:00'))
  assert.equal(parseTimestamp(''), undefined)
  assert.equal(parseTimestamp('不是时间'), undefined)
})

test('个人积分：多个套餐账户累加，取最早到期；计费头必须是浏览器风格', async () => {
  const { impl, calls } = billingFetch([
    ['/v2/billing/meter/get-user-resource', () => resource([
      { CycleCapacityRemainPrecise: 120.5, CycleCapacitySize: 500, CycleEndTime: '2026-12-31 23:59:59' },
      { CapacityRemain: 30, Capacity: 100, PackageEndTime: '2026-12-20 00:00:00' },
    ])],
    ['/billing/meter/get-user-request-usage', () => json({ code: 0, data: { total: 1, data: [{ requestTime: '2026-12-10 09:00:00', credit: 12 }] } })],
  ])
  const quota = await fetchQuota(SESSION, { fetchImpl: impl })
  assert.equal(quota.credits, 150.5)
  assert.equal(quota.unlimited, false)
  assert.equal(quota.expiresAt, Date.parse('2026-12-20T00:00:00+08:00'))
  assert.equal(quota.used, 12)
  assert.equal(quota.creditError, undefined)

  const billing = calls.find((call) => call.url.includes('get-user-resource'))
  // 关键：计费接口与 chat 接口是两套指纹，带 CLI 指纹查不到积分。
  assert.equal(billing.headers.get('x-client-platform'), 'web')
  assert.equal(billing.headers.get('x-ide-type'), null)
  assert.match(billing.headers.get('user-agent'), /Mozilla/)
  assert.equal(billing.headers.get('origin'), 'https://www.codebuddy.cn')
  assert.equal(billing.headers.get('authorization'), 'Bearer tok')
  assert.equal(billing.headers.get('x-user-id'), 'u-1')
  assert.equal(billing.body.ProductCode, 'p_tcaca')
})

test('企业配额：limitNum 减已用；-1 是不限量，不能当成负余额', async () => {
  const limited = billingFetch([
    ['/v2/billing/meter/get-enterprise-user-usage', () => json({ code: 0, data: { limitNum: 1000, credit: 250, cycleResetTime: '2027-01-01 00:00:00' } })],
    ['/billing/meter/get-user-request-usage', () => json({ code: 0, data: { total: 0, data: [] } })],
  ])
  const quota = await fetchQuota({ ...SESSION, account: { ...SESSION.account, enterpriseId: 'e-1' } }, { fetchImpl: limited.impl })
  assert.equal(quota.credits, 750)
  const call = limited.calls.find((entry) => entry.url.includes('get-enterprise-user-usage'))
  assert.equal(call.headers.get('x-enterprise-id'), 'e-1')
  assert.equal(call.headers.get('x-tenant-id'), 'e-1')

  const unlimited = billingFetch([
    ['/v2/billing/meter/get-enterprise-user-usage', () => json({ code: 0, data: { limitNum: -1, credit: 999 } })],
    ['/billing/meter/get-user-request-usage', () => json({ code: 0, data: { total: 0, data: [] } })],
  ])
  const free = await fetchQuota({ ...SESSION, account: { ...SESSION.account, enterpriseId: 'e-1' } }, { fetchImpl: unlimited.impl })
  assert.equal(free.unlimited, true)
  assert.equal(free.credits, undefined)
})

test('余额查失败不影响用量：两边各自报错', async () => {
  const { impl } = billingFetch([
    ['/v2/billing/meter/get-user-resource', () => new Response('{"code":401}', { status: 401 })],
    ['/billing/meter/get-user-request-usage', () => json({ code: 0, data: { total: 1, data: [{ requestTime: '2026-12-10 09:00:00', credit: 7 }] } })],
  ])
  const quota = await fetchQuota(SESSION, { fetchImpl: impl })
  assert.match(quota.creditError, /401/)
  assert.equal(quota.used, 7)
  assert.equal(quota.usageError, undefined)
})

test('用量分页累加到底', async () => {
  const page = (rows, total) => json({ code: 0, data: { total, data: rows } })
  const full = Array.from({ length: 100 }, (_, index) => ({ requestTime: 1_700_000_000 + index, credit: 1 }))
  const { impl, calls } = billingFetch([
    ['/billing/meter/get-user-request-usage', (_url, _init, nth) => (nth === 1
      ? page(full, 101)
      : page([{ requestTime: 1_700_000_999, credit: 5 }], 101))],
  ])
  const usage = await fetchUsage(SESSION, { fetchImpl: impl })
  assert.equal(usage.count, 101)
  assert.equal(usage.used, 105)
  assert.equal(calls.length, 2)
})

const quotaStatus = (quota, extra = {}) => ({
  models: new Array(17).fill({}),
  catalog: 'remote',
  configured: true,
  mode: 'session',
  quota,
  ...extra,
})

test('状态条只显余额与今日消耗，且任何取值都不超 24 字', () => {
  const cases = [
    { credits: 1234, used: 56, last: 12 },
    { credits: 0, used: 0, last: 0 },
    { credits: 1.25, used: 0.5, last: 0.25 },
    { credits: 9999.6, used: 9999.6, last: 9999.6 },
    { credits: 9_999_999, used: 9_999_999 },
    { credits: 999_999_999, used: 999_999_999 },
    { unlimited: true, used: 56 },
    { credits: 1234, used: 56, billing: true },
    { credits: 1234 },
  ]
  for (const locale of ['zh', 'en']) {
    for (const quota of cases) {
      const line = stripLine(quotaStatus(quota), locale)
      assert.ok(line.text.length <= 24, `${locale} ${JSON.stringify(quota)}: ${line.text}`)
      assert.ok(line.text.includes(locale === 'en' ? 'Bal' : '剩余'), line.text)
      // 本次消耗只在面板显示，状态条不再出现。
      assert.ok(!line.text.includes('本次'), line.text)
      assert.ok(!line.text.includes('计费中'), line.text)
    }
  }
  assert.equal(stripLine(quotaStatus({ credits: 3401, used: 9.02, last: 1.11 }), 'zh').text, '总积分剩余：3401 · 今日消耗：9.02')
  // 余额为 0 要显眼。
  assert.equal(stripLine(quotaStatus({ credits: 0, used: 5 }), 'zh').tone, 'warn')
})

test('计费中只在面板出现，状态条不受影响', () => {
  const status = quotaStatus({ credits: 1234, used: 56, billing: true })
  assert.equal(stripLine(status, 'zh').text, '总积分剩余：1234 · 今日消耗：56')
  const view = panelView(status, 'zh')
  const row = view.children.filter((child) => child.type === 'row').at(-1)
  assert.equal(row.children.at(-1).value, '计费中')
})

test('数值大到全称塞不下时换短标签，两段都保住', () => {
  const line = stripLine(quotaStatus({ credits: 999_999_999, used: 999_999_999 }), 'zh')
  assert.ok(line.text.length <= 24, line.text)
  assert.match(line.text, /剩余/)
  assert.match(line.text, /今日/)
  assert.ok(!line.text.includes('总积分剩余'), line.text)
})

test('API Key 模式与未拿到余额时，状态条退回模型数', () => {
  const key = stripLine(quotaStatus({ credits: 1234 }, { mode: 'api-key' }), 'zh')
  assert.equal(key.text, '17 个模型 · 在线')
  assert.equal(stripLine(quotaStatus(undefined), 'zh').text, '17 个模型 · 在线')
})

test('面板给出剩余/今日/本次三个指标与到期日，不再有套餐总量', () => {
  const view = panelView(quotaStatus({ credits: 150.5, used: 12, last: 3, expiresAt: Date.parse('2026-12-20T00:00:00+08:00') }), 'zh')
  const rows = view.children.filter((child) => child.type === 'row')
  const quotaRow = rows.at(-1)
  assert.deepEqual(quotaRow.children.map((metric) => metric.label), ['总积分剩余', '今日消耗', '本次消耗'])
  assert.deepEqual(quotaRow.children.map((metric) => metric.value), ['150', '12', '3'])
  const kv = view.children.filter((child) => child.type === 'keyValue').at(-1)
  assert.deepEqual(kv.items, [['最近到期', '2026-12-20']])
  assert.ok(!JSON.stringify(view).includes('套餐总量'))
})

test('积分查询失败在面板上是 warn，不是 bad——聊天照常能用', () => {
  const view = panelView(quotaStatus({ credits: 100, error: 'WorkBuddy 积分接口 HTTP 401' }), 'zh')
  const callout = view.children.find((child) => child.type === 'callout' && child.tone === 'warn')
  assert.ok(callout)
  assert.match(callout.text, /401/)
})

test('余额一律向下取整，不虚报', () => {
  const view = panelView(quotaStatus({ credits: 150.99, used: 0, last: 0.999 }), 'zh')
  const row = view.children.filter((child) => child.type === 'row').at(-1)
  assert.deepEqual(row.children.map((metric) => metric.value), ['150', '0', '0.99'])
  assert.equal(stripLine(quotaStatus({ credits: 9_999_999 }), 'zh').text, '总积分剩余：9.9M · 今日消耗：—')
})