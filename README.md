# 合成 VPN 互联的地址重叠与返回隔离

VPN 演练资料描述两个站的地址重叠、分配槽和正反回执。模拟输入为连通观察，不创建真实隧道。

使用 Node.js 22.23.4。运行 `npm test` 检查资料，运行 `npm run data` 查看数据源及记录数。
`npm run data -- sites` 只输出这个来源的记录。

## 演练服务

在资料之上提供本地互联演练服务：回放五组资料后，可继续现场操作网络申请、模拟数据收发、切换与撤下，并按站点或某条诊断查询生效的正反路径、未分配与待释放的原因。

- `npm start`（或 `node src/server.mjs --port 8080 [--data-dir DIR]`）启动 HTTP 服务，状态驻留，适合多步演练。
- `node src/cli.mjs <命令>` 单次执行：先回放资料再应用一个操作或查询（`replay`、`overview`、`journal`、`pool`、`site <id>`、`flow <id>`、`request <id>`、`apply`、`switch`、`receipt`、`begin`、`return`、`teardown`、`serve`）。
- `npm run replay` 等价于 `node src/cli.mjs replay`，输出全部判定日志与概览。

### 规则语义

- 分配：申请到达时，同站同目标（host:port）存在在持映射则判定为切换，复用同一中转槽位；否则占用一个空槽位；无空位则进入等待队列，并报告每个槽位的持有者与须等待的 released 回执。
- 持有：槽位自分配起被持有，直到入站（ingress）方向确认 released。仅凭 until 届满（超时）不回收——旧隧道返回仍可能到达。释放回执到达后按到达顺序重试等待队列，容量确实不足时告知哪项变更须等；超过 until 仍未排期的申请标记 expired。
- 出站（begin）：要求命中已分配授权、在授权窗口内（at ≤ t ≤ until，until 含端点）、映射出站方向已 applied、源地址为槽位中转地址。授权届满后不得发起新的维护流。
- 入站（return）：诊断流须已建立，源/目的与已建立流一致，槽位一致；隧道身份必须属于该诊断所在站点——另一站即使用相同的目标地址和端口也不送达（cross-site）。
- 承接：返回经非原隧道到达时，要求该隧道在同站名下、映射入站已确认（备用只收到出站确认时不能提前承接）、且完整安装不晚于旧映射释放时刻（限时承接）。承接前仍在合法有效期的回复可循原路径返回。
- 届满后的回复：授权到期只挡新流；已发回复在回收期限内（映射未释放）继续交付，判定中标注 postAuthorization。映射释放后到达的返回一律拒收。
- 同一时刻的事件按 申请 → 回执 → 流量 处理，同类别保持录入顺序；现场操作的时间不得早于当前时钟。
- 各站状态相互隔离：一方断开（draining/released）不影响其他站在已安装授权上的维护。

### HTTP API

- `GET /api/overview`、`/api/journal`、`/api/pool?at=T`
- `GET /api/sites`、`/api/sites/:id?at=T`、`/api/flows/:id`、`/api/requests/:id`
- `POST /api/requests`（或 `/api/switch`）：`{site, tunnel, host, port, until, at?, id?}`，同站同目标自动识别为切换
- `POST /api/receipts`：`{tunnel, request, slot, side, state, at?, id?}`，side 为 ingress/egress，state 为 applied/draining/released
- `POST /api/traffic`：`{flow, tunnel, slot, source, destination, kind, at?, id?}`，kind 为 begin/return
- `POST /api/teardown`：`{request, at?}`，为映射所有已应用方向补 released 回执

判定原因码见 `src/engine.mjs` 的 `REASON`。

## 输入资料

每个来源使用 UTF-8 NDJSON，每行一个对象。id 为源内的记录或业务标识，是否可重复由来源定义决定。多来源记录按各自时间字段解释。

- `data/sites.ndjson`。可用字段为 `id tenant net tunnels`。net 可以在不同 tenant 内相同。tunnels 为有权代表此站点的线路。
- `data/pool.ndjson`。可用字段为 `id address`。地址为本地中转抽象地址。
- `data/requests.ndjson`。可用字段为 `id at site tunnel host port until`。申请在 until 届满后不得用于发起新的维护流。
- `data/receipts.ndjson`。可用字段为 `id at tunnel request slot side state`。side 为 ingress 或 egress。state 为 applied、draining 或 released。
- `data/traffic.ndjson`。可用字段为 `id at flow tunnel slot source destination kind`。flow 是同一请求会话的合成标识，kind 为 begin 或 return。

`src/data.mjs` 提供按来源读取原始对象的入口，`data/format.json` 保存导出字段和引用的对应关系。
