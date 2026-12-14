// 用 dsh-go 自己的测试宿主验证原生层：它跑的就是桥接的解析代码，
// 所以 handler 返回的效果、视图、数据推送合不合规，和线上一致。
//
// 需要 dsh-go 源码里的 sdk/plugin-kit（本机在 _repos/dsh-Go），
// 找不到就跳过，不让这个测试卡住普通开发。
import assert from 'node:assert/strict'
import { test } from 'node:test'

const KIT = new URL('../../dsh-Go/sdk/plugin-kit/lib/testing.js', import.meta.url)
const EFFECTS = new URL('../../dsh-Go/sdk/plugin-kit/lib/effect-check.js', import.meta.url)
let createTestHost
let checkEffects
try {
  ({ createTestHost } = await import(KIT.href))
  ;({ checkEffects } = await import(EFFECTS.href))
} catch {
  createTestHost = undefined
}

const PLUGIN_DIR = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const skip = createTestHost === undefined ? '需要 dsh-go 源码里的 sdk/plugin-kit' : false

test('原生层：状态条、面板、胶囊在真实桥接语义下都合规', { skip }, async () => {
  const { apply } = await import('../lib/index.js')
  const host = createTestHost({ dir: decodeURIComponent(PLUGIN_DIR) })
  apply(host.ctx, { providers: {} })

  // 没有 llm 服务：provider 一侧没装载，原生层仍要给出「尚未就绪」而不是崩。
  assert.ok(host.contributions(), '桥接应收到贡献清单')

  const view = await host.view('workbuddy', {})
  assert.ok(view?.view, '面板应能取到视图')
  const source = view.view.children[0].children[1].value
  assert.equal(source === '尚未就绪' || source === 'not ready', true, `未装载时应显示未就绪，实际 ${source}`)

  assert.ok(host.subscribe('status', {}), '状态条应能订阅')

  // 未装载时点刷新目录：应报错而不是静默成功。
  const reload = await host.invoke('workbuddy', { surface: 'panel', action: 'reload', locale: 'zh-CN' })
  assert.ok(reload.pending, '刷新目录应走延后结果')
  assert.deepEqual(await reload.settled, { t: 'void', reason: 'error' })
})

test('原生层：没有 dshGo 桥接的主机上不报错', { skip }, async () => {
  const { apply } = await import('../lib/index.js')
  const host = createTestHost({ dir: decodeURIComponent(PLUGIN_DIR), bridge: false })
  assert.doesNotThrow(() => apply(host.ctx, { providers: {} }))
})

test('登录动作必须直接返回 link，不能放进延后结果', { skip }, () => {
  // 这是真机上「点了没反应」的根因：桥接的 DEFERRED_TYPES 只有 insert/copy/toast/patch，
  // 把 link 放进 pending.result 会被静默丢弃。用桥接自己的校验器锁住这一点。
  const direct = checkEffects([{ type: 'link', url: 'https://copilot.tencent.com/login?state=x' }])
  assert.deepEqual(direct.issues, [], '直接返回的 link 必须合法')
  assert.equal(direct.violation, false)
  assert.equal(direct.effects.length, 1)

  const deferred = checkEffects([{ type: 'link', url: 'https://copilot.tencent.com/login?state=x' }], { deferred: true })
  assert.equal(deferred.violation, true, '延后返回的 link 会被桥接判违规')
  assert.deepEqual(deferred.effects, [], '延后返回的 link 会被丢弃')
})

test('面板 login 动作在真实宿主里返回合法的 link 效果', { skip }, async (t) => {
  // 用本地假上游：真上游会进入 10 分钟轮询，测试进程退不出去。
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async (input) => {
    const url = String(input)
    if (url.includes('/auth/state')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { state: 'st-test', authUrl: 'https://copilot.tencent.com/login?platform=CLI&state=st-test' },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    // 登录轮询：一直等，模拟用户还没在浏览器里授权。
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }

  const { apply } = await import('../lib/index.js')
  const host = createTestHost({ dir: decodeURIComponent(PLUGIN_DIR) })
  apply(host.ctx, { providers: {} })

  const result = await host.invoke('workbuddy', { surface: 'panel', action: 'login', locale: 'zh-CN' })
  const link = result.effects.find((effect) => effect.type === 'link')
  assert.ok(link, `必须返回 link，实际 ${JSON.stringify(result.effects)}`)
  assert.match(link.url, /^https:\/\/copilot\.tencent\.com\//)
  assert.deepEqual(result.issues, [], '不能有 effect 违规')

  // 顺手确认页面状态切到「等待授权」：这是用户点完登录应该看到的反馈。
  const view = await host.view('workbuddy', {})
  const status = view.view.children[0].children[0]
  assert.equal(status.type, 'metric')
})
