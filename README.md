# 合成 VPN 互联的地址重叠与返回隔离

VPN 演练资料描述两个站的地址重叠、分配槽和正反回执。模拟输入为连通观察，不创建真实隧道。

使用 Node.js 22.23.4。运行 `npm test` 检查资料，运行 `npm run data` 查看数据源及记录数。
`npm run data -- sites` 只输出这个来源的记录。

## 输入资料

每个来源使用 UTF-8 NDJSON，每行一个对象。id 为源内的记录或业务标识，是否可重复由来源定义决定。多来源记录按各自时间字段解释。

- `data/sites.ndjson`。可用字段为 `id tenant net tunnels`。net 可以在不同 tenant 内相同。tunnels 为有权代表此站点的线路。
- `data/pool.ndjson`。可用字段为 `id address`。地址为本地中转抽象地址。
- `data/requests.ndjson`。可用字段为 `id at site tunnel host port until`。申请在 until 届满后不得用于发起新的维护流。
- `data/receipts.ndjson`。可用字段为 `id at tunnel request slot side state`。side 为 ingress 或 egress。state 为 applied、draining 或 released。
- `data/traffic.ndjson`。可用字段为 `id at flow tunnel slot source destination kind`。flow 是同一请求会话的合成标识，kind 为 begin 或 return。

`src/data.mjs` 提供按来源读取原始对象的入口，`data/format.json` 保存导出字段和引用的对应关系。
