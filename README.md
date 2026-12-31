# 大魔法师服务端（Magic Lab Server）

> [!IMPORTANT]
> **本项目由 Qwen 4 开发**

《大魔法师》是一款让玩家用咒语设计技能的游戏。本仓库提供运行在 Cloudflare Workers 和 D1 上的服务端，包含 Linux DO 微应用登录、AI 魔法生成、魔法书同步、排行榜、灵力结算与可选的 LDC 支付。

玩家可以用 1 点灵力指定名称、咒语和备注，也可以用 2 点灵力随机创造。模型在同一次生成中给出动作编排、评级和评语。服务端校验动作是否可播放，再把结果交给游戏客户端。首次登录默认赠送 50 点灵力。

## 快速验证

使用 Node.js 24 和 npm，在仓库根目录运行以下命令。测试使用本地 workerd、临时 D1 和模拟网络，无需 Cloudflare 账号、模型密钥或游戏客户端。

```sh
npm ci
npm run typecheck
npm test
```

[本地开发](#本地开发) · [部署](#部署) · [API 一览](#api-一览) · [随机创造](#217-随机创造)

## 一次创造请求如何执行

```mermaid
flowchart LR
  A[游戏客户端] --> B[Worker 验证平台 JWT]
  B --> C[按 channel 选择 D1]
  C --> D[查重与预占灵力]
  D -->|已有结果| A
  D -->|新请求| E[按客户端版本选择提示词和 Schema]
  E --> F[模型网关]
  F --> G[动作图校验]
  G -->|可播放| H[保存结果]
  G -->|可纠正一次| F
  G -->|最终失败| I[退回预占灵力]
  H --> A
  I --> A
```

2.x 的入口是 `src/graph.ts`。生成结果包含 `flow_version`、`design`、`review` 和 `flair`，2.15 起增加模型给出的 `rank`。旧客户端的创造、魔法书写入和榜单写入返回 HTTP 426。

## 架构要点

### 单 Worker、双数据库（Linux.do 上架要求同一 ZIP、同一端点）

| channel（JWT claim，严格验签后采信） | 数据库绑定 | D1 数据库 |
| --- | --- | --- |
| `production` | `DB` | `my-spells-prod` |
| `sandbox` | `SANDBOX_DB` | `my-spells-sandbox` |

两个 channel 都执行**完整**的平台 JWT 校验（ES256 / WebCrypto，固定 JWKS
`https://linux.do/mini-app-api/jwks`，kid = 公钥 SPKI 的 SHA-256；iss/aud/app_id/
channel/sub/scopes/version/iat/nbf/exp/jti/htm/htu/query_keys 全部校验，
拒绝 jku/jwk/x5u/crit 等头部注入）。验签成功后才按 channel 选库。

`/checkout`、`/checkout/submit`、`/v1/payments/notify` 与订单接口**仅服务生产库**；
沙箱没有真实支付（`/v1/me` 的 `payments_enabled=false`，订单接口 503）。

### 内网 Web 开发账号

`/playtest/v1/` 有独立签名校验，允许读取个人信息、魔法书同步、创造、查询结果和榜单。网关确认设备授权后对方法、完整 URL、时间、随机数和正文摘要做 Ed25519 签名。Worker 用 `PLAYTEST_PUBLIC_KEY` 验签，拒绝超出 60 秒的请求。已用随机数写入现有的 `rate_limits` 表并随原有定时任务清理。关闭此入口可移除公钥后部署。常规 `/v1/` 玩家接口仍要求平台 JWT。

试玩功能默认关闭。启用时填写独立的 HTTPS 来源 `PLAYTEST_ISSUER`、账号 `PLAYTEST_SUBJECT` 和网关公钥 `PLAYTEST_PUBLIC_KEY`，私钥仅保留在受信任的网关上。网关必须验证设备授权。试玩来源不能与平台来源相同，账号不接受请求参数覆盖。

所有已授权设备共用生产库中的一个试玩账号。首次创建时按 `PLAYTEST_SIGNUP_GRANT` 发放灵力，留空则采用常规首登额度。调整配置不会重置余额。分享和点赞会影响正式榜单，试玩账号无法支付。

### 技能生成的额度安全

1. **原子预占**：状态写入与扣减在**同一 D1 batch（单事务）**内完成，崩溃不会出现
   “扣了款却没任务”或“有任务却没扣款”的中间态。
   - 新请求：`INSERT … SELECT WHERE credits>=cost AND NOT EXISTS(该用户 processing)
     … ON CONFLICT(user,request_id) DO NOTHING`，第二句扣减以**本次随机 attempt_token**
     的 processing 行为 `EXISTS` 条件 —— 只有第一句真正写入才扣减。
   - 只有过期租约及旧客户端的临时故障可用同一 ID 重新预占。`failed→processing` 守卫转换（旧 token + 余额 + 无其它 processing）与扣减同事务。
2. **同一用户至多一个 processing**：进行中再发不同 ID 的新请求返回 409 `busy`。
3. 每次尝试持有随机 `attempt_token`；提交/失败/重占都以 token + 状态守卫，防迟到结果。
4. **过期先退款再重占**：进入生成时先回收该用户所有过期预占（各退一次），再重占，
   保证净扣一次；重占重置 `refunded=0` 并重新扣减。
5. 失败退款与 `processing→failed` 在同一 batch 内，退款条件含
   `refunded=0 AND attempt_token` —— 并发、重放、迟到都**最多退一次**。
6. 对同一用户、同一 ID 和相同内容，成功重放返回原结果，处理中返回 202。模型输出无效已退款时直接重放原错误。2.15 起上游超时、限流或服务错误也按此处理，均不再调用模型或扣减。玩家主动重新创造时使用新 ID。同 ID 不同内容返回 409，无额度返回 402。重读后再次核实 `content_hash`。
7. 每分钟 cron 清理过期租约（宽限 60s）、过期订单、限速窗口与陈旧数据，两个库都执行。

> **D1 陷阱**：`meta.changes` 会把 trigger 连带写入的流水行也计入。扣减 `users`
> 会触发 `ledger_generate` 插入（1 用户行 + 1 流水行 = 2），故判定“扣减生效”必须用
> `> 0` 而非 `=== 1`（见 `reserveAtomic`）。

### 额度流水（credit_ledger）

由 SQL trigger 自动记录，覆盖四类动作，`UNIQUE(user_id, kind, ref)` 保证每个动作唯一，
重复动作被拒绝并整体回滚：

| kind | 触发 | ref |
| --- | --- | --- |
| `signup` | 首次 INSERT 用户（+50） | `'signup'` |
| `generate` | 额度减少且有 processing | `request_id:attempt_token` |
| `refund` | 额度增加且有 failed 未退款预占 | `request_id:attempt_token` |
| `payment` | 额度增加且有 paid 未入账订单 | `order_id` |

不变式：`SUM(delta) == users.credits`（测试断言）。无对应上下文的手工额度调整不产生流水。

### 支付安全（只认服务端）

- 通知（GET/POST）不信任正文：先校验商户归属，再凭服务端凭据**主动查单**，
  核验 `code=1 / status=1 / money / pid / out_trade_no / trade_no` 后原子发放。
- **订单状态接口也主动查单**：即使异步通知丢失，客户端轮询 `/v1/orders/status`
  也能发现已支付并发放（与通知共用同一发放函数）。
- **支付码一次性**：`orders.code_used` 原子认领（`WHERE code_used=0 AND status='pending'
  AND 未过期`），成功提交后再次使用 409；网关瞬时失败会释放支付码允许重试。
- 查单使用商户 key，**禁止重定向**（`redirect:"manual"` + 显式拒绝 3xx），
  避免把 key 转发到第三方；不记录含 key 的 URL/日志。
- `orders.trade_no` 全局 UNIQUE + `credited` 标志，同一流水重复发放整体回滚（409）。
- 过期订单若网关查单确认已支付，仍会到账。
- `PAYMENTS_ENABLED` 生产配置为 `"true"`；开关、Client Secret、商户私钥任一缺失即拒绝支付接口。

## API 一览

所有 `/v1/*`（除支付通知）需要 `Authorization: Bearer <平台 JWT>`，
JWT 的 htm/htu 必须与实际请求方法/URL 匹配。错误统一 `{error, message}`，全部响应带论坛 CORS。

| 接口 | 说明 |
| --- | --- |
| `GET /v1/bootstrap` | 同一已验证身份的 `/v1/me` 字段及 `library:{revision,entries,slots}`，不含本地录音 |
| `GET /v1/me` | `{user:{id,username?}, remaining_credits, payments_enabled}`，首登赠 50 |
| `POST /v1/spells/generate` | 名称 1–20 字、咒语 1–100 字、备注可空且最多 100 字，按 Unicode 码点计数。 `{request_id,name,chant,remarks,client_version}` → `{request_id,remaining_credits,spell}`；202 处理中 / 402 无额度 / 409 busy 或内容冲突 |
| `POST /v1/spells/generate` 随机模式 | `{request_id,client_version,random:true}`，消耗 2 点灵力，响应附带 `spell.material` |
| `PUT /v1/profile` | 同步当前平台身份的显示名称 |
| `POST /v1/board` | 浏览、分享、收藏、点赞与试听 |
| `POST /v1/telemetry` | 记录匿名会话的启动及游玩进度 |
| `GET /v1/spells/result?request_id=` | 查询自己的生成结果 |
| `GET /v1/library` | `{revision, entries, slots}` |
| `PUT /v1/library` | 同字段 + revision 乐观锁 → `{revision}`；冲突 409 |
| `POST /v1/orders` | 空 JSON `{}` → `{order_id, code, expires_at}`（10 LDC / 20 点灵力，15 分钟有效） |
| `GET /v1/orders/status?order_id=` | `{status: pending\|paid\|expired, remaining_credits}`；未支付时主动查单兜底 |
| `GET /checkout` | 中文支付页（输入一次性支付码） |
| `POST /checkout/submit` | `{code}` → `{order_id, pay_url, expires_at}`（Ed25519 签名提交 LDC） |
| `GET/POST /v1/payments/notify` | LDC 回调，主动查单后发放，响应 `success` |
| `GET /healthz` | 健康检查 |

### 模型输出与存档

Worker 固定模型、地址、提示词和响应结构。只把名称、咒语和备注作为玩家素材传给模型。默认使用 `reasoning_effort: "medium"`，仅在模型明确返回 length 截断后改用 low 纠错一次，输出上限 `LLM_MAX_TOKENS` 默认 8192。单次请求含正文最多 60 秒，与纠错共享 64 秒预算，预留客户端 72 秒等待窗口的余量。

`src/graph-wire.ts` 将短键展开为动作图。`src/graph.ts` 检查可执行性，`src/timeline.ts` 计算时间预算。完整的字段定义见 [design.json](src/design.json)。模型只能组合已支持的动作和参数。

- 仅模型的 `message.content` 会进入 JSON 修复流程。请求体、外层响应和玩家存档均独立校验。

- 2.15 起只在无法解析或动作图无法安全播放时纠错一次。被过滤、限速、断流、服务错误和超时直接退款。每次请求按创造类型扣费一次，纠错不额外扣费。

### 限速与保留策略（防存储无限增长）

- 固定窗口限速：生成 / 订单 / checkout / 通知 / 魔法书写入分别限流（`RATE_LIMIT_*`）。
- 稳态登录只读不写用户行，仅首登或 username 变化才写，避免 D1 写放大。
- cron 保留策略：限速窗口 1h、额度流水 90d、终态订单 / 请求 30d 自动清理。

## 本地开发

测试可以直接读取 `wrangler.example.jsonc`。首次启动本地服务时，复制下列模板，并填入自己的配置。已存在的本地文件会保留。

```sh
cp -n wrangler.example.jsonc wrangler.jsonc
cp -n .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev
```

访问 `http://localhost:8787/healthz` 检查启动状态。玩家接口需要有效的平台签名。要联调模型，把兼容 Chat Completions 和 JSON Schema 的网关地址、模型名称分别填入 `LLM_URL` 和 `LLM_MODEL`，将密钥填入本机 `.dev.vars`。不要把真实配置、数据库导出或密钥提交到 Git。

测试覆盖（workerd 内真实 D1 + fetch mock）：JWT 严格校验与 CORS、channel 隔离、
首登赠送、生成幂等/并发/退款/防迟到/限速、**原子预占断点/过期仅剩 1 额度/重复退款/
额度流水守恒/单 processing 约束**、**模型错误与 429 不重试/无效输出恰重试一次**、
flow 校验、魔法书乐观锁与并发、订单/一次性支付码/Ed25519 签名验证/查单核验/防重放/
流水唯一/**通知丢失主动查单补发放**/fail closed。测试密钥全部本地生成，不含真实凭据。

## 部署

1. 使用 `npx wrangler login` 登录，按下方示例创建两个不同的 D1 数据库。已有数据库可以直接使用。
2. 将 `wrangler.example.jsonc` 复制为本机的 `wrangler.jsonc`，更新 Worker 名称、两个库的 `database_name` 和 `database_id`，保留绑定名 `DB` 和 `SANDBOX_DB`。
3. 设置微应用 `APP_ID`、Worker 的 `PUBLIC_ORIGIN`、模型地址和模型名。`PUBLIC_ORIGIN` 必须与平台签发 JWT 的 `aud` 完全一致。示例中的域名和 UUID 仅供占位。
4. 应用迁移、写入 Worker Secrets、试构建并部署。生产与沙箱共用一个 Worker，各自使用独立的 D1。

```sh
npx wrangler d1 create my-spells-prod
npx wrangler d1 create my-spells-sandbox
# 完成配置后执行
npm run db:migrate:remote
npx wrangler secret put BIFROST_API_KEY
npm run deploy -- --dry-run
npm run deploy
```

支付默认关闭。启用前在本地配置的 `vars` 填写 `LDC_CLIENT_ID`，通过 `npx wrangler secret put` 分别设置 `LDC_CLIENT_SECRET` 和 `LDC_MERCHANT_PRIVATE_KEY`。最后将 `PAYMENTS_ENABLED` 设为 `"true"` 并重新部署。沙箱始终禁用支付。

如果同一个 Worker 还托管游戏资源，部署前先检查 [同域资源发布](#同域资源发布)。

## 目录

```
src/
  index.ts          路由入口 + cron
  auth.ts           平台 JWT 严格校验 + JWKS 缓存
  env.ts            环境绑定与配置读取（支付 fail closed）
  http.ts           CORS / JSON / 错误 / 工具
  db.ts             用户首登赠送（稳态只读）+ 固定窗口限速
  spells.ts         生成状态机：原子预占/幂等/退款/清理 + LLM 客户端
  graph.ts          版本选择、生成与校验
  graph-wire.ts     短键协议与响应展开
  inspiration.ts    随机创造风格
  timeline.ts       动作图持续时间估算
  board.ts          排行榜、分享和收藏
  startup.ts        启动及游玩统计
  library.ts        魔法书同步（乐观锁 + 限速）
  orders.ts         订单 / checkout / 通知 / LDC 客户端 / Ed25519 签名
migrations/         双库共用的 SQL 迁移
prompts/            版本化系统提示词及随机创造风格
test/               Vitest 集成测试
```

### 同域资源发布

游戏客户端和资源包独立维护。若需同域托管，将游戏构建产物按客户端期望的哈希路径放在 `public/files/` 下。该目录由 Git 忽略。更新已有 Worker 时，部署前务必保留线上及审核中版本依赖的文件。

## 魔法排行榜

`POST /v1/board` 使用与魔法书相同的 Linux DO 身份验证，沙箱与正式数据独立。先应用 `0004_board.sql`。操作包括 list、mine、publish、remove、like、preview、collect。发布时按用户、书库版本、原始素材摘要和创作记录核对，使用已验证的模型流程重建公开副本。分享后修改或删除个人条目不会自动修改公开副本。列表按赞数和发布时间倒序，每页六条，作者只能撤下自己的分享。点赞为目标状态写入，唯一键和触发器保证并发计数一致。

普通魔法书写入不包含声音。仅确认分享才接收 24 kHz 单声道 16 位 PCM，最多 15 秒，单独存于分享记录。列表不附带声音，试听和收藏按需读取，撤下删除公开音频及点赞。保存到个人书库的创作通过 source 字段保留相应成功生成记录，移出后回到常规 30 天清理周期。没有来源标识的早期作品仅在仍能核对原始生成请求时支持分享。

## 创造耗时排查

在 Cloudflare 的 Worker 项目 → Observability → Logs 按事件名搜索。仅创造和结果查询输出以下业务计时，关闭自动 invocation 日志。不要把完整的 Wrangler tail 输出发给别人，原始请求元数据可能含敏感信息。

- `spell_timing` 记录单次 HTTP 调用。按 `trace` 关联同次请求，按 `job`（请求编号摘要）串起重放和 result 轮询。设备若可见响应头，也能查看 `X-Magic-Trace` 和 `Server-Timing`。相同阶段的耗时已累加。成功重放和查询的 `attempts` 均为零。
- `spell_timing.replay` 标记重放时的任务状态。查看 `spell_attempt.validation` 和 `validation_detail` 可以区分截断、过滤、协议、依赖和时间上限等问题。第二次尝试记录 `retry_reason` 和 `correction_succeeded`。统计纠错成功率时仅取第二次尝试。`ungraded` 标记新版输出缺少有效等级。日志不含玩家原文和模型响应。
- `ms.auth` 包括验签，试玩站还包括读取签名原文和防重放。随后看用户读取、请求体、查重、限速、回收以及 `ms.reserve` 预占。D1 时间含往返。模型结束后看 `ms.commit`、`ms.balance` 或 `ms.refund`。
- `spell_dispatch` 标记发往网关的时间。每次调用都生成新 `gateway_id` 作为 X-Request-ID。按此编号查 `spell_attempt`，比较 `headers_ms`（发出至收到响应头，含网关与模型）、`body_ms`（读取正文）和结果。若网关提供数值，另记 `gateway_ms` 和 `upstream_ms`，两者属于嵌套时间，不能再加到总时间中。未收到头的超时没有 `headers_at_ms`。
- 在使用 Docker 运行 Bifrost 的主机上，从同一条 `spell_attempt` 复制参数运行下方命令。它只打印目标请求的编号、状态和耗时。缺少响应头时省略最后一个参数。

```sh
GATEWAY_CONTAINER=my-gateway node tools/spell-latency.mjs <gateway_id> <sent_at_ms> [headers_at_ms]
```

工具用 Docker 记录时间减 Bifrost HTTP 处理时间估算到达时刻。前后两段受时钟偏差、缓冲和写日志延迟影响，小负数也可能出现。无法单独拆出 DNS、TLS 等耗时。Worker 时间不含客户端到达前及响应发出后耗时。[Worker 时钟仅在 I/O 后推进](https://developers.cloudflare.com/workers/runtime-apis/performance/)，纯计算阶段如 validate 为零并不代表没有 CPU 消耗。

## 启动诊断

在服务端项目目录执行以下只读命令。默认查询北京时间今天的 production。日期按首次收到该页面的上报划分。可选 production、sandbox、playtest，开发站与正式站使用同库不同来源，沙箱独立。

```sh
node tools/startup-report.mjs
node tools/startup-report.mjs 2026-12-21 playtest
node tools/startup-summary.test.mjs
```

POST /v1/telemetry 沿用平台 JWT，开发站经签名网关。路由在 ensureUser 之前，不建用户或发放灵力。每次打开页面随机生成 128 位 ID，服务端混合来源和已验证主体计算摘要作会话键。表中没有账号、姓名、原始 UA、IP、输入文本或凭据。上报限 2048 字节，按账号每分钟最多 80 次，JSON 只接收约定字段、枚举和范围内的数字。仅更新序号更大且耗时不倒退的快照，14 天清理。每次点击继续下载单独存一条尝试，汇总时同一次打开只取最后一次尝试，刷新算新会话。

milestones 为各节点出现过的会话数，非严格串行。lastObserved 是最后观测阶段，近 5 分钟内无结论的单列。明确失败根据错误事件统计，其他中断可能来自关闭、后台、丢包或卡顿。milliseconds 的 p50/p90 仅统计区间两端均有记录的尝试，包含期间页面后台时间。breakdown 按版本、设备和浏览器分类。失败前未能连接日志接口或被平台拦截的会话不可见。客户端数据仅用于诊断，不参与鉴权、计费或奖惩。

2.5.3 起，graphics.failures 按最终检测失败原因计数。旧版无原因的失败归入 webgl_unknown。retries 统计本次自动重试次数，recovered 按成功前最后一个失败原因计数。自动重试不增加页面尝试号。canvasErrors 统计游戏画布创建异常，lost 区分启动阶段与进入实验场后的首次上下文丢失，保留已经到达的里程碑。进入实验场后不再定时采样，丢失事件最多补报一次。浏览器错误原文和显卡信息不入库。页面关闭、平台授权过期等情形可能导致事件缺报。

milliseconds.first_draw 为引擎启动到首次预热绘制回调的时间。2.5.3 及更早版本的 draw_2_wait 至 draw_4_wait 为相邻绘制回调间隔。它们与 engine_start、warm_wait 有重叠，不能重复相加。

### 2.5.4 直接进场

启动汇总的 before_scene、scene_build、prepare_draw 分别覆盖引擎启动至场景初始化、场景初始化本身和其结束至首次绘制回调。它们不能单独量出驱动编译耗时。arena 表示游戏画面出现，board 记录榜单直达。interaction 分开统计已操作、未观测到操作和旧版。first_interaction 取 visible 到 first_input 的间隔，客户端每次启动最多记录一次首次操作时间，省略具体输入。没有该事件可能是漏报，不能认定玩家已经退出。

2.5.6 起，runtime、main_load、instantiate 将 before_scene 分成运行时初始化、主脚本加载、场景实例化三个区间。actors 记录玩家、相机和特效系统初始化。academy 或 meadow 记录场地与靶子，academy_ui 或 meadow_ui 记录后续界面与装备初始化。charge_setup、draw_wait 划分首帧之前的蓄力准备和等待绘制回调时间。只汇总存在两端时间点的记录。上述项目均属于原有时间区间，不能与总耗时累加。

### 2.13.3 游玩统计

`node tools/startup-report.mjs YYYY-MM-DD production` 按北京时间会话开始日期汇总。仅 `arena` 后明确带有 `metrics.play_ms` 的会话进入 gameplay 分母，旧版单列 untrackedSessions。生产统计可通过可选变量 `TELEMETRY_EXCLUDE_USERNAME` 排除一个账号，留空则不排除，试玩站、沙箱按原渠道隔离。保留 14 天。
- castingSessions 表示至少观测到一次释放的会话数。bySpell 中 barrage、meteor、swords、created、collected、other 对应魔法连弹、天降陨石、万剑归宗、自创、榜单收藏和其余开发预设。每项展示总次数和会话数。milliseconds.time_to_cast 是进入实验场至首次实际释放的间隔。
- actionSessions 分别统计切换技能、打开魔法书和榜单、打开工坊、编辑、提交生成和成功收录。按首次发生计，同一会话有多次尝试仅计一个会话。编辑已有魔法时可以直接提交，成功也可能来自断线恢复，不能假定所有步骤必经。
- activeMs 从操作开始累计可见游玩时长，排除暂停、设置、操作说明及无操作 60 秒以后的区间。p50 取时长大于零的会话。页面关闭时最后一批可能丢失，数据不是精确退出时间、日活人数或计费依据。
- 沿用同一行递增序号和累计快照。活动时约每 15 秒更新，首次事件合并后提前报，切后台尽力补报。含游玩统计时序号上限 10000，旧启动包仍为 96。无新表，无账号外键。
## 按客户端版本选择导演

`POST /v1/spells/generate` 校验 `client_version` 后，从 `src/graph.ts` 的 `directorFor` 取得系统提示、模型 Schema 和校验能力。每单只选择一次，修复时复用同一配置。日志中的 `prompt_profile` 是服务端固定档位。版本号不参与用户身份、余额、授权或支付的判断。

2.16.0 起使用 `prompts/graph.txt`，2.15 使用 `prompts/graph-2.15.txt`，2.14 使用 `prompts/graph-2.14.txt`，更早的 2.x 从冻结文本再按能力裁剪。将来增加新能力时先冻结上一版的提示和语法，在 profiles 表顶部追加版本门槛，并跑过新旧版本和纠错测试。仅修改最新提示不会影响 2.14 和 2.15。

2.16 沿用 2.15 的短键 Schema。新增法印布阵、落印、汇聚传能和凝核释放的编排说明。日志中的 `empty_applications` 仅统计未指定效果或变形的直接作用段，不据此发起新的模型请求。

### 2.15 模型短键和播放校验

`src/graph-wire.ts` 维护短键。模型 Schema 的每层字段均为一到两个字符。正常生成和纠错共用该表，枚举值、原文和评语不做缩写。顶层 `t` 由模型选择 C、B、A、S、SS、SSS，独立于中二分 `f`。动作内的 `a.t` 仍表示目标。Worker 将等级写为 `spell.rank`，动作展开成长键后才传给客户端和存档。榜单从原始生成记录取等级，不使用用户端自报的值。没有等级的记录在需要默认值时沿用引擎的 A 级，已经保存的书库和榜单记录不批量修改。

```json
{"t":"S","f":81,"sk":["snow"],"g":[{"a":{"s":"phoenix","ak":"wave","sh":3},"e":["ice"],"n":2,"x":["freeze"]}],"r":"学院刚修好的屋顶又得返工了。"}
```

名称、咒语和备注只用于模型创作。Worker 不做关键词匹配，不校对创意，也不根据旧版 `goals` 增删技能。安全的额外外观参数、重复分镜和未点名效果不会触发二次请求。只在结构无效时尝试消除重复枚举、空可选数组。动作白名单、前向引用、触发来源和运行预算仍受约束。正式存档和新版生成共用播放检查。模型侧不展开数组长度约束，避免嵌套状态数过多。服务端继续使用完整 `design.json`。

`src/timeline.ts` 用触发关系估算最长链。同步启动、中点、延迟、重复、最早完成和全部完成分别计算。碰撞等不确定事件保守按父段结束估算。超过 40 秒的纠错说明含段号和超出量。时间估算与实时战斗耗时可能不同。

`node tools/sync-effects.mjs --check` 核对同级 Three.js 客户端的动作协议、隐含能力、触发器和大招时长。此工具仅供同时维护客户端的开发者使用。确认游戏支持新能力后运行 `node tools/sync-effects.mjs` 更新快照。部署不依赖客户端仓库。修改后运行 `npm run typecheck` 和 `npm test`。

### 2.17 随机创造

客户端向 `POST /v1/spells/generate` 发送 `{request_id,client_version,random:true}`。随机创造不接收草稿和录音，服务端预占 2 点灵力，手动创造仍为 1 点。余额不足返回 402 和实际余额。失败或租约过期按该次预占的流水退款。相同请求 ID 重放沿用原结果。

随机模式只调用一次模型。沿用当前导演，在同一份 Schema 中增加 nm、ch、rm。名称、咏唱、备注的上限依次为 20、100、100 字。四种动漫漫画风格合计 80%，史诗奇幻电影 20%。自 2.16 起的当前导演示例只演示动作编排，不提供可照抄的评语。

成功后 `spell.material` 含 `{name,chant,remarks}`，与 `spell.design`、`spell.rank`、`spell.review` 一同返回。分享时核对生成记录中的原始文案，公开快照不包含 material 或私人备注。

会话增加 random_submit、random_success、board_like、board_collect 和 board_voice，仅记录首次触发时间。
