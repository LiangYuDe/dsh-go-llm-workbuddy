// WorkBuddy 计费接口。与 chat 接口是**两套指纹**：这里必须用浏览器风格头
// （x-client-platform: web + origin/referer + 浏览器 UA），复用 CLI 指纹查不到积分。
// 只有账号登录能查；API Key 没有 billing 权限。
//
// 上游字段名在不同套餐/版本下不一致，所以按候选名依次取第一个可用值。

const DEFAULT_HOST = 'https://www.codebuddy.cn'
const ALLOWED_HOSTS = new Set(['codebuddy.cn', 'www.codebuddy.cn', 'workbuddy.cn', 'www.workbuddy.cn'])
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36'
const ENTERPRISE_EDITIONS = new Set(['ultimate', 'exclusive'])

const REMAINING_FIELDS = ['CycleCapacityRemainPrecise', 'CycleCapacityRemain', 'CapacityRemainPrecise', 'CapacityRemain']
const EXPIRY_FIELDS = ['CycleEndTime', 'PackageEndTime', 'DeductionEndTime', 'ExpiredTime', 'EndTime', 'ExpireTime']

const PAGE_SIZE = 100
const MAX_PAGES = 20
const TIMEOUT_MS = 12_000
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

/** 计费域名取自登录态，但只认官方几个 host——避免把令牌发到别处。 */
export function billingHost(session) {
  const value = session?.auth?.domain
  if (typeof value !== 'string' || !value.trim()) return DEFAULT_HOST
  try {
    const url = new URL(value.includes('://') ? value : `https://${value}`)
    if (url.protocol !== 'https:' || !ALLOWED_HOSTS.has(url.hostname.toLowerCase())) return DEFAULT_HOST
    return url.origin
  } catch {
    return DEFAULT_HOST
  }
}

function billingHeaders(session, host, enterpriseId) {
  const token = session?.auth?.accessToken
  if (typeof token !== 'string' || !token.trim()) throw new Error('WorkBuddy 登录令牌为空')
  const headers = {
    accept: 'application/json, text/plain, */*',
    'content-type': 'application/json',
    'x-client-platform': 'web',
    origin: host,
    referer: `${host}/profile/plans-usage`,
    authorization: `Bearer ${token.trim()}`,
    'user-agent': BROWSER_UA,
  }
  const domain = session?.auth?.domain
  if (typeof domain === 'string' && domain.trim()) headers['x-domain'] = domain.trim()
  const userId = session?.account?.userId
  if (typeof userId === 'string' && userId.trim()) headers['x-user-id'] = userId.trim()
  if (enterpriseId) {
    headers['x-enterprise-id'] = String(enterpriseId)
    headers['x-tenant-id'] = String(enterpriseId)
  }
  return headers
}

function timeoutSignal(timeoutMs, external) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return external ? AbortSignal.any([external, timeout]) : timeout
}

async function readJson(response, action) {
  const raw = await response.text()
  if (Buffer.byteLength(raw) > MAX_RESPONSE_BYTES) throw new Error(`${action}响应超过 4 MiB`)
  if (!raw.trim()) throw new Error(`${action}返回空响应（HTTP ${response.status}）`)
  let payload
  try {
    payload = JSON.parse(raw)
  } catch (error) {
    throw new Error(`${action}返回了无法解析的数据`, { cause: error })
  }
  if (!response.ok) throw new Error(`${action} HTTP ${response.status}: ${raw.slice(0, 160)}`)
  if (payload?.code !== undefined && payload.code !== null && payload.code !== 0) {
    throw new Error(`${action}失败（${payload.msg ?? payload.message ?? `code=${payload.code}`}）`)
  }
  return payload
}

async function postJson(url, session, body, action, options = {}) {
  const response = await (options.fetchImpl ?? globalThis.fetch)(url, {
    method: 'POST',
    // 计费请求带令牌，跟随重定向会把 Authorization 送到别的 host。
    redirect: 'error',
    headers: billingHeaders(session, options.host, options.enterpriseId),
    body: JSON.stringify(body),
    signal: timeoutSignal(options.timeoutMs ?? TIMEOUT_MS, options.signal),
  })
  return readJson(response, action)
}

const firstNumber = (value, fields) => {
  for (const field of fields) {
    const raw = value?.[field]
    if (raw === undefined || raw === null || raw === '') continue
    const number = Number(raw)
    if (Number.isFinite(number)) return number
  }
  return undefined
}

/** 上游时间既有秒/毫秒时间戳，也有不带时区的 'YYYY-MM-DD HH:mm:ss'（东八区）。 */
export function parseTimestamp(value) {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'number' || /^\d+(?:\.\d+)?$/.test(String(value).trim())) {
    const number = Number(value)
    if (!Number.isFinite(number) || number <= 0) return undefined
    return number < 1e12 ? Math.round(number * 1000) : Math.round(number)
  }
  const text = String(value).trim().replace(/^(\d{4}-\d\d-\d\d)\s+/, '$1T')
  const withZone = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?$/.test(text)
    ? `${text}+08:00`
    : /^\d{4}-\d\d-\d\d$/.test(text) ? `${text}T00:00:00+08:00` : text
  const parsed = Date.parse(withZone)
  return Number.isFinite(parsed) ? parsed : undefined
}

const firstTimestamp = (value, fields) => {
  for (const field of fields) {
    const parsed = parseTimestamp(value?.[field])
    if (parsed !== undefined) return parsed
  }
  return undefined
}

const accountsOf = (payload) => [
  payload?.data?.Response?.Data?.Accounts,
  payload?.data?.data?.Response?.Data?.Accounts,
  payload?.data?.accounts,
  payload?.data?.data?.accounts,
  payload?.Response?.Data?.Accounts,
].find(Array.isArray) ?? []

const round2 = (value) => Number(value.toFixed(2))

const pad2 = (value) => String(value).padStart(2, '0')

/** 上游要本地时间字符串，不是 ISO。 */
function localDateTime(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
    + ` ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

function creditResourceBody(now = new Date()) {
  const end = new Date(now.getTime())
  end.setFullYear(end.getFullYear() + 101)
  return {
    PageNumber: 1,
    PageSize: 100,
    ProductCode: 'p_tcaca',
    Status: [0, 3],
    PackageEndTimeRangeBegin: localDateTime(now),
    PackageEndTimeRangeEnd: localDateTime(end),
  }
}

async function personalCredits(session, host, options) {
  const payload = await postJson(`${host}/v2/billing/meter/get-user-resource`, session, creditResourceBody(), 'WorkBuddy 积分接口', { ...options, host })
  const accounts = accountsOf(payload)
  let credits = 0
  let expiresAt
  for (const account of accounts) {
    const remaining = firstNumber(account, REMAINING_FIELDS)
    if (remaining === undefined) continue
    credits += remaining
    const expiry = firstTimestamp(account, EXPIRY_FIELDS)
    if (expiry !== undefined && (expiresAt === undefined || expiry < expiresAt)) expiresAt = expiry
  }
  return { credits: round2(credits), unlimited: false, expiresAt }
}

async function enterpriseIdOf(session, host, options) {
  if (!session?.account?.userId) return ''
  const response = await (options.fetchImpl ?? globalThis.fetch)(`${host}/console/accounts`, {
    method: 'GET',
    redirect: 'error',
    headers: billingHeaders(session, host),
    signal: timeoutSignal(8_000, options.signal),
  })
  const payload = await readJson(response, 'WorkBuddy 企业账号接口')
  const first = Array.isArray(payload?.data?.accounts) ? payload.data.accounts[0] : undefined
  return typeof first?.enterpriseId === 'string' ? first.enterpriseId.trim() : ''
}

async function enterpriseCredits(session, host, enterpriseId, options) {
  const payload = await postJson(`${host}/v2/billing/meter/get-enterprise-user-usage`, session, {}, 'WorkBuddy 企业积分接口', { ...options, host, enterpriseId })
  const data = [payload?.data, payload?.data?.data, payload?.data?.Response?.Data, payload]
    .find((value) => value && typeof value === 'object' && ('limitNum' in value || 'LimitNum' in value))
  const limit = Number(data?.limitNum ?? data?.LimitNum)
  if (!Number.isFinite(limit)) throw new Error('WorkBuddy 企业积分接口返回数据无法解析')
  const expiresAt = firstTimestamp(data, ['cycleResetTime', 'CycleResetTime', 'CycleResetTimeMs'])
  // -1 是不限量套餐，不能当成负余额。
  if (limit === -1) return { credits: undefined, unlimited: true, expiresAt }
  const used = Number(data?.credit ?? data?.Credit)
  return {
    credits: round2(Math.max(0, limit - (Number.isFinite(used) ? used : 0))),
    unlimited: false,
    expiresAt,
  }
}

/**
 * 今日请求消耗合计。分页有上限：手机上不为了凑总数把整天记录翻完。
 * 「本次消耗」由调用方比较两次合计的增量得出，所以这里不需要逐条时间。
 */
export async function fetchUsage(session, options = {}) {
  const host = options.host ?? billingHost(session)
  const now = new Date()
  const start = new Date(now.getTime())
  start.setHours(0, 0, 0, 0)
  const records = []
  let expected
  let fetched = 0
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const payload = await postJson(`${host}/billing/meter/get-user-request-usage`, session, {
      startTime: localDateTime(start),
      endTime: localDateTime(now),
      pageNum: page,
      pageSize: PAGE_SIZE,
    }, 'WorkBuddy 用量接口', { ...options, host, timeoutMs: options.timeoutMs ?? 8_000 })
    const data = payload?.data
    const rows = Array.isArray(data?.data) ? data.data : Array.isArray(data?.rows) ? data.rows : []
    if (expected === undefined) {
      const total = Number(data?.total)
      expected = Number.isSafeInteger(total) && total >= 0 ? total : rows.length
    }
    if (rows.length === 0) break
    for (const row of rows) {
      const credit = Number(row?.credit ?? row?.Credit ?? 0)
      if (!Number.isFinite(credit) || credit < 0) continue
      records.push(credit)
    }
    fetched += rows.length
    if (fetched >= expected || rows.length < PAGE_SIZE) break
  }
  return { used: round2(records.reduce((sum, credit) => sum + credit, 0)), count: records.length }
}

/**
 * 余额与用量各自独立失败：一个查不到不该让另一个也显示不出来。
 * @returns {Promise<{ credits?: number, unlimited: boolean, expiresAt?: number,
 *                     used?: number, creditError?: string, usageError?: string }>}
 */
export async function fetchQuota(session, options = {}) {
  const host = billingHost(session)
  const account = session?.account ?? {}
  const result = { unlimited: false }
  try {
    const enterpriseId = typeof account.enterpriseId === 'string' ? account.enterpriseId.trim() : ''
    const edition = typeof account.type === 'string' && ENTERPRISE_EDITIONS.has(account.type.toLowerCase())
    if (enterpriseId || edition) {
      const resolved = enterpriseId || await enterpriseIdOf(session, host, { ...options, host })
      if (!resolved) throw new Error('企业账号缺少 enterpriseId')
      Object.assign(result, await enterpriseCredits(session, host, resolved, options))
    } else {
      Object.assign(result, await personalCredits(session, host, options))
    }
  } catch (error) {
    result.creditError = error instanceof Error ? error.message : String(error)
  }
  try {
    const usage = await fetchUsage(session, { ...options, host })
    result.used = usage.used
  } catch (error) {
    result.usageError = error instanceof Error ? error.message : String(error)
  }
  return result
}