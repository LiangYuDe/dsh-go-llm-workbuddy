# dsh-go-llm-workbuddy

在 **dsh-go 手机 App** 里使用 WorkBuddy（CodeBuddy）中国区模型的插件。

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

1. 从 [Releases](https://github.com/LiangYuDe/dsh-go-llm-workbuddy/releases) 下载
   `dsh-go-llm-workbuddy-0.2.2.tgz`（手机浏览器可直接下载，无需登录），
   或从电脑传过去（微信/QQ/数据线均可）。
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
| 输入框上方状态条 | 未登录显示「未登录」；授权中显示「等待授权」；**账号登录后显示积分** `总积分剩余：3401 · 今日消耗：9.02`；API Key 模式或余额还没到手时显示 `N 个模型 · 在线/兜底`。点它打开面板 |
| 插件面板 | **总积分剩余 / 今日消耗 / 本次消耗**三个指标 + 最近到期；模型数 / 目录来源 / 凭据类型、登录账号、模型列表、**账号登录**、**退出登录**、**刷新目录**（同时刷新积分）；出错时直接显示原因 |

状态条只有 24 字（超了会被桥接静默截断），所以**「本次消耗」只放在面板**；
数值大到全称塞不下时状态条换短标签 `剩余 xxx · 今日 xxx`。面板没有长度限制，用全称标签。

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

### 积分是怎么查的

**计费接口和 chat 接口是两套指纹**，这是最容易踩的地方：计费要浏览器风格头
（`x-client-platform: web` + `origin` / `referer` + 浏览器 UA），带 chat 那套 CLI 指纹查不到积分。

| 用途 | 接口 |
|---|---|
| 个人余额 | `POST {host}/v2/billing/meter/get-user-resource`，多个套餐账户累加 |
| 企业配额 | `POST {host}/v2/billing/meter/get-enterprise-user-usage`，`limitNum - credit`；`limitNum = -1` 是不限量 |
| 今日与逐次用量 | `POST {host}/billing/meter/get-user-request-usage`，每行带 `requestTime` + `credit` |

`host` 取自登录态的 `domain`，但只认 `codebuddy.cn` / `workbuddy.cn` 官方几个域名，
其余一律回落默认——**不能让令牌跟着一个可疑域名发出去**。计费请求还一律 `redirect: 'error'`，
避免重定向把 `Authorization` 送到别的 host。

刷新时机：登录后、启动时、点「刷新目录」，以及**每次请求成功结束后**（2.5 秒防抖，
一轮里子代理和标题生成的多次调用会合并成一次查询）。**没有定时轮询**：不聊天就不会
自动刷新，打开面板也只渲染当前快照；在别的客户端花了积分，要等下次发消息或点「刷新目录」才更新。

「本次消耗」＝**今日累计的增量**：请求结束时钉住当时的今日累计作为基线，
刷新后拿新的今日累计相减。两个数都来自同一服务端聚合，所以**不受本机与服务端时钟/时区差影响**
——早先的写法拿逐条记录时间和本机 `Date.now()` 比大小，真机上永远匹配不上，一直显示「计费中」。

增量为 0 说明计费还没落库，按 **2.5s → 6s → 12s** 退避重试，试完仍为 0 才显示 **「计费中」**，
不编数字。跨零点导致增量为负时保留上次的值并记 `quota-day-rollover` 日志。
`last` 与「计费中」都是**粘滞**的：点「刷新目录」这类与本轮无关的刷新原样保留，
而且能把之前没结算出来的本次消耗补上。排障看 `quota-turn` 日志（baseline / used / delta）。

余额与用量各自独立失败，一个查不到不影响另一个。

| 文件 | 职责 |
|---|---|
| `lib/upstream.js` | 三处上游改造 + fetch 包装 |
| `lib/credits.js` | 计费接口：余额（个人/企业）、今日用量合计、浏览器指纹头 |
| `lib/auth.js` | 设备码登录（拆分 authUrl/session）、令牌续期、会话序列化、账号维度头 |
| `lib/models.js` | `/v3/config` 解析、逐模型能力、兜底表 |
| `lib/config.js` | schemastery `Config`（两个固定字段） |
| `lib/index.js` | provider / adapter / 三个 llm 注册点 / 凭据解析（records 优先）/ 目录刷新 |
| `lib/native.js` | 状态条、面板、登录/退出/刷新动作 |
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

`node_modules` 是指向一份 **0.2.2 系列** peer 依赖的 junction。

**不能直接指向桌面版 DSH 安装目录**：桌面版已升到 0.3.0-rc.1，`assertUsableApiKey`、
`resolveImageAttachmentAccess` 等导出在 0.3.0 里已被移除，而本插件与 dsh-go 手机运行时都是 0.2.2。
而且新版桌面把 JS 依赖打进了 `app.asar`，`resources/app/dsh/node_modules` 这个老路径已不存在。

本机用 `_repos/.dsh-dev-deps` 装齐 0.2.2 依赖，再把 junction 指过去：

```powershell
# .dsh-dev-deps/package.json 里钉住 0.2.2-rc.5 / pi-ai 1.3.0 / schemastery 3.19.0
npm install --registry=https://registry.npmmirror.com --ignore-scripts
New-Item -ItemType Junction -Path .\node_modules -Target ..\.dsh-dev-deps\node_modules
```

```powershell
node --test test/*.test.js                              # 59 个用例
node ..\dsh-Go\sdk\plugin-kit\bin\check.mjs . --load     # dsh-go 清单 + 视图 + 宿主半侧
npm pack --ignore-scripts                                # 出 .tgz
```

| 测试 | 覆盖 |
|---|---|
| `test/plugin.test.js` (24) | 上游改造（含「不能带 x-api-key」）、目录解析、令牌会话、视图上限、配置 schema |
| `test/integration.test.js` (18) | 真 `PiAiAdapter` + 假 fetch：令牌请求头、自动续期、登录按钮直接返回 link、**records 优先存登录态（refs 必失败时仍成功）**、回落 refs、退出清两条路径、免费版无 Key 路径、401 上屏、兼容旧凭据、Key 模式、**图片走 prepareCall 路径真的发出去**、**无附件服务时失败原因落日志**、**请求结束后积分落到状态条**、**刷新后本次消耗不消失**、**刷新后「计费中」不被抹掉** |
| `test/native.test.js` (4) | dsh-go 官方测试宿主：视图/状态条合规、无桥接不崩、**link 不能延后**、panel login 在真实宿主里返回合法 link |
| `test/credits.test.js` (13) | 计费域名白名单、时间解析、个人/企业余额（含不限量）、余额与用量独立失败、用量分页与倒序、**状态条 24 字上限与取舍**、面板指标 |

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

- 只有账号登录与 API Key 两条鉴权。签到、用量统计网页**没做**。
- **积分查询只支持账号登录**：API Key 没有 billing 权限，这时状态条保持模型数显示。
- 「本次消耗」是今日累计的增量，含本轮全部模型调用（子代理、标题生成）；**其他客户端同时消费也会被算进来**。
  计费落库滞后时显示「计费中」，退避重试上限约 20 秒。
- 每轮脚注的「-X 积分」（`turn.note`）**没做**：它要回合序号，得额外接 DSH 会话投影。
- 今日用量分页有上限（20 页 / 2000 条），手机上不为了凑总数把整天记录翻完。
- 识图要看所选模型：目录里 `supportsImages` 为假的模型，DSH 会把图片换成占位文本再发，
  不会报错但也不会真的看图。想识图就挑一个声明支持图片的模型。
- `429 / 6004` 不自动切模型或账号，只提示稍后重试。
- `11128` 是渠道校验（不是鉴权问题），靠系统身份改写解决。
- 退出登录只清本机凭据，不影响你在网页 / 其他客户端的登录。
- 原生面板只在**带 dsh-go 桥接的主机**上出现（本机引擎自带；SSH / 中转主机只有网页版）。
- 视图合法性用 dsh-go 的离线检查器验证（中英文），未在真机上看过实际渲染。
- 上游不是公开承诺的开发者 API，路径与字段可能随 CodeBuddy 版本变化。

## 九、更新日志

### 0.2.2

- 面板去掉「套餐总量」：它是套餐周期总量，和「总积分剩余」本来就是两个数，并排容易误读。
- 状态条改用全称 `总积分剩余：xxx · 今日消耗：xxx`；**「本次消耗」只留在面板**。
  状态条上限 24 字是 dsh-go 桥接的硬限制（与胶囊宽度无关），三段全称 34 字会被截断。
  数值大到全称塞不下时自动换短标签 `剩余 xxx · 今日 xxx`。
- 去掉「刷新模型」胶囊：目录在启动/登录/模型缺失时自动拉，积分每次请求后自动刷，
  面板里的「刷新目录」已是同一入口，胶囊属重复。

### 0.2.1

- 修「本次消耗」一直显示「计费中」：原先拿服务端记录时间和本机 `Date.now()` 比大小，
  时钟/时区差导致永远匹配不上。改为**今日累计的增量**（服务端对服务端），
  增量为 0 时按 2.5s → 6s → 12s 退避重试。
- 修点「刷新目录」后「本次消耗」消失：`last` 与「计费中」改为**粘滞**，
  与本轮无关的刷新原样保留，还能把之前没结算出来的值补上。

### 0.2.0

- 新增积分显示：状态条余额与今日消耗，面板加「本次消耗」。
- 新增 `lib/credits.js`：计费接口用**浏览器指纹头**（与 chat 的 CLI 指纹是两套，
  带 CLI 头查不到积分），个人/企业两条余额路径，域名白名单 + `redirect: 'error'`。

### 0.1.7

- 修发图片报 `INVALID_ATTACHMENT_REF: Image request width must be a positive integer.`：
  手搓 profile 补齐 5 项图片预算常量（详见第四节第 7 条）。

### 0.1.6

- 修发图片报 `UNSUPPORTED_CONTENT`：给适配器补 `resolveAttachments` / `resolveImageAccess`。
- `stream-error` 日志覆盖 `prepareCall` 与 `adapter.stream` 两条入口，
  请求还没发出就失败也能看到原因。

## License

MIT
