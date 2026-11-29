import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.mjs';

test('演练服务 API：查询与现场操作', async (t) => {
  const { server } = await createApp();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async path => (await fetch(base + path)).json();
  const post = async (path, body) => (await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));

  await t.test('按诊断流查正反路径与跨站拦截', async () => {
    const info = await get('/api/overview');
    assert.equal(info.sites.length, 3);
    const flow = await get('/api/flows/flow-a');
    assert.equal(flow.established, true);
    assert.equal(flow.forward.tunnel, 't1');
    assert.equal(flow.reverse.effective.tunnel, 't2');
    const f4 = flow.records.find(r => r.id === 'f4');
    assert.equal(f4.decision.verdict, 'rejected');
    assert.equal(f4.decision.reason, 'cross-site');
  });

  await t.test('容量不足时查询未分配与待释放原因', async () => {
    const pool = await get('/api/pool');
    assert.equal(pool.waiting.length, 1);
    assert.equal(pool.waiting[0].request, 'r4');
    const r4 = await get('/api/requests/r4');
    assert.equal(r4.status, 'waiting');
    assert.ok(r4.wait.mustWaitFor.length >= 1);
  });

  await t.test('模拟数据收发：一方断开不影响他站维护', async () => {
    const begin = await (await post('/api/traffic', {
      at: 40, flow: 'flow-c', tunnel: 't3', slot: 'slot-b',
      source: '198.51.100.5:3210', destination: '192.0.2.21:9443', kind: 'begin',
    })).json();
    assert.equal(begin.verdict, 'accepted');
    const returned = await (await post('/api/traffic', {
      at: 41, flow: 'flow-c', tunnel: 't3', slot: 'slot-b',
      source: '192.0.2.21:9443', destination: '198.51.100.5:3210', kind: 'return',
    })).json();
    assert.equal(returned.verdict, 'delivered');
  });

  await t.test('网络申请校验隧道身份', async () => {
    const rejected = await (await post('/api/requests', {
      at: 42, site: 's1', tunnel: 't3', host: '192.0.2.30', port: 9443, until: 60,
    })).json();
    assert.equal(rejected.type, 'request-rejected');
    assert.equal(rejected.reason, 'foreign-tunnel');
  });

  await t.test('撤下旧映射后等待者获得回收槽位', async () => {
    const released = await (await post('/api/teardown', { request: 'r3', at: 45 })).json();
    assert.ok(Array.isArray(released));
    const r4 = await get('/api/requests/r4');
    assert.equal(r4.status, 'assigned');
    assert.equal(r4.slot, 'slot-a');
  });

  await t.test('事件时间倒退被拒绝', async () => {
    const res = await post('/api/traffic', {
      at: 1, flow: 'flow-z', tunnel: 't1', slot: 'slot-a',
      source: '198.51.100.4:3210', destination: '192.0.2.21:9443', kind: 'begin',
    });
    assert.equal(res.status, 400);
  });
});
