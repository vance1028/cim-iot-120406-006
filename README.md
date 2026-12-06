# 路口过街语音的相位验证与切换

社区医院北门外两段过街共用一座安全岛的**语音配置受理与验证台架**。
台架输入使用合成相位和声音方向代码。只有公开台架能接收指令。
设备、场地和交班资料均为合成数据。

用 Node.js 22.14.0，**仅使用 Node.js 内置库**，无外部依赖。

## 这是什么

在给定的四设备 TCP 台架（`bench/device.mjs`，协议见《协议.md》）之上，
`src/` 实现了交管员需要的**语音配置受理与验证服务**：

- **只读消费合成相位**（`phase` 节拍），配置/复核本地提示器（`north` 旧款、`south` 新款）；
- 相位馈入与录音馈入**两条独立通道**接入，复核时才关联；
- 按设备表 `clockOffset/clockErrorSeconds` 做时钟回绕与误差容差对齐，
  把录音判定为 `valid`（与真正放行相位一致）/ `adjacent`（旁边提示器串入共用听区）/
  `residual`（上轮余声或旧机未停）；
- 路线来件解析为独立过街段，计算“标记可用之后的下一次正确相位”启用区间，
  对并发路线按共用扬声器/共用听区串行化，给出**可办启用区间**与**实际听得见的差异**；
- 办理一次真实静音与切换：旧机 4–8s 无声间隔策略、新机待切换槽暂持并
  **只在实际捕捉到指定相位后播报**、共用扬声器播完前不用于证明另一方向；
- 保存每条路线的台账：实际可用时间、哪些终端可能仍在生效、为何一条仍需现场核对、
  重连补样/中继回放能证明的时间范围；
- 所有写入都通过真实 TCP 协议打到台架并保存回包回执；端到端剧本会在进程内
  启动临时台架跑完全流程，24 项检查全部通过。

## 一键验收（推荐）

```bash
npm test                 # 既有协议测试 + 时钟/判定/计划/服务/端到端共 29 项
npm run accept           # 自包含端到端验收：启动临时四台架 -> 回放班次 -> 部署切换 -> 复核 -> 中文报告
npm run accept -- --json # 机器可读完整报告（含 checks 逐项结论，检查失败时退出码 1）
```

`npm run accept` 会打印《语音配置受理与验证报告》，直接回答：

1. 11 条班次记录的 tick 时钟核验；
2. 三条关键录音（t=11 码14 有效 / t=51 码19 越相余声 / t=73 码21 有效）的归属与理由；
3. `initial-cross`（旧全程，含被围挡封闭的 `island-a-market` 与无停止回执的旧侧）
   为何仍需现场核对；`detour`、`alternative` 两条新路线何时可用（首播 t=131、录音复核 t=134）；
4. 两条并发新路线的启用区间（`clinic-island-a` 相位1 窗口 90–108；
   `island-b-market` 相位3 窗口 130–150，t=131 播报）与 19/方向1 ↔ 21/方向2 的可听差异；
5. 静音 t=127（旧播报 120–127 恰好播完）→ 待切换槽 t=128 → 相位3 捕捉 t=130 → 首播 t=131；
6. north 中继行（receivedAt=80）只是 t=6 采样的重放，仅证明窗口 [4,8]s；
   ear 重连补样（原始采样 t=138/142，登记 t=145）把新码证据范围扩到 [135,145]s。

## 多终端台架 + HTTP 服务

可在不同终端分别启动需要的台架（与原 README 一致）：

```text
npm run device -- north 7320
npm run device -- south 7321
npm run device -- phase 7322
npm run device -- ear   7323
```

第二个参数为本地端口，传 0 时报告系统分配的端口；第三个参数可指定另一份设备表。
设备间独立启动和重启。然后启动受理服务并连接这些台架：

```bash
npm run serve -- --http-port 7330 --north 7320 --south 7321 --phase 7322 --ear 7323
# 或：node bin/server.mjs --http-port 7330 --north 7320 ...
```

不传设备端口时服务以证据模式运行（仍可调用 `POST /api/scenario/run` 自包含演练）。

### HTTP 接口（`node bin/server.mjs`，默认 7330）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康与已连接台架 |
| GET | `/api/materials` | 设备表、相位时刻表、段接线、词表、听区 |
| GET | `/api/report` | 当前服务全量验收报告 |
| GET | `/api/text-report` | 最近一次 scenario 的中文报告 |
| POST | `/api/scenario/run` | 自包含端到端剧本，返回完整报告与 `checks` |
| POST | `/api/ingest` | 接入原始记录 `{record:{device,channel,...}, forward?}` |
| POST | `/api/routes` | 受理路线来件（body 同 `data/shift.json` 的 request） |
| GET | `/api/routes` / `/api/routes/:id` | 路线台账视图 / 单路线查询 |
| POST | `/api/plan` | 并发计划 `{ids, at}`：启用区间、串行化分配、可听差异 |
| POST | `/api/routes/:id/plan` | 单路线计划 |
| POST | `/api/routes/:id/verify` | 复核 `{at, evidenceAfter?}` |
| GET | `/api/devices/:id/read` | 经协议读台架当前寄存器 |
| POST | `/api/deploy` | 真实写入 `{device,values,at,kind,label,routeIds}`，返回回执 |

示例：

```bash
curl -s -X POST localhost:7330/api/scenario/run | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const r=JSON.parse(d);console.log(r.checks.ok,r.checks.failedCount)})'
curl -s -X POST localhost:7330/api/plan -H 'content-type: application/json' \
  -d '{"ids":["detour","alternative"],"at":100}'
```

## 模块布局

```
bench/device.mjs      给定的四设备 TCP 台架（旧帧 + JSON 行），未改动协议
bench/protocol.mjs    两代协议客户端（帧编解码/校验和、JSON 行、统一 read/write/observe/restart）
data/site.json        场地、设备表（时钟偏移/误差）、听区、步行时间、相位映射、词表、围挡
data/shift.json       班始原始观测（referenceAt/receivedAt/tick 分开）与三方来件
data/schedule.json    合成相位时刻表、段→设备/接点/词码接线、语音时长、切换策略
src/clock.mjs         tick↔参考秒回绕模型、误差容差、节拍放行区间
src/materials.mjs     资料载入与仓库路径
src/model.mjs         域模型索引、路线解析、步行转接
src/store.mjs         证据库：相位/语音/录音分通道，脉冲与播报占用，重连补样与回放身份
src/correlate.mjs     时钟对齐、录音三分类、段证据链（相位-配置-脉冲-录音）、班次复核
src/planner.mjs       启用窗口、并发资源串行化、静音切换计划、可听差异
src/service.mjs       CrosswalkService：接入、部署回执、路线台账、查询投影、报告汇总
src/acceptance.mjs    端到端剧本 runAcceptanceScenario() 与 evaluateReport() 24 项检查
src/report.mjs        中文文本报告格式化
src/http.mjs          Node 内置 http 的 JSON 服务
bin/accept.mjs        命令行验收（--json）
bin/server.mjs        常驻 HTTP 服务
test/*.test.mjs       29 项测试（协议客户端、时钟、判定、计划、端到端、HTTP）
```

## 关键业务规则的落点

- **时钟误差区分来源**：`src/clock.mjs` 的容差 = 两设备 `clockErrorSeconds` 之和；
  `src/correlate.mjs` 用它对齐脉冲/录音/相位节拍，并用节拍“剩余秒”证明放行区间。
- **内容、朝向、见证区与有效相位一致**：`verifySegmentChain` 要求
  相位放行节拍 + 匹配槽位/接点 + 音频脉冲（旧机必须有）+ 声强≥`audibilityMinimum`
  且判定 `valid` 的同区录音，缺一即不闭合。
- **旧侧无停止回执不纳入新覆盖**：台账终端 `mayStillBeActive` 同时要求
  有写入/停止回执或本轮脉冲+录音证明；`initial-cross` 的 south 旧段因此标 `field_check`。
- **一次真实静音与切换**：剧本对 south 依次发出 config（t=105）→ mute（t=127）→
  arm 待切换槽（t=128）三次真实写入并保存 seq/boot/回显；旧播报占用 120–127 与静音对齐；
  新播报严格发生在相位3节拍 t=130 之后（t=131）。
- **共用扬声器串行化**：`planConcurrentRoutes` 对 `speaker:<device>` 与 `zone:<n>`
  资源按播报区间加锁，不同签名重叠时顺延到占用结束。
- **重连补样 vs 中继回放**：`EvidenceStore` 以 `(device,boot,sequence)` 识别采样身份；
  中继行保留原 `referenceAt/tick` 只新增 `receivedAt`，不扩展采样证明范围；
  `noteReconnect` 的补样携带原始采样时刻，证明范围按采样区间±最大时钟误差计算。

## 协议摘要（详见《协议.md》）

| 设备 | 接线 | 数据项 | 现场值顺序 | 可写 |
| --- | --- | --- | --- | --- |
| `north` | legacy | `voice` | 语音码、方向、可听区、是否已播 | 是 |
| `south` | modern | `voice` | 语音码、方向、可听区、等待触发的相位 | 是 |
| `phase` | modern | `beat` | 相位、是否放行、剩余秒、维护记号 | 否 |
| `ear` | modern | `heard` | 实际听见的语音码、方向、听区、声强 | 否 |

旧款固定 20 字节小端帧（`0x54` 头、请求码 1读/2写/3注入/4重启、`0x81/0xff` 应答、
偏移18 为前18字节和低16位）；新款每行一项 UTF-8 JSON。
写入回包回显当前台架寄存器；现场会另外报告采到了什么或实际执行到了哪里。
设备计数 16 位，归零要结合重启号；不同设备上相同序号不表示同一观测。
