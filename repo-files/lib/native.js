// dsh-go 原生层：这是插件在手机上唯一的配置入口。
//
// 为什么不能只靠设置页：
//   - App 的原生设置表单只能画固定字段（z.dict 的动态键画不出来）；
//   - `role('secret')` 只显示「是否已设置」，不让填写；`role('credential-ref')`
//     存的是引用名，不是密钥本体。
// 所以设置页只放「凭据名 + 模型覆盖」，登录与刷新放在面板里。
//
// 登录是设备码式的：面板点「账号登录」→ 立即返回一个 link 效果（App 会弹确认并显示域名）
// → 用户在浏览器完成授权 → 插件后台轮询到 token → 推状态让面板刷新。
//
// 桥接限制：状态条每插件 1 个、文字 ≤ 24 字；面板 ≤ 4 个、标题 ≤ 16 字；
// 回调 3 秒超时，慢活用 pending + result（最长 60 秒，但登录可能更久，所以用后台任务）。
import { panelView, stripLine } from './view.js'

export function installNative(ctx, { status, login, logout, reload, onStatusChange }) {
  const feeders = new Set()
  onStatusChange((snapshot) => {
    for (const push of feeders) push(snapshot)
  })

  const zh = (locale) => !(typeof locale === 'string' && locale.toLowerCase().startsWith('en'))

  /** 刷新目录：网络请求，用延后效果。 */
  const reloadEffect = (locale) => ({
    pending: { label: zh(locale) ? '正在刷新' : 'Reloading', timeoutMs: 30_000 },
    result: async (signal) => {
      const models = await reload(signal)
      return [
        { type: 'refresh', id: 'workbuddy' },
        { type: 'toast', text: zh(locale) ? `已刷新，${models.length} 个模型` : `${models.length} models` },
      ]
    },
  })

  ctx.inject(['dshGo'], (host) => {
    const go = host.dshGo

    go.strip('status', (scope, emit, caps) => {
      const push = (snapshot) => emit(stripLine(snapshot ?? status(), caps?.locale))
      push()
      feeders.add(push)
      return () => { feeders.delete(push) }
    })

    go.panel('workbuddy', {
      view: (scope, caps) => panelView(status(), caps?.locale),

      // 表单字段只在订阅建立时给一次：之后的状态推送用 JSON Merge Patch 只带状态字段，
      // 免得把用户正在输入的 Key 冲掉。
      data: (scope, emit) => {
        emit(initialData())
        const push = (snapshot) => emit(stateData(snapshot ?? status()))
        feeders.add(push)
        return () => { feeders.delete(push) }
      },

      actions: {
        // 账号登录：`link` 不能放在延后效果里（桥接只允许 insert/copy/toast/patch），
        // 否则会被静默丢弃，表现就是「点了没反应」。所以在 3 秒窗口内直接返回。
        // 创建登录会话是一次很快的 POST，轮询换令牌交给后台任务。
        login: async (_scope, event) => {
          const url = await login()
          return [
            { type: 'link', url },
            { type: 'toast', text: zh(event?.locale) ? '请在浏览器完成授权' : 'Finish sign-in in the browser' },
          ]
        },

        logout: (_scope, event) => ({
          pending: { label: zh(event?.locale) ? '正在退出' : 'Signing out', timeoutMs: 15_000 },
          result: async () => {
            await logout()
            return [
              { type: 'patch', data: { mode: 'none', configured: false, account: null, models: 0 } },
              { type: 'refresh', id: 'workbuddy' },
              { type: 'toast', text: zh(event?.locale) ? '已退出登录' : 'Signed out' },
            ]
          },
        }),

        reload: (_scope, event) => reloadEffect(event?.locale),
      },
    })

    /** 首次订阅：带上表单的初始值。 */
    function initialData() {
      const current = status()
      return {
        form: { apiKey: '' },
        ...stateData(current),
      }
    }

    /** 后续推送：只带状态，不带 form（patch 是合并语义，不会清掉输入框）。 */
    function stateData(current) {
      return {
        mode: current.mode,
        configured: current.configured,
        account: current.account ? (current.account.displayName ?? current.account.userId ?? '已登录') : null,
        pending: current.pending === true,
        keyRef: current.keyRef,
        models: current.models.length,
        catalog: current.catalog,
        error: current.error ?? null,
        quota: current.quota
          ? {
            credits: current.quota.credits ?? null,
            unlimited: current.quota.unlimited === true,
            used: current.quota.used ?? null,
            last: current.quota.last ?? null,
            billing: current.quota.billing === true,
            expiresAt: current.quota.expiresAt ?? null,
            error: current.quota.error ?? null,
          }
          : null,
      }
    }
  })
}
