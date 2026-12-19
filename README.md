# Enterprise AI Assistant

使用 Node.js 24 和 npm。首次运行请先完成下方 PostgreSQL 初始化。

- npm run dev 启动开发服务，源码变更时自动重启。
- npm run typecheck 检查 src 下的类型。
- npm test 使用 Fastify inject 测试接口，无需启动服务。
- npm run build 编译到 dist，随后 npm start 运行编译结果。

默认监听 http://127.0.0.1:3000 ，GET /health 返回 status、service 和 ISO 时间戳。
可通过进程环境变量 HOST 和 PORT 改写监听地址和端口。
例如已有服务使用 3000 时，在 PowerShell 中运行以下命令。

    $env:PORT = '3001'
    npm run dev

按 Ctrl+C 停止当前终端的服务。

## 阅读顺序

1. src/server.ts 加载配置、创建应用并监听端口。
2. src/config/index.ts 统一导出 config，env.ts 负责加载与校验。
3. src/app.ts 组装 Fastify 和健康检查。独立创建应用让测试可以跳过网络监听。
4. src/common/error-handler.ts 处理未知路由和请求异常。500 的内部错误只写入日志。
5. test/app.test.ts 通过测试专用路由模拟异常。开启日志时会看到一条预期的错误日志。

项目采用 ESM 和 NodeNext。源码中相对导入使用 .js 后缀，以匹配编译后的文件名。

## 环境配置

首次开发可将 .env.example 复制为 .env。已有 .env 时请保留本地值。
从项目根目录启动，优先级为系统环境变量 > .env > 默认值。
修改配置后重启服务。npm start 不会自动切换到 production。

NODE_ENV 支持 development、test、production，分别默认使用 debug、silent、info。
LOG_LEVEL 留空时使用环境默认值。PORT 仅接受 1 到 65535 的十进制整数。
PowerShell 示例（仅影响当前终端及子进程）

    $env:NODE_ENV = 'test'
    npm test
    $env:NODE_ENV = 'production'
    npm start


## PostgreSQL 与 Prisma

本机已完成初始化。新环境需要先创建专用 PostgreSQL 数据库和角色，复制 .env.example 为 .env 并填写 DATABASE_URL。密码中的特殊字符需要 URL 编码。禁止提交 .env 或打印配置。Redis 与模型配置可留空。

    npm ci
    npm run db:generate
    npm run db:deploy
    npm run dev

迁移 SQL 和 schema.prisma 一起提交。src/generated/prisma 由 generate 重建。
开发时修改模型后在专用开发库创建迁移并审阅 SQL。migrate dev 需要影子库，当前本机应用角色没有创建数据库权限。生产部署只执行已审阅的迁移。
当前迁移包含时长和时间顺序的 CHECK 约束，后续迁移需保留。

本机 PostgreSQL 使用独立目录，未注册开机服务。Windows 重启后可在 PowerShell 执行以下命令。

    $pg = "$env:LOCALAPPDATA\EnterpriseAiAssistant"
    & "$pg\pgsql\bin\pg_ctl.exe" -D "$pg\data" -l "$pg\server.log" start

检查或停止实例时分别使用以下命令。

    & "$pg\pgsql\bin\pg_ctl.exe" -D "$pg\data" status
    & "$pg\pgsql\bin\pg_ctl.exe" -D "$pg\data" stop -m fast

本机监听 127.0.0.1:55432，数据库和专用角色均为 assistant。
管理员随机密码由当前 Windows 用户通过 DPAPI 保护，保存在实例目录的 admin.dpapi。该文件和数据目录不得分享。

## 验证用户读写

GET /health 检查应用，GET /health/db 执行 SELECT 1，失败返回 503。
以下 PowerShell 示例会创建一个本地用户并读取自己的信息。

    $base = 'http://127.0.0.1:3000'
    $body = @{username='demo';email='demo@example.org'} | ConvertTo-Json
    $created = Invoke-RestMethod "$base/users" -Method Post -ContentType application/json -Body $body
    Invoke-RestMethod "$base/users/$($created.user.id)" -Headers @{Authorization="Bearer $($created.token)"}

创建时仅返回一次随机凭证，数据库只存 SHA-256 摘要。凭证仅供当前阶段本地验证，未实现过期、撤销、找回或正式登录。不要在公网开放这些验证接口。
用户名区分大小写，邮箱写入前转小写。查询无凭证返回 401，凭证与用户不匹配返回 404。
访问消息须限定 conversation.userId，工具记录须限定 agentRun.userId。当前没有数据库 RLS。业务写入前应剔除凭证、密钥和敏感请求头，尤其是 JSON 和错误字段。

使用专用测试库运行 npm run test:db。测试会写入随机记录，结束时清理本次记录。NODE_ENV=test 不会自动更换数据库。

## 第 5 阶段：普通对话与 SSE

在 .env 设置 OPENAI_API_KEY 和 OPENAI_MODEL，重启服务。OPENAI_BASE_URL 留空使用 OpenAI。
其他供应商填写受信任的 Chat Completions 基地址（例如 https://api.deepseek.com/v1），不要包含 /chat/completions。
模型凭证和消息都会发送给该地址。生产使用 HTTPS，切换供应商时同时更换对应密钥。
MODEL_TIMEOUT_MS 默认 60000。若兼容端点不识别 stream_options，设置 OPENAI_STREAM_USAGE=false。
供应商未返回用量时 usage 为 null。未配置密钥或模型时，已认证聊天请求返回 503。

先使用上文 POST /users 得到 $created.token。以下 PowerShell 示例延续同一个会话。

    $headers = @{ Authorization = "Bearer $($created.token)" }
    $payload = @{ message = '介绍一下你自己' } | ConvertTo-Json -Compress
    $turn = Invoke-RestMethod "$base/api/chat" -Method Post -Headers $headers -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($payload))
    $turn.content
    $next = @{ message = '用一句话总结'; conversationId = $turn.conversationId } | ConvertTo-Json -Compress
    $next | curl.exe -N -H "Authorization: $($headers.Authorization)" -H 'Content-Type: application/json' --data-binary '@-' "$base/api/chat/stream"

浏览器中使用 fetch POST 和 ReadableStream，按空行拆分 SSE 帧，跨网络分块保留不完整的 UTF-8 和帧。
start 返回会话 ID，delta 携带增量 content，done 返回 conversationId、runId、model、durationMs 和 usage。
流开启前的错误使用 HTTP JSON。流开启后的错误为 error 事件，只有 done 表示已完成落库。
同一会话正在执行时返回 409，其他用户的会话与不存在的会话统一返回 404。
上下文取最近最多 10 个成功轮次的输入与输出，历史正文最多 24000 个 UTF-16 代码单元，不含当前输入。
请求失败保留用户消息。数据库整体不可用或进程异常中断可能遗留 RUNNING，重试前先核实相应执行状态。
不要在消息中粘贴密码、密钥或其他敏感信息，消息正文和运行记录会保存在数据库。

npm run test:chat 使用真实 HTTP、官方 SDK、本机模拟模型和当前 DATABASE_URL，测试后删除本次记录。
建议使用独立测试库。测试不依赖外部密钥和模型额度。

## 6.5 单次任务内的多轮决策

POST /api/agent/test 沿用 /api/chat 的 Bearer 凭证和请求体。示例输入为
`{"message":"请调用工具计算 (3 + 4) × 5。先求和，再用求和结果做乘法。"}`。
可选 conversationId 必须属于当前用户。是否使用工具由模型决定。当前测试接口只公开
add_numbers 和 multiply_numbers，参数均为数字 a、b，返回给模型的成功结果仅允许有限数字。

AGENT_MAX_STEPS 默认 8，范围 1 到 100，计入最终回答。单步可以包含重试，
同一响应的多个工具按 6.6 的策略调度。最后一步如果仍请求工具，不再执行该批次，返回 MAX_STEPS_EXCEEDED。
工具调用的 ID 在本次运行内必须唯一。缺少工具或参数不合法时，模型可在剩余预算内调整；
权限拒绝、协议错误和任务取消会停止运行。没有自动重试工具。

成功响应包含 currentStep、modelCalls、toolCallCount、usage 和 durationMs。
toolCallCount 统计交给执行器的次数，包含参数校验失败，排除未派发的调用。
任一模型轮次缺失 usage 时汇总为 null。Agent 中间消息和工具结果随关键节点快照写入数据库。普通聊天和 SSE 保留原有路径，不使用工具循环。

npm run test:loop 可离线运行。npm run test:chat 使用配置的 PostgreSQL 和本机模拟模型，
覆盖 SDK 请求中的 assistant.tool_calls 与 tool_call_id 配对，不需要外部模型凭证。

## 6.6 有界并发与部分失败

AGENT_MAX_CONCURRENCY 默认 4（1～32），作用于单次 AgentRun 的当前批次。
AGENT_RUN_TIMEOUT_MS 默认 120000（1～3600000 毫秒），从 Runtime.run 开始计算，
覆盖模型请求、排队与全部工具轮次。模型单次超时和工具 metadata.timeoutMs 仍独立生效。
工具超时从派发开始计算。调用方取消为 CANCELLED，整体超时为 FAILED / AGENT_RUN_TIMEOUT。

只有连续的 executionType=READ、parallelSafe=true 且没有 dependsOn 的调用可以并发。
写操作、未知策略与有依赖的调用串行执行，前后均等待。dependsOn 是服务端声明的同批工具名列表，
要求各前置工具在本批中出现，且同名调用全部在此前成功。缺失、顺序不符或失败时返回 DEPENDENCY_FAILED，
不派发该调用。如果参数依赖其他工具的结果，应让模型在下一轮拿到结果再发起调用。

普通读取失败或超时会与成功结果一起按原始顺序送回模型。写入或未知类型工具执行失败、超时、
权限拒绝、公开结果筛选失败会停止本批并中止运行。未派发的剩余调用标记 NOT_EXECUTED。
取消不能撤销已提交的副作用。工具需要响应 signal。并发上限约束执行器在途调用，不保证外部服务已停止。
跨请求写入仍须通过业务权限、幂等键及数据库事务保护。

运行 npm run test:scheduler 验证并发、依赖、失败和超时，无需模型凭证或数据库。

## 6.7 Agent 执行治理

从 src/modules/agent/runtime/agent-loop.ts 开始读。每轮决策开始前检查剩余额度，
请求成功后累计 usage，派发前检查工具批次，执行时检查重复与连续失败。
所有限制按单次运行计算，配置名和默认值见 .env.example。

- 默认最多 8 步、16 次模型请求、32 次工具调用。一次重试占用一次请求，整批工具超出余量时不派发。
- SDK 重试关闭。Agent 对网络连接失败、408、临时 429、500/502/503/504 最多重试两次。
  退避窗口从 250ms 开始翻倍，随机等待不超过 5s。Retry-After 超过上限时停止。
  参数、鉴权、额度耗尽、单次超时和业务错误不自动重试。普通聊天和 SSE 不重放请求。
- 单次模型默认 60s，单工具默认 10s，整体默认 120s。HTTP 客户端可通过取消 fetch 停止请求，
  进程内可调用 runtime.cancel()。取消时状态为 CANCELLED，内部错误为 AGENT_CANCELLED，
  HTTP 断开沿用 CLIENT_DISCONNECTED。运行总超时为 FAILED / AGENT_RUN_TIMEOUT。
- 读工具连续返回相同结果且名称与参数不变时，默认第 4 次派发前停止。连续 5 次失败也会停止。
  比较时忽略 JSON 对象键顺序。写工具不会自动重试，成功后同名同参写入也会被拦截。
  writeStatus 为 NOT_STARTED、SUCCEEDED 或 UNKNOWN。未确认的写入需向业务系统核实。
- 预算按每次成功响应的完整上下文和生成内容累计。budget.source 为 actual、estimated 或 mixed。
  请求前按 JSON UTF-8 字节数除以 3 向上取整估算，按剩余额度设置 max_completion_tokens。
  响应后优先使用供应商 usage，缺失时使用估算。普通 SSE 缺失用量时额外返回 estimatedUsage。
  失败请求计入调用次数，无法获知的账单、缓存和分层定价不包括在内。
- 如需成本上限，按实际模型填写 AGENT_INPUT_USD_PER_MILLION 和 AGENT_OUTPUT_USD_PER_MILLION，
  再设置 AGENT_MAX_COST_USD。未提供单价时 costUsd 为 null。成本仅作运行控制，实际结算以供应商为准。
- npm run test:governance 运行离线治理测试。npm run test:chat 覆盖本地 SDK、HTTP 和 PostgreSQL 联调。

## 6.8 Agent 运行记录与恢复

部署时先运行 npm run db:deploy 和 npm run db:generate。通过 npm run test:chat
使用本地模拟模型和已配置的测试 PostgreSQL 验证。普通聊天沿用现有流程。
新 Agent 运行标记为 isAgent，旧记录不推断类型，不自动回放。

以下接口都使用已有的 Authorization Bearer 凭证，数据按当前用户隔离。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | /api/agent/runs?offset=0 | 按启动时间倒序，每页最多 30 条 |
| GET | /api/agent/runs?interrupted=true | 查找 RUNNING 且租约已过期的候选记录 |
| GET | /api/agent/runs/:runId | 运行汇总、工具摘要和逐次模型请求 |
| POST | /api/agent/runs/:runId/resume | 无请求体，原子认领并从已验证的检查点继续 |

重启后先查候选，再按需 POST 恢复。不会扫描并重放所有 RUNNING 记录。
运行租约为单次运行总超时加 15 秒提交缓冲，使用应用服务器时钟，多机需对时。
每次写入校验用户、会话、租约、版本与运行状态。竞争失败、活跃或已结束返回 409。
客户端丢失成功响应时先查询原 runId。重复提交新对话请求仍会创建新运行。

快照包含消息、调用结果、累计用量与已记录的活动耗时。停机等待时间不计入恢复后的运行预算。
已完成的工具按调用 ID 复用结果。仅允许当前无需额外权限的加法、乘法工具恢复，
未完成的读取最多补跑一次。模型请求结果不明、写操作、损坏的最新快照、权限变化或记录不符时，
保守转入 NEEDS_REVIEW，阻止会话继续执行。运维须先向外部系统核对副作用。
没有自动核销或强制重跑接口。仅凭本地事务无法保证外部写操作恰好执行一次。

工具参数保留原始 JSON 字符串，便于核对协议及非法输入。快照和内部审计表可能包含用户业务内容，
需限制数据库访问并按部署要求设置保留周期。运行查询只返回白名单字段。
模型重试按请求计数，toolCallId 按逻辑调用唯一，attempts 记录实际派发次数。
模型缺失 usage 时单次用量保留 null，汇总使用 usageSource 标记估算来源。
