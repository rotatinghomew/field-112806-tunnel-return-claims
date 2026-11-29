import test from 'node:test';
import assert from 'node:assert/strict';
import { validateFeeds } from '../src/model.mjs';
import { loadModel, replay } from '../src/scenario.mjs';
import { REASON } from '../src/engine.mjs';
import { flowView, overview, poolView, requestView, siteView } from '../src/views.mjs';

const model = await loadModel();

function begin(engine, over) {
  return engine.applyTraffic({ kind: 'begin', ...over });
}

function sendReturn(engine, over) {
  return engine.applyTraffic({ kind: 'return', ...over });
}

test('重叠网段的两个站各自独立建立来回通信', () => {
  const engine = replay(model);
  assert.equal(engine.requests.get('r1').slot, 'slot-a');
  assert.equal(engine.requests.get('r2').slot, 'slot-b');
  assert.equal(engine.verdicts.get('f1').verdict, 'accepted');
  assert.equal(engine.verdicts.get('f5').verdict, 'accepted');
  // 两个站目标地址端口完全相同，但诊断流相互独立
  const flowA = engine.flows.get('flow-a');
  const flowB = engine.flows.get('flow-b');
  assert.equal(flowA.site, 's1');
  assert.equal(flowB.site, 's2');
  assert.equal(flowA.target, flowB.target);
  assert.notEqual(flowA.slot, flowB.slot);
});

test('备用隧道只收到出站确认时不能提前承接返回', () => {
  const engine = replay(model);
  const verdict = engine.verdicts.get('f2');
  assert.equal(verdict.verdict, 'rejected');
  assert.equal(verdict.reason, REASON.INGRESS_NOT_INSTALLED);
});

test('新链路身份证明属于同一站时在限时内承接返回流', () => {
  const engine = replay(model);
  const verdict = engine.verdicts.get('f3');
  assert.equal(verdict.verdict, 'delivered');
  assert.equal(verdict.via, 'takeover');
  assert.equal(verdict.postAuthorization, false);
});

test('另一站用相同目标地址和端口也接不到这份响应', () => {
  const engine = replay(model);
  const verdict = engine.verdicts.get('f4');
  assert.equal(verdict.verdict, 'rejected');
  assert.equal(verdict.reason, REASON.CROSS_SITE);
  const view = flowView(engine, 'flow-a');
  const record = view.records.find(r => r.id === 'f4');
  assert.equal(record.decision.verdict, 'rejected');
  // flow-a 已建立的返回里只有 f3 被交付
  assert.deepEqual(
    view.records.filter(r => r.decision?.verdict === 'delivered').map(r => r.id),
    ['f3']
  );
});

test('维护授权到期后不能再开新的诊断流', () => {
  const engine = replay(model, { upto: 6 });
  const verdict = begin(engine, {
    id: 'x1', at: 23, flow: 'flow-x', tunnel: 't1', slot: 'slot-a',
    source: '198.51.100.4:3210', destination: '192.0.2.21:9443',
  });
  assert.equal(verdict.verdict, 'rejected');
  assert.equal(verdict.reason, REASON.AUTHORIZATION_EXPIRED);
});

test('承接前仍在合法有效期的回复可循原路径返回', () => {
  const engine = replay(model, { upto: 6 });
  const verdict = sendReturn(engine, {
    id: 'x2', at: 10, flow: 'flow-a', tunnel: 't1', slot: 'slot-a',
    source: '192.0.2.21:9443', destination: '198.51.100.4:3210',
  });
  assert.equal(verdict.verdict, 'delivered');
  assert.equal(verdict.via, 'original');
  assert.equal(verdict.postAuthorization, false);
});

test('授权届满后已发回复在回收期限内继续交付，释放后不再交付', () => {
  // e8（t1 ingress released，at=35）之前的回放：draining 中的旧路径仍交付
  const before = replay(model, { upto: 34 });
  const draining = sendReturn(before, {
    id: 'x3', at: 34, flow: 'flow-a', tunnel: 't1', slot: 'slot-a',
    source: '192.0.2.21:9443', destination: '198.51.100.4:3210',
  });
  assert.equal(draining.verdict, 'delivered');
  assert.equal(draining.postAuthorization, true);
  assert.equal(draining.mappingState, 'draining');

  const engine = replay(model);
  const released = sendReturn(engine, {
    id: 'x4', at: 36, flow: 'flow-a', tunnel: 't1', slot: 'slot-a',
    source: '192.0.2.21:9443', destination: '198.51.100.4:3210',
  });
  assert.equal(released.verdict, 'rejected');
  assert.equal(released.reason, REASON.MAPPING_RELEASED);

  // 承接路径（t2）未释放，届满后的回复仍可交付
  const takeover = sendReturn(engine, {
    id: 'x5', at: 36, flow: 'flow-a', tunnel: 't2', slot: 'slot-a',
    source: '192.0.2.21:9443', destination: '198.51.100.4:3210',
  });
  assert.equal(takeover.verdict, 'delivered');
  assert.equal(takeover.via, 'takeover');
  assert.equal(takeover.postAuthorization, true);
});

test('容量不足时告知哪项变更须等，释放确认前不凭超时回收', () => {
  const engine = replay(model);
  const view = requestView(engine, 'r4');
  assert.equal(view.status, 'waiting');
  assert.equal(view.wait.since, 23);
  // 初始判定（日志）：slot-a 被 r1、r3 持有，slot-b 被 r2 持有
  const waiting = engine.journal.find(e => e.type === 'request-waiting' && e.request === 'r4');
  const bySlot = Object.fromEntries(waiting.mustWaitFor.map(entry => [entry.slot, entry]));
  assert.deepEqual(bySlot['slot-a'].needReleaseOf, ['r1', 'r3']);
  assert.deepEqual(bySlot['slot-b'].needReleaseOf, ['r2']);
  // r1 的 released 回执（e8，at=35）到达后 slot-a 仍被 r3 持有，r4 继续等待
  const retries = engine.journal.filter(e => e.type === 'waiter-retried' && e.request === 'r4');
  assert.equal(retries.length, 1);
  assert.equal(retries[0].outcome, 'still-waiting');
  assert.deepEqual(
    retries[0].mustWaitFor.find(m => m.slot === 'slot-a').needReleaseOf,
    ['r3']
  );
  // 视图反映刷新后的当前阻塞原因
  assert.deepEqual(
    view.wait.mustWaitFor.find(m => m.slot === 'slot-a').needReleaseOf,
    ['r3']
  );
});

test('释放确认后槽位回收并重复分配给别站', () => {
  const engine = replay(model);
  engine.applyReceipt({ id: 'e9', at: 40, tunnel: 't2', request: 'r3', slot: 'slot-a', side: 'ingress', state: 'released' });
  const view = requestView(engine, 'r4');
  assert.equal(view.status, 'assigned');
  assert.equal(view.slot, 'slot-a');
  assert.equal(view.kind, 'new');
  engine.applyReceipt({ id: 'e10', at: 41, tunnel: 't4', request: 'r4', slot: 'slot-a', side: 'egress', state: 'applied' });
  engine.applyReceipt({ id: 'e11', at: 41, tunnel: 't4', request: 'r4', slot: 'slot-a', side: 'ingress', state: 'applied' });
  const accepted = begin(engine, {
    id: 'x6', at: 42, flow: 'flow-d', tunnel: 't4', slot: 'slot-a',
    source: '198.51.100.4:3210', destination: '192.0.2.69:9443',
  });
  assert.equal(accepted.verdict, 'accepted');
  const delivered = sendReturn(engine, {
    id: 'x7', at: 43, flow: 'flow-d', tunnel: 't4', slot: 'slot-a',
    source: '192.0.2.69:9443', destination: '198.51.100.4:3210',
  });
  assert.equal(delivered.verdict, 'delivered');
  assert.equal(delivered.via, 'original');
});

test('一方断开时其他站仍可在已安装的授权上维护', () => {
  const engine = replay(model); // s1 旧映射已于 35 释放
  const accepted = begin(engine, {
    id: 'x8', at: 40, flow: 'flow-c', tunnel: 't3', slot: 'slot-b',
    source: '198.51.100.5:3210', destination: '192.0.2.21:9443',
  });
  assert.equal(accepted.verdict, 'accepted');
  const delivered = sendReturn(engine, {
    id: 'x9', at: 41, flow: 'flow-c', tunnel: 't3', slot: 'slot-b',
    source: '192.0.2.21:9443', destination: '198.51.100.5:3210',
  });
  assert.equal(delivered.verdict, 'delivered');
});

test('隧道身份必须属于站点，主机必须在站点网段内', () => {
  const engine = replay(model);
  const foreign = engine.applyRequest({ at: 40, site: 's1', tunnel: 't3', host: '192.0.2.30', port: 9443, until: 60 });
  assert.equal(foreign.type, 'request-rejected');
  assert.equal(foreign.reason, REASON.FOREIGN_TUNNEL);
  const outside = engine.applyRequest({ at: 41, site: 's3', tunnel: 't4', host: '192.0.2.21', port: 9443, until: 60 });
  assert.equal(outside.type, 'request-rejected');
  assert.equal(outside.reason, REASON.HOST_OUTSIDE_NET);
});

test('超时本身不释放槽位，待释放原因可查', () => {
  const engine = replay(model);
  const pool = poolView(engine, 46);
  const slotA = pool.slots.find(s => s.id === 'slot-a');
  const slotB = pool.slots.find(s => s.id === 'slot-b');
  assert.equal(slotA.held, true); // r3 授权 38 已届满但无 released 回执
  assert.equal(slotB.held, true); // r2 授权 45 已届满但无 released 回执
  assert.match(slotA.holdings[0].pendingRelease, /不能仅凭超时视为空位/);
  assert.match(slotB.holdings[0].pendingRelease, /旧隧道返回仍可能到达/);
  assert.equal(pool.waiting.length, 1);
  assert.equal(pool.waiting[0].request, 'r4');
});

test('承接晚于旧映射释放时刻则不得接管旧流返回，但新流可用回收槽位', () => {
  const synthetic = validateFeeds({
    sites: [{ id: 'sa', tenant: 'ta', net: '10.0.0.0/29', tunnels: ['ta1', 'ta2'] }],
    pool: [{ id: 'pa', address: '203.0.113.1' }],
    requests: [
      { id: 'ra1', at: 0, site: 'sa', tunnel: 'ta1', host: '10.0.0.2', port: 9000, until: 20 },
      { id: 'ra2', at: 11, site: 'sa', tunnel: 'ta2', host: '10.0.0.2', port: 9000, until: 40 },
    ],
    receipts: [
      { id: 'ea1', at: 1, tunnel: 'ta1', request: 'ra1', slot: 'pa', side: 'egress', state: 'applied' },
      { id: 'ea2', at: 1, tunnel: 'ta1', request: 'ra1', slot: 'pa', side: 'ingress', state: 'applied' },
      { id: 'ea3', at: 10, tunnel: 'ta1', request: 'ra1', slot: 'pa', side: 'ingress', state: 'released' },
      { id: 'ea4', at: 12, tunnel: 'ta2', request: 'ra2', slot: 'pa', side: 'egress', state: 'applied' },
      { id: 'ea5', at: 12, tunnel: 'ta2', request: 'ra2', slot: 'pa', side: 'ingress', state: 'applied' },
    ],
    traffic: [
      { id: 'fa1', at: 5, flow: 'fx', tunnel: 'ta1', slot: 'pa', source: '203.0.113.1:5000', destination: '10.0.0.2:9000', kind: 'begin' },
      { id: 'fa2', at: 13, flow: 'fx', tunnel: 'ta2', slot: 'pa', source: '10.0.0.2:9000', destination: '203.0.113.1:5000', kind: 'return' },
      { id: 'fa3', at: 14, flow: 'fy', tunnel: 'ta2', slot: 'pa', source: '203.0.113.1:5000', destination: '10.0.0.2:9000', kind: 'begin' },
      { id: 'fa4', at: 15, flow: 'fy', tunnel: 'ta2', slot: 'pa', source: '10.0.0.2:9000', destination: '203.0.113.1:5000', kind: 'return' },
    ],
  });
  const engine = replay(synthetic);
  assert.equal(engine.requests.get('ra2').kind, 'new'); // 旧映射已释放，ra2 不是切换而是回收后再分配
  const late = engine.verdicts.get('fa2');
  assert.equal(late.verdict, 'rejected');
  assert.equal(late.reason, REASON.TAKEOVER_TOO_LATE);
  assert.equal(engine.verdicts.get('fa3').verdict, 'accepted');
  assert.equal(engine.verdicts.get('fa4').verdict, 'delivered');
});

test('回执校验身份、槽位与状态迁移', () => {
  const engine = replay(model);
  const identity = engine.applyReceipt({ at: 40, tunnel: 't1', request: 'r3', slot: 'slot-a', side: 'ingress', state: 'released' });
  assert.equal(identity.type, 'receipt-rejected');
  assert.equal(identity.reason, REASON.IDENTITY_MISMATCH);
  const unassigned = engine.applyReceipt({ at: 41, tunnel: 't4', request: 'r4', slot: 'slot-a', side: 'ingress', state: 'applied' });
  assert.equal(unassigned.type, 'receipt-rejected');
  assert.equal(unassigned.reason, REASON.REQUEST_NOT_ASSIGNED);
  const illegal = engine.applyReceipt({ at: 42, tunnel: 't3', request: 'r2', slot: 'slot-b', side: 'ingress', state: 'applied' });
  assert.equal(illegal.type, 'receipt-rejected');
  assert.equal(illegal.reason, REASON.ILLEGAL_TRANSITION);
});

test('事件时间不得倒退', () => {
  const engine = replay(model);
  assert.throws(
    () => begin(engine, { at: 1, flow: 'flow-z', tunnel: 't1', slot: 'slot-a', source: '198.51.100.4:3210', destination: '192.0.2.21:9443' }),
    /早于当前时钟/
  );
});

test('查询视图：正反路径、持有与概览', () => {
  const engine = replay(model);
  const flow = flowView(engine, 'flow-a');
  assert.equal(flow.forward.tunnel, 't1');
  assert.equal(flow.reverse.effective.tunnel, 't2');
  assert.equal(flow.reverse.segments.length, 2);

  const site = siteView(engine, 's1');
  assert.equal(site.requests.length, 2);
  assert.deepEqual(site.holdings.map(h => h.slot), ['slot-a']);
  const mapping = site.mappings.find(m => m.request === 'r1');
  assert.equal(mapping.state, 'released');

  const info = overview(engine);
  assert.equal(info.requests.assigned, 3);
  assert.equal(info.requests.waiting, 1);
  assert.equal(info.pool.held, 2);
});
