// WorkBuddy 账号令牌登录。
//
// 与 API Key 是两条独立的凭据路径：
//   API Key  → authorization: Bearer <key> + x-api-key（Key 长期有效，但要付费版才能生成）
//   令牌登录 → authorization: Bearer <accessToken> + 账号维度头（X-User-Id 等），
//              accessToken 2 小时左右过期，靠 refreshToken 续期
//
// 免费版账号生成不了 API Key（页面上写「标准版以上用户可用」），所以令牌登录是主要路径。
// 登录流程是设备码式的：创建 state → 打开 authUrl 让用户登录 → 轮询换 token → 拉账号信息。
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { codeBuddyHeaders } from './upstream.js'

const BASE_URL = 'https://copilot.tencent.com/v2/plugin'
const REFRESH_AHEAD_MS = 2 * 60_000
const POLL_INTERVAL_MS = 1500
const LOGIN_TIMEOUT_MS = 10 * 60_000
const ACCOUNT_TIMEOUT_MS = 60_000

/** 登录前没有身份，需要显式说明不读账号头。 */
const NO_ACCOUNT = {
  'X-No-Authorization': 'true',
  'X-No-User-Id': 'true',
  'X-No-Enterprise-Id': 'true',
  'X-No-Department-Info': 'true',
}
const NO_ID = {
  'X-No-User-Id': 'true',
  'X-No-Enterprise-Id': 'true',
  'X-No-Department-Info': 'true',
}

const headersOf = (extra) => ({
  accept: 'application/json',
  'content-type': 'application/json',
  ...codeBuddyHeaders(),
  ...extra,
})

async function call(path, { method = 'GET', extraHeaders, body, signal, action }) {
  let response
  try {
    response = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: headersOf(extraHeaders),
      ...(body === undefined ? {} : { body }),
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw new Error(`${action}已取消`, { cause: error })
    throw new Error(`${action}无法连接 WorkBuddy`, { cause: error })
  }
  let payload
  try {
    payload = await response.json()
  } catch (error) {
    throw new Error(`${action}返回了无法解析的数据`, { cause: error })
  }
  if (!response.ok || payload?.code !== 0) {
    const detail = payload?.message ?? payload?.msg ?? response.status
    throw new Error(`${action}失败（${detail}）`)
  }
  return payload.data
}

/** 等用户在某处完成授权：一直轮询到拿到数据、超时或被取消。 */
async function poll(path, { extraHeaders, timeoutMs, signal, action }) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    // ref: false —— 轮询定时器不该把 Node 进程钉住。用户可能永远不完成授权，
    // 引擎退出时也不该因为这里而卡着。
    await delay(POLL_INTERVAL_MS, undefined, { signal, ref: false })
    let response
    try {
      response = await fetch(`${BASE_URL}${path}`, { headers: headersOf(extraHeaders), signal })
    } catch (error) {
      if (signal?.aborted) throw new Error(`${action}已取消`, { cause: error })
      continue
    }
    let payload
    try {
      payload = await response.json()
    } catch {
      continue
    }
    if (response.ok && payload?.code === 0 && payload.data) return payload.data
    // 401/403 是明确的拒绝，继续轮询没有意义。
    if (response.status === 401 || response.status === 403) {
      throw new Error(`${action}失败（${payload?.message ?? payload?.msg ?? response.status}）`)
    }
  }
  throw new Error(`${action}超时`)
}

/** 从 JWT 或返回体里凑出账号信息。 */
function normalizeAccount(source, auth) {
  const sources = [source, source?.account, source?.user, source?.userInfo, source?.profile, source?.data]
    .filter((value) => value && typeof value === 'object')
  const read = (...keys) => {
    for (const object of sources) {
      for (const key of keys) {
        const value = object?.[key]
        if (typeof value === 'string' && value.trim()) return value.trim()
        if (typeof value === 'number' && Number.isFinite(value)) return String(value)
      }
    }
    return undefined
  }
  let claims = {}
  try {
    const payload = String(auth?.accessToken ?? '').split('.')[1]
    if (payload) claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch { /* 不是 JWT 就只靠返回体 */ }

  const userId = read('userId', 'uid', 'user_id', 'id') ?? claims.userId ?? claims.uid ?? claims.sub
  const enterpriseId = read('enterpriseId', 'tenantId', 'enterprise_id', 'tenant_id')
    ?? claims.enterpriseId ?? claims.tenantId
  const email = read('email', 'mail', 'emailAddress') ?? claims.email
  const displayName = read('displayName', 'name', 'nickname', 'username', 'accountName')
    ?? claims.displayName ?? claims.name ?? claims.nickname ?? email
  return {
    ...(userId ? { userId } : {}),
    ...(enterpriseId ? { enterpriseId } : {}),
    ...(email ? { email } : {}),
    ...(displayName ? { displayName } : {}),
  }
}

function withExpiry(auth, now = Date.now()) {
  const next = { ...auth }
  if (!next.expiresAt && Number.isFinite(next.expiresIn)) next.expiresAt = now + next.expiresIn * 1000
  if (!next.refreshExpiresAt && Number.isFinite(next.refreshExpiresIn)) {
    next.refreshExpiresAt = now + next.refreshExpiresIn * 1000
  }
  return next
}

/** 账号维度头：令牌模式下每次请求都要带，否则上游认不出是谁。 */
export function accountHeaders(session) {
  const account = session?.account ?? {}
  return {
    ...(account.userId ? { 'X-User-Id': account.userId } : {}),
    ...(account.enterpriseId ? { 'X-Enterprise-Id': account.enterpriseId, 'X-Tenant-Id': account.enterpriseId } : {}),
    ...(session?.auth?.domain ? { 'X-Domain': session.auth.domain } : {}),
  }
}

export function sessionIdOf(session) {
  const account = session?.account ?? {}
  if (account.userId) return `user:${account.userId}`
  if (account.email) return `email:${account.email}`
  const token = session?.auth?.refreshToken ?? session?.auth?.accessToken
  if (!token) throw new Error('WorkBuddy 登录会话缺少账号标识')
  return `token:${createHash('sha256').update(token).digest('hex').slice(0, 16)}`
}

/** 快到期就续：留 2 分钟余量，避免请求正好卡在边界。 */
export function needsRefresh(session, now = Date.now()) {
  const expiresAt = Number(session?.auth?.expiresAt)
  if (Number.isFinite(expiresAt)) return expiresAt - REFRESH_AHEAD_MS <= now
  try {
    const payload = JSON.parse(Buffer.from(String(session.auth.accessToken).split('.')[1], 'base64url').toString('utf8'))
    return Number.isFinite(payload.exp) ? payload.exp * 1000 - REFRESH_AHEAD_MS <= now : true
  } catch {
    return true
  }
}

/** 规范化成一个可存的会话；缺字段就报错，别存半截。 */
export function normalizeSession(raw) {
  const auth = withExpiry(raw?.auth ?? {})
  if (!auth.accessToken || !auth.refreshToken) throw new Error('WorkBuddy 登录凭据不完整，请重新登录')
  const session = { auth, account: normalizeAccount(raw?.account, auth) }
  return { ...session, id: raw?.id ?? sessionIdOf(session), label: raw?.label ?? labelOf(session) }
}

function labelOf(session) {
  const account = session.account ?? {}
  return account.displayName ?? account.email ?? account.userId ?? 'WorkBuddy 账号'
}

export function serializeSession(session) {
  return JSON.stringify({ version: 1, auth: session.auth, account: session.account })
}

/**
 * 读已存储的登录态。两种历史形状都认：
 *   1) 原插件的账号列表 { version, activeId, sessions: [...] }
 *   2) 单会话 { version, auth, account }
 */
export function parseSession(value) {
  let parsed
  try {
    parsed = JSON.parse(value)
  } catch (error) {
    throw new Error('WorkBuddy 登录凭据已损坏，请重新登录', { cause: error })
  }
  if (Array.isArray(parsed?.sessions)) {
    const active = parsed.sessions.find((entry) => entry.id === parsed.activeId) ?? parsed.sessions[0]
    if (!active) throw new Error('WorkBuddy 登录账号列表为空，请重新登录')
    return normalizeSession(active)
  }
  return normalizeSession(parsed)
}

/**
 * 设备码登录，拆成两段，因为调用方（面板）必须在 3 秒内把授权地址交出去：
 *   - `authUrl`：创建会话后立刻 resolve，拿到地址就能返回 link 效果；
 *   - `session`：轮询到用户完成授权后 resolve。
 * 两者都要挂 catch，否则未处理的 rejection 会打崩进程。
 *
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {{ authUrl: Promise<string>, session: Promise<object> }}
 */
export function login({ signal } = {}) {
  let resolveUrl
  let rejectUrl
  const authUrl = new Promise((resolve, reject) => { resolveUrl = resolve; rejectUrl = reject })
  // 调用方可能只关心 session；给 authUrl 挂一个空 catch，避免「没人 await」时变成 unhandled。
  authUrl.catch(() => {})

  const session = (async () => {
    const state = await call('/auth/state?platform=CLI', {
      method: 'POST', extraHeaders: NO_ACCOUNT, body: '{}', signal, action: '创建登录会话',
    })
    if (!state?.state || !state?.authUrl) throw new Error('登录接口没有返回授权地址')
    resolveUrl(state.authUrl)

    const auth = withExpiry(await poll(`/auth/token?state=${encodeURIComponent(state.state)}`, {
      extraHeaders: NO_ACCOUNT, timeoutMs: LOGIN_TIMEOUT_MS, signal, action: '等待登录',
    }))
    if (!auth.accessToken || !auth.refreshToken) throw new Error('登录接口没有返回完整令牌')

    // 账号信息拿不到不算失败：令牌本身已经能用，只是显示名退化成 ID。
    let account
    try {
      account = await poll(`/login/account?state=${encodeURIComponent(state.state)}`, {
        extraHeaders: { ...accountHeaders({ auth }), authorization: `Bearer ${auth.accessToken}`, ...NO_ID },
        timeoutMs: ACCOUNT_TIMEOUT_MS, signal, action: '获取账号信息',
      })
    } catch { /* 忽略 */ }

    return normalizeSession({ auth, account: normalizeAccount(account, auth) })
  })()
  // 创建会话就失败时，authUrl 永远不会有值，必须一起 reject。
  session.catch((error) => rejectUrl(error))

  return { authUrl, session }
}

/** 续期。返回新会话；失败就把原错误抛出去，让上层提示重新登录。 */
export async function refresh(session, signal) {
  if (!session?.auth?.refreshToken) throw new Error('登录会话缺少刷新令牌，请重新登录')
  const auth = await call('/auth/token/refresh', {
    method: 'POST',
    extraHeaders: {
      ...accountHeaders(session),
      'X-Refresh-Token': session.auth.refreshToken,
      'X-Auth-Refresh-Source': 'plugin',
    },
    body: '{}',
    signal,
    action: '刷新登录令牌',
  })
  const fresh = withExpiry(auth)
  const merged = { ...session.auth, ...fresh, refreshToken: fresh?.refreshToken ?? session.auth.refreshToken }
  if (!merged.accessToken) throw new Error('刷新接口没有返回访问令牌')
  return normalizeSession({ ...session, auth: merged, account: normalizeAccount(session.account, merged) })
}
