// 设置层。
//
// 两个约束决定了这里的形状：
//   1. App 的原生设置表单只能画固定字段名（z.dict 生成的动态键它画不出来），
//      所以路由固定为一个 provider，配置是扁平的，不用 `providers` 字典。
//   2. `role('secret')` 在 App 里只显示「是否已设置」、不让填写，`role('credential-ref')`
//      存的是「引用名」而不是密钥本身。密钥本体由面板写进 ctx.credentials，
//      配置里只留引用名。
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import z from '@deepseek-ai/schemastery'

export const PROVIDER = 'workbuddy-cn'
export const DEFAULT_KEY_REF = 'WORKBUDDY_API_KEY'
/** 兼容旧插件/旧环境变量。 */
export const LEGACY_KEY_REF = 'CODEBUDDY_API_KEY'

const modelEntry = z.object({
  id: z.string().required(),
  name: z.string(),
  contextWindow: z.number().step(1).min(1),
  maxTokens: z.number().step(1).min(1),
  input: z.array(z.union(['text', 'image'])),
})

export const Config = makeConfig()

/**
 * `.volatile()` 只在新版 schemastery（DSH 0.2.x）有；0.1.x 用的是 3.18，
 * 没有这个方法。没有它就退化成普通字段——设置改动要重启引擎，功能本身不受影响。
 * 用特性检测而不是版本号判断，免得以后再换一版又炸。
 */
function makeConfig() {
  const schema = z.object({
    /** 凭据引用名；App 设置页可改，密钥本体在面板里填。 */
    apiKeyRef: z.string().role('credential-ref').default(DEFAULT_KEY_REF)
      .description({ zh: '保存 WorkBuddy API Key 的凭据名', en: 'Credential name holding the WorkBuddy API key' }),
    /** 模型覆盖；留空表示跟随在线目录。 */
    models: z.array(modelEntry).default([])
      .description({ zh: '留空则跟随 WorkBuddy 在线模型目录', en: 'Empty follows the online WorkBuddy catalog' }),
  })
  return typeof schema.volatile === 'function' ? schema.volatile() : schema
}

/** 读当前设置（兼容 Volatile 与普通对象）。 */
export function readConfig(config) {
  const raw = typeof config?.get === 'function' ? config.get() : config
  const value = raw ?? {}
  const named = typeof value.apiKeyRef === 'string' && value.apiKeyRef.trim() ? value.apiKeyRef.trim() : DEFAULT_KEY_REF
  return {
    apiKeyRef: named,
    // credentialRef() 会校验命名；非法名字回落到默认，避免把用户打错的名字带上游。
    keyRef: safeRef(named),
    models: Array.isArray(value.models) ? value.models : [],
  }
}

function safeRef(name) {
  try {
    return credentialRef(name)
  } catch {
    return credentialRef(DEFAULT_KEY_REF)
  }
}
