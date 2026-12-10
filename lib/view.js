// 原生视图：纯函数，输入 status() 快照，输出组件树。
//
// 面板根节点写 `v: 2`，因为要用 form / textField（App 唯一能填值的地方）。
// 其余组件都在白名单内。上限：面板 32 KiB / 120 节点 / 8 层 / 32 个输入框；
// 状态条文字 ≤ 24 字。
//
// 登录态比 API Key 重要：免费版账号生成不了 Key，只能走账号登录。

const WORDS = {
  zh: {
    title: 'WorkBuddy 中国区',
    models: '可用模型',
    source: '目录来源',
    account: '登录账号',
    mode: '凭据',
    modeSession: '账号登录',
    modeKey: 'API Key',
    modeNone: '未配置',
    remote: '在线目录',
    fallback: '内置兜底',
    pending: '尚未就绪',
    signedIn: '已登录',
    notSignedIn: '未登录',
    waiting: '等待授权',
    signingIn: '账号登录',
    signOut: '退出登录',
    signed: '已登录',
    noModels: '暂无可用模型，先登录账号',
    reload: '刷新目录',
    images: '识图',
    reasoning: '思考',
    sessionHint: '免费版账号也能用；点登录后在浏览器完成授权即可',
    keyLabel: 'API Key（需要标准版以上）',
    keyHint: '粘贴 API Key，保存后立即验证',
    save: '保存并验证',
    clear: '清除',
    strip: (count, remote) => `${count} 个模型 · ${remote ? '在线' : '兜底'}`,
    stripSignedOut: '未登录',
  },
  en: {
    title: 'WorkBuddy (CN)',
    models: 'Models',
    source: 'Catalog',
    account: 'Account',
    mode: 'Credential',
    modeSession: 'Account',
    modeKey: 'API key',
    modeNone: 'not configured',
    remote: 'live',
    fallback: 'built-in',
    pending: 'not ready',
    signedIn: 'signed in',
    notSignedIn: 'not signed in',
    waiting: 'waiting for auth',
    signingIn: 'Sign in',
    signOut: 'Sign out',
    signed: 'Signed in',
    noModels: 'No models yet — sign in first',
    reload: 'Reload',
    images: 'Images',
    reasoning: 'Thinking',
    sessionHint: 'Works on the free plan; finish sign-in in the browser',
    keyLabel: 'API key (paid plans)',
    keyHint: 'Paste an API key; saving verifies it',
    save: 'Save and verify',
    clear: 'Clear',
    strip: (count, remote) => `${count} models · ${remote ? 'live' : 'built-in'}`,
    stripSignedOut: 'Not signed in',
  },
}

export function words(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('en') ? WORDS.en : WORDS.zh
}

const compact = (value) => {
  if (!Number.isFinite(value) || value <= 0) return '—'
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`
  if (value >= 1000) return `${Math.round(value / 1000)}K`
  return String(value)
}

function catalogLabel(status, w) {
  if (status?.catalog === 'remote') return w.remote
  if (status?.catalog === 'fallback') return w.fallback
  return w.pending
}

function modeLabel(status, w) {
  if (status?.mode === 'session') return w.modeSession
  if (status?.mode === 'api-key') return w.modeKey
  return w.modeNone
}

/** 状态条一行，≤ 24 字。 */
export function stripLine(status, locale) {
  const w = words(locale)
  // 等待授权时先报等待：这时 configured 还是 false，先说「未登录」会让人以为点错了。
  if (status?.pending) return { icon: 'pending', text: w.waiting, tone: 'info' }
  if (!status?.configured) return { icon: 'model', text: w.stripSignedOut, tone: 'muted' }
  const count = status?.models?.length ?? 0
  return {
    icon: 'model',
    text: w.strip(count, status?.catalog === 'remote'),
    ...(count === 0 ? { tone: 'warn' } : {}),
  }
}

/**
 * 面板视图。
 * @param {{ models: any[], catalog: string, configured: boolean, mode: string,
 *           account?: object, pending?: boolean, keyRef: string, error?: string }} status
 * @param {string} [locale]
 */
export function panelView(status, locale) {
  const w = words(locale)
  const models = Array.isArray(status?.models) ? status.models : []
  const signedIn = status?.mode === 'session' && status?.configured
  const accountName = status?.account?.displayName ?? status?.account?.userId

  const children = [
    {
      type: 'row',
      children: [
        { type: 'metric', label: w.models, value: models.length, tone: models.length > 0 ? 'good' : 'warn' },
        { type: 'metric', label: w.source, value: catalogLabel(status, w) },
        { type: 'metric', label: w.mode, value: modeLabel(status, w) },
      ],
    },
    {
      type: 'keyValue',
      items: [
        [w.account, signedIn ? (accountName ?? w.signed) : (status?.pending ? w.waiting : w.notSignedIn)],
      ],
    },
  ]

  if (typeof status?.error === 'string' && status.error.length > 0) {
    children.push({ type: 'callout', text: status.error.slice(0, 300), tone: 'bad' })
  }

  // 账号登录：主路径（免费版也能用）。
  if (!signedIn) {
    children.push({ type: 'text', text: w.sessionHint, tone: 'muted' })
    children.push({
      type: 'actions',
      items: [{ label: w.signingIn, action: 'login', icon: 'account' }],
    })
  }

  // 模型列表
  children.push(
    models.length > 0
      ? {
        type: 'list',
        items: models.slice(0, 30).map((model) => ({
          title: model.name ?? model.id,
          subtitle: [model.images ? w.images : null, model.reasoning ? w.reasoning : null].filter(Boolean).join(' · ') || undefined,
          trailing: compact(model.contextWindow),
          icon: 'model',
        })),
      }
      : { type: 'callout', text: w.noModels, tone: 'warn' },
  )

  // 操作。v2 视图里 actions 的 style 由 App 保留（会被忽略），所以不写。
  const actions = [{ label: w.reload, action: 'reload', icon: 'refresh' }]
  if (signedIn) actions.push({ label: w.signOut, action: 'logout', icon: 'power' })
  children.push({ type: 'actions', items: actions })

  return { v: 2, type: 'stack', title: w.title, children }
}
