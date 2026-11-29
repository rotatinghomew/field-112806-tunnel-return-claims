import { listFeeds, readFeed } from './data.mjs';
import { validateFeeds } from './model.mjs';
import { Engine } from './engine.mjs';

// 从一个资料目录载入五组演练资料并校验。
export async function loadModel(dir) {
  const names = await listFeeds(dir);
  const feeds = {};
  for (const name of names) feeds[name] = await readFeed(name, dir);
  return validateFeeds(feeds);
}

// 同一时刻的事件按 申请 → 回执 → 流量 处理，同类别保持录入顺序。
const EVENT_RANK = { request: 0, receipt: 1, traffic: 2 };

export function replay(model, { upto } = {}) {
  const engine = new Engine(model);
  const events = [
    ...model.requests.map((raw, index) => ({ at: raw.at, rank: EVENT_RANK.request, index, kind: 'request', raw })),
    ...model.receipts.map((raw, index) => ({ at: raw.at, rank: EVENT_RANK.receipt, index, kind: 'receipt', raw })),
    ...model.traffic.map((raw, index) => ({ at: raw.at, rank: EVENT_RANK.traffic, index, kind: 'traffic', raw })),
  ]
    .filter(event => upto == null || event.at <= upto)
    .sort((a, b) => (a.at - b.at) || (a.rank - b.rank) || (a.index - b.index));
  for (const event of events) {
    if (event.kind === 'request') engine.applyRequest(event.raw);
    else if (event.kind === 'receipt') engine.applyReceipt(event.raw);
    else engine.applyTraffic(event.raw);
  }
  return engine;
}
