// 查询视图：按站点或某条诊断查生效的正反路径、未分配与待释放的原因。

function countBy(values) {
  const out = {};
  for (const value of values) out[value] = (out[value] ?? 0) + 1;
  return out;
}

function mappingView(engine, mapping, at) {
  return {
    request: mapping.request,
    slot: mapping.slot,
    tunnel: mapping.tunnel,
    state: engine.mappingStateAt(mapping, at),
    egress: mapping.egress,
    ingress: mapping.ingress,
  };
}

function flowSummary(engine, flow) {
  const records = engine.records.filter(r => r.flow === flow.id);
  return {
    id: flow.id,
    request: flow.request,
    beganAt: flow.beganAt,
    forward: { source: flow.transit, destination: flow.target, tunnel: flow.tunnel, slot: flow.slot },
    verdicts: countBy(records.map(r => engine.verdicts.get(r.id)?.verdict ?? 'pending')),
  };
}

export function overview(engine) {
  const at = engine.clock ?? 0;
  const requests = [...engine.requests.values()];
  const flows = [...engine.flows.values()];
  return {
    clock: engine.clock,
    sites: engine.model.sites.map(site => ({
      id: site.id,
      tenant: site.tenant,
      net: site.net,
      tunnels: site.tunnels,
      requests: requests.filter(r => r.site === site.id).length,
      flows: flows.filter(f => f.site === site.id).length,
    })),
    pool: {
      total: engine.model.slots.length,
      held: engine.model.slots.filter(slot => engine.heldAt(slot.id, at)).length,
      waiting: engine.waiting.length,
    },
    requests: {
      total: requests.length,
      assigned: requests.filter(r => r.status === 'assigned').length,
      waiting: requests.filter(r => r.status === 'waiting').length,
      expired: requests.filter(r => r.status === 'expired').length,
    },
    traffic: {
      total: engine.records.length,
      verdicts: countBy([...engine.verdicts.values()].map(v => v.verdict)),
    },
    journal: engine.journal.length,
  };
}

export function siteView(engine, siteId, at) {
  const site = engine.model.siteById.get(siteId);
  if (!site) return null;
  const when = at ?? engine.clock ?? 0;
  return {
    site: site.id,
    tenant: site.tenant,
    net: site.net,
    tunnels: site.tunnels,
    at: when,
    requests: [...engine.requests.values()]
      .filter(r => r.site === siteId)
      .map(r => ({ id: r.id, at: r.at, until: r.until, tunnel: r.tunnel, target: r.target, status: r.status, slot: r.slot, kind: r.kind })),
    mappings: [...engine.mappings.values()]
      .filter(m => m.site === siteId)
      .map(m => mappingView(engine, m, when)),
    flows: [...engine.flows.values()]
      .filter(f => f.site === siteId)
      .map(f => flowSummary(engine, f)),
    holdings: engine.model.slots
      .map(slot => ({ slot: slot.id, address: slot.address, holders: engine.holdings(slot.id, when).filter(h => h.site === siteId) }))
      .filter(entry => entry.holders.length > 0),
  };
}

export function flowView(engine, flowId) {
  const flow = engine.flows.get(flowId);
  const records = engine.records
    .filter(r => r.flow === flowId)
    .map(r => ({ ...r, decision: engine.verdicts.get(r.id) ?? null }));
  if (!flow && records.length === 0) return null;
  const at = engine.clock ?? 0;
  let reverse = null;
  if (flow) {
    const segments = [...engine.mappings.values()]
      .filter(m => m.slot === flow.slot && m.site === flow.site && m.target === flow.target && m.ingress.appliedAt != null)
      .sort((a, b) => a.ingress.appliedAt - b.ingress.appliedAt)
      .map(m => ({
        request: m.request,
        tunnel: m.tunnel,
        slot: m.slot,
        role: m.request === flow.request ? 'original' : 'takeover',
        from: m.ingress.appliedAt,
        to: m.ingress.releasedAt,
        state: engine.mappingStateAt(m, at),
      }));
    const effective = [...segments].reverse().find(s => s.from <= at && (s.to == null || at < s.to)) ?? null;
    reverse = { effective, segments };
  }
  return {
    flow: flowId,
    established: Boolean(flow),
    ...(flow ? {
      site: flow.site,
      tenant: engine.model.siteById.get(flow.site)?.tenant ?? null,
      request: flow.request,
      slot: flow.slot,
      beganAt: flow.beganAt,
      forward: { source: flow.transit, destination: flow.target, tunnel: flow.tunnel, slot: flow.slot },
      reverse,
    } : {}),
    records,
  };
}

export function poolView(engine, at) {
  const when = at ?? engine.clock ?? 0;
  return {
    at: when,
    slots: engine.model.slots.map(slot => {
      const holdings = engine.holdings(slot.id, when).map(h => ({
        ...h,
        pendingRelease: h.until != null && h.until < when
          ? `授权已于 ${h.until} 届满，仍未收到 released 回执；旧隧道返回仍可能到达，不能仅凭超时视为空位`
          : null,
      }));
      return { id: slot.id, address: slot.address, held: holdings.length > 0, holdings };
    }),
    waiting: engine.waiting.map(id => {
      const request = engine.requests.get(id);
      return {
        request: request.id,
        site: request.site,
        target: request.target,
        since: request.wait?.since ?? null,
        until: request.until,
        mustWaitFor: request.wait?.mustWaitFor ?? [],
        note: '容量不足：该变更须等待上述任一槽位的全部持有映射确认 released 后才能安装；超过 until 仍未排期将标记 expired',
      };
    }),
  };
}

export function requestView(engine, requestId) {
  const request = engine.requests.get(requestId);
  if (!request) return null;
  const at = engine.clock ?? 0;
  const mapping = engine.mappings.get(requestId);
  return {
    id: request.id,
    site: request.site,
    tunnel: request.tunnel,
    host: request.host,
    port: request.port,
    target: request.target,
    at: request.at,
    until: request.until,
    status: request.status,
    slot: request.slot,
    kind: request.kind,
    mapping: mapping ? mappingView(engine, mapping, at) : null,
    wait: request.wait ? {
      since: request.wait.since,
      mustWaitFor: request.wait.mustWaitFor,
      note: '容量不足：该变更须等待上述任一槽位的全部持有映射确认 released 后才能安装；超过 until 仍未排期将标记 expired',
    } : null,
  };
}
