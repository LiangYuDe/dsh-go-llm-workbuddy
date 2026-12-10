# dsh-go-llm-workbuddy

在 **dsh-go 手机 App** 里使用 WorkBuddy（CodeBuddy）中国区模型的插件。

dsh-go版本：1.8.0
装上之后：`设置 › 模型` 出现 **WorkBuddy 中国区**；在插件面板点「账号登录」，
浏览器授权一次，回手机就能选模型开聊。**不需要 API Key，免费版账号也能用。**

> 第三方适配工具，与 WorkBuddy / DeepSeek 官方无关。只能使用你本人或组织授权的账号。

---

## 一、为什么是「账号登录」而不是 API Key

WorkBuddy 的访问密钥页写着「该功能为标准版以上用户可用」——**免费版账号生成不了 API Key**。
所以本插件的主路径是账号令牌登录，API Key 只作为付费版用户的备选。

| | 账号登录（主路径） | API Key（备选） |
|---|---|---|
| 谁能用 | 所有人，含免费版 | 标准版及以上 |
| 有效期 | accessToken 约 2 小时，refreshToken 自动续 | 长期 |
| 在哪配 | 插件面板点「账号登录」 | 插件设置里填凭据名后需自行写入 |

---

## 二、手机上怎么用

### 1. 安装

**方式 A：从本地导入（最简单）**

1. 把 `dsh-go-llm-workbuddy-0.1.7.tgz` 传到手机（微信/QQ/数据线均可）。
2. App：`设置 › 插件 › 已安装 › 从本地导入`，选中这个 tgz。
3. 核对包名，点**安装**。

**方式 B：在 App 的「终端」里装**

```sh
mkdir -p /root/.dsh/dsh-go/plugins
dsh plugin --profile web add /root/.dsh/dsh-go/plugins/dsh-go-llm-workbuddy
```

### 2. 登录账号

进 `设置 › 插件 › WorkBuddy`（或对话详情 › 插件页签）：

1. 点 **账号登录**。
2. App 弹出链接确认，点允许 → 浏览器打开 `copilot.tencent.com` 授权页。
3. 用你的 WorkBuddy 账号登录并确认授权。
4. 回到 App：状态条从「等待授权」变成「N 个模型 · 在线」，面板显示你的账号名。

登录态由插件后台轮询获取，**不需要你复制粘贴任何东西**。令牌会写进引擎的凭据存储
（`WORKBUDDY_LOGIN_SESSION`），2 小时到期前自动续期，不用管。

### 3. 选模型开聊

`设置 › 模型` 里选 **WorkBuddy 中国区**，再选具体模型。有思考档位的模型会出现「思考深度」。

实测账号可见模型（随账号权限变化）：`hy4std`、`hy4flash`、`deepseek-v4.1-flash`、
`deepseek-v4-pro`、`glm-5.4` / `5.3` / `5.2`、`kimi-k3.1-pro`、`minimax-m4` / `m3.1` 等。

---

## 三、界面上有什么

| 位置 | 内容 |
|---|---|
| 输入框上方状态条 | 未登录显示「未登录」；授权中显示「等待授权」；已就绪显示 `N 个模型 · 在线/兜底` |
| 插件面板 | 模型数 / 目录来源 / 凭据类型、登录账号、模型列表、**账号登录**、**退出登录**、**刷新目录**；出错时直接显示原因 |
| 输入框上方胶囊「刷新模型」 | 不进面板就能重拉目录 |

插件设置页（`设置 › 插件 › WorkBuddy › 设置`）只有两项：

| 设置项 | 作用 |
|---|---|
| `apiKeyRef` | API Key 的**凭据名**，默认 `WORKBUDDY_API_KEY`；用账号登录时不用管 |
| `models` | 模型覆盖，留空即跟随在线目录 |

---

## 四、它是怎么接的

```
ctx.llm（DSH 路由表）
  └─ PiAiAdapter                    复用 @deepseek-ai/dsh-llm-pi-ai
       └─ provider: workbuddy-cn    api: openai-completions
            └─ withWorkBuddyTransport        三处必需改造 + 两类凭据头
                 ├─ 客户端指纹头    UA/CLI、X-Product、X-IDE-*，剔除 x-stainless-*
                 ├─ 系统身份改写    宿主名 → CodeBuddy（否则业务码 11128）
                 ├─ 错误码归一      { code, msg } → { error: { code, message } }，429/6004 标不重试
                 └─ 凭据头          令牌模式：Bearer + X-User-Id/X-Enterprise-Id/X-Domain
                                     Key 模式：Bearer + x-api-key
                      └─ POST https://copilot.tencent.com/v2/chat/completions
```

**踩过的坑（都已修，并写成回归测试）**

1. **令牌模式不能带 `x-api-key`**。哪怕值是同一个 accessToken，上游也直接返回
   `401 not_found`。实测对照：同一请求去掉这个头就是 200。
2. **`link` 不能放进延后效果**。App 的延后结果只允许 `insert/copy/toast/patch`，
   `link` 会被静默丢弃——真机表现就是「点登录没反应」。登录按钮现在在 3 秒窗口内
   直接返回 `link`（实测 237ms 和 3000ms 窗口）。
3. **登录态写 `refs` 在 dsh-go 上会炸**。手机引擎对 `dsh-credentials-local` 打了
   两个补丁（`credentials-decimal-refs`、`credentials-disposal`），写 `refs` 时报
   `Expected YAML collection at refs`。现在登录态**优先写 `records`（grant 记录）**，
   `refs` 只作为兼容回落。
4. **`ctx.inject(['llm'])` 太早，拿不到凭据服务**。凭据服务可能比本插件晚就绪，
   只在 `apply()` 里 `ctx.get('credentials')` 会一直拿到 `undefined`——真机表现是
   「面板显示已登录，但会话一发言就报未登录 / UNKNOWN_MODEL」。现在写成
   `ctx.inject(['llm', 'credentials'], …)`，并在回调里记下注入上下文。
5. **思考模型不发档位时正文会被吃光**。中国区当前**全部模型都是 `onlyReasoning: true`**
   （只能思考模式工作、没有 off 档、也不给 `thinkingLevelMap`）。如果只写
   `{ off: null }`，pi-ai 认为没有可用档位、不发送 `reasoning_effort`，
   思考预算不受控，输出被推理内容占满，表现为「本轮出错了」或正文为空。
   现在 `models.js` 会为这类模型补齐全套档位（`off` 仍为 `null`）。
   注意：**不能**在路由 profile 上写死 `reasoning: 'high'`——那会让不支持思考的
   模型直接报 `UNSUPPORTED_REASONING_EFFORT`。
6. **图片输入必须把附件服务交给适配器**。`PiAiAdapter` 只要收到 image 块又拿不到
   `resolveAttachments`，就在发请求之前抛 `UNSUPPORTED_CONTENT`——真机表现是
   0.1 秒「本轮出错了」，日志里连一条 `request` 都没有。现在补上了
   `resolveAttachments` / `resolveImageAccess`（懒取 `ctx.get`，没有附件服务的宿主
   纯文本聊天照旧）。上游收标准 OpenAI `image_url` + data URL，pi-ai 产的就是这个形状，
   不需要额外改造；模型能不能收图由目录里的 `supportsImages` 决定。
7. **手搓 profile 必须自己填图片预算**。官方 `resolveProfiles` 会给
   `requestImagePixelBudget` / `requestImageMaxBytes` 等填默认值，手搓 profile 绕过了这一步。
   缺这两项时适配器传下去的是 `{ maxPixels: undefined, maxBytes: undefined }`——**对象本身非
   undefined，`toPiContext` 的 `??` 兜底不触发**——于是目标宽高算成 `NaN`，附件服务抛
   `INVALID_ATTACHMENT_REF: Image request width must be a positive integer.`。
   现在 `IMAGE_BUDGET` 按上游默认值补齐这 5 项（包根没导出这些常量，只能复刻）。
   回归测试的附件桩也复刻了 `validateTarget` 的正整数校验：桩比真实实现宽松就会放过 NaN。

模型目录来自 `GET https://copilot.tencent.com/v3/config`，按
`data.agents[name=cli].models` 与 `data.models[]` **求交集**——那是账号级授权结果。
目录请求不走 pi-ai，认证头与账号头要自己拼。

| 文件 | 职责 |
|---|---|
| `lib/upstream.js` | 三处上游改造 + fetch 包装 |
| `lib/auth.js` | 设备码登录（拆分 authUrl/session）、令牌续期、会话序列化、账号维度头 |
| `lib/models.js` | `/v3/config` 解析、逐模型能力、兜底表 |
| `lib/config.js` | schemastery `Config`（两个固定字段） |
| `lib/index.js` | provider / adapter / 三个 llm 注册点 / 凭据解析（records 优先）/ 目录刷新 |
| `lib/native.js` | 状态条、面板、胶囊、登录/退出动作 |
| `lib/view.js` | 原生视图（v2） |
| `cordis.patch.yml` | 装载层 |

---

## 五、兼容性

同一份代码在两套真实依赖下验证过：

| 环境 | 依赖 | 结果 |
|---|---|---|
| DSH **0.1.5-rc.2**（桌面/服务器） | pi-ai 0.85.1、schemastery 3.18.2 | 拉目录 18 个模型、**真实流式推理成功**（`finish: stop`） |
| DSH **0.2.2-rc.5**（dsh-go 内置引擎） | pi-ai 1.3.0、schemastery 3.19.0 | 单测与视图检查通过 |

差异用特性检测处理，不按版本号分支：

- `schemastery.volatile()` 只在 3.19 有 → 没有就退化成普通字段。
- chunk 词汇不同（0.1.5 是 `block-start`/`text-delta`，0.2.x 是 `text`/`thinking`），由 pi-ai 适配器处理，插件不碰。
- 账号维度头必须用 `AsyncLocalStorage`；`resolveApiKey` 里 `enterWith` 到流迭代时上下文已断，
  所以在 `stream` / `prepareCall` 外层用 `run` 重新包一次。

---

## 六、开发

`node_modules` 是指向 DSH 安装目录的 junction（peer 依赖由宿主提供）。

```powershell
node --test test/*.test.js                              # 43 个用例
node ..\dsh-Go\sdk\plugin-kit\bin\check.mjs . --load     # dsh-go 清单 + 视图 + 宿主半侧
npm pack --ignore-scripts                                # 出 .tgz
```

| 测试 | 覆盖 |
|---|---|
| `test/plugin.test.js` (24) | 上游改造（含「不能带 x-api-key」）、目录解析、令牌会话、视图上限、配置 schema |
| `test/integration.test.js` (15) | 真 `PiAiAdapter` + 假 fetch：令牌请求头、自动续期、登录按钮直接返回 link、**records 优先存登录态（refs 必失败时仍成功）**、回落 refs、退出清两条路径、免费版无 Key 路径、401 上屏、兼容旧凭据、Key 模式、**图片走 prepareCall 路径真的发出去**、**无附件服务时失败原因落日志** |
| `test/native.test.js` (4) | dsh-go 官方测试宿主：视图/状态条合规、无桥接不崩、**link 不能延后**、panel login 在真实宿主里返回合法 link |

---

## 七、排错

插件会把诊断写到 **`$DSH_HOME/logs/workbuddy.log`**（不记凭据与消息正文）：
`request` / `http-ok` / `http-error` / `stream-error` / `catalog-refresh-failed`。
出问题时先看这个文件，它记录了实际发出的模型、消息条数、工具数与上游返回。
`stream-error` 覆盖 `adapter.stream` 与 `prepareCall` 两条入口——**请求还没发出就失败**
（例如图片在适配器里被拒）也能看到原因，不会只剩一句「本轮出错了」。

遇到 **`400 / 11128`（渠道校验未通过）** 时，插件还会把这一份请求体原样存到
**`$DSH_HOME/logs/workbuddy-last-request.json`**（只保留最近一次）。
这个文件是用来定位「哪段内容被判定成非官方客户端」的唯一可靠依据。

设 `WORKBUDDY_DEBUG=0` 可关闭。

## 八、已知边界

- 只有账号登录与 API Key 两条鉴权。签到、积分查询、用量统计**没做**。
- 识图要看所选模型：目录里 `supportsImages` 为假的模型，DSH 会把图片换成占位文本再发，
  不会报错但也不会真的看图。想识图就挑一个声明支持图片的模型。
- `429 / 6004` 不自动切模型或账号，只提示稍后重试。
- `11128` 是渠道校验（不是鉴权问题），靠系统身份改写解决。
- 退出登录只清本机凭据，不影响你在网页 / 其他客户端的登录。
- 原生面板只在**带 dsh-go 桥接的主机**上出现（本机引擎自带；SSH / 中转主机只有网页版）。
- 视图合法性用 dsh-go 的离线检查器验证（中英文），未在真机上看过实际渲染。
- 上游不是公开承诺的开发者 API，路径与字段可能随 CodeBuddy 版本变化。

## License

MIT
