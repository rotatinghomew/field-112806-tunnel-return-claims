import { cidrContains, isPort, isTime, parseEndpoint, parseIpv4 } from './model.mjs';

// 判定原因码：查询接口与测试据此定位规则。
export const REASON = {
  UNKNOWN_SITE: 'unknown-site',
  FOREIGN_TUNNEL: 'foreign-tunnel',
  HOST_OUTSIDE_NET: 'host-outside-net',
  INVALID_FIELD: 'invalid-field',
  DUPLICATE_REQUEST: 'duplicate-request',
  UNKNOWN_REQUEST: 'unknown-request',
  REQUEST_NOT_ASSIGNED: 'request-not-assigned',
  IDENTITY_MISMATCH: 'identity-mismatch',
  SLOT_MISMATCH: 'slot-mismatch',
  ILLEGAL_TRANSITION: 'illegal-transition',
  NO_AUTHORIZATION: 'no-authorization',
  AUTHORIZATION_NOT_YET: 'authorization-not-yet',
  AUTHORIZATION_EXPIRED: 'authorization-expired',
  EGRESS_NOT_INSTALLED: 'egress-not-installed',
  UNKNOWN_SLOT: 'unknown-slot',
  SOURCE_SLOT_MISMATCH: 'source-slot-mismatch',
  DUPLICATE_BEGIN: 'duplicate-begin',
  FLOW_CONFLICT: 'flow-conflict',
  UNKNOWN_FLOW: 'unknown-flow',
  ENDPOINT_MISMATCH: 'endpoint-mismatch',
  UNKNOWN_TUNNEL: 'unknown-tunnel',
  CROSS_SITE: 'cross-site',
  NO_MAPPING: 'no-mapping',
  INGRESS_NOT_INSTALLED: 'ingress-not-installed',
  MAPPING_RELEASED: 'mapping-released',
  MAPPING_INCOMPLETE: 'mapping-incomplete',
  TAKEOVER_TOO_LATE: 'takeover-too-late',
  INVALID_ENDPOINT: 'invalid-endpoint',
};

function emptySide() {
  return { appliedAt: null, drainingAt: null, releasedAt: null };
}

export function sideStateAt(side, at) {
  if (side.releasedAt != null && side.releasedAt <= at) return 'released';
  if (side.drainingAt != null && side.drainingAt <= at) return 'draining';
  if (side.appliedAt != null && side.appliedAt <= at) return 'applied';
  return 'none';
}

const RECEIPT_TRANSITIONS = {
  none: ['applied'],
  applied: ['draining', 'released'],
  draining: ['released'],
  released: [],
};

// 规则引擎：按时间顺序折叠申请、回执、流量事件，
// 维护映射生命周期、诊断流与槽位持有关系，并对每个事件给出带原因的判定。
export class Engine {
  constructor(model) {
    this.model = model;
    this.clock = null;
    this.seq = 0;
    this.requests = new Map(); // id -> 运行态申请
    this.mappings = new Map(); // 申请 id -> 映射
    this.flows = new Map(); // flow -> 已建立诊断流
    this.waiting = []; // 等待槽位的申请 id（按到达顺序）
    this.journal = [];
    this.verdicts = new Map(); // 流量 id -> 判定
    this.records = []; // 全部流量记录（含被拒）
  }

  log(at, type, details = {}) {
    const entry = { seq: ++this.seq, at, type, ...details };
    this.journal.push(entry);
    return entry;
  }

  advance(at) {
    if (!isTime(at)) {
      const error = new Error(`事件时间无效: ${at}`);
      error.code = 'invalid-at';
      throw error;
    }
    if (this.clock != null && at < this.clock) {
      const error = new Error(`事件时间 ${at} 早于当前时钟 ${this.clock}`);
      error.code = 'stale-at';
      throw error;
    }
    this.clock = at;
  }

  // ---- 映射派生状态 ----

  mappingStateAt(mapping, at) {
    if (mapping.createdAt > at) return 'pending';
    const egress = sideStateAt(mapping.egress, at);
    const ingress = sideStateAt(mapping.ingress, at);
    if (ingress === 'released') return 'released';
    if (egress === 'released' && ingress === 'none') return 'released';
    if (egress === 'none' && ingress === 'none') return 'installing';
    if (egress === 'draining' || ingress === 'draining') return 'draining';
    if (egress === 'applied' && ingress === 'applied') return 'installed';
    return 'partial';
  }

  // 槽位持有：自分配起持有，直到入站方向确认 released。
  // 仅凭 until 届满（超时）不释放——旧隧道返回仍可能到达。
  holdsAt(mapping, at) {
    if (mapping.createdAt > at) return false;
    const ingressTouched = mapping.ingress.appliedAt != null || mapping.ingress.releasedAt != null;
    if (ingressTouched) {
      return mapping.ingress.releasedAt == null || mapping.ingress.releasedAt > at;
    }
    return mapping.egress.releasedAt == null || mapping.egress.releasedAt > at;
  }

  holdings(slotId, at) {
    const out = [];
    for (const mapping of this.mappings.values()) {
      if (mapping.slot !== slotId || !this.holdsAt(mapping, at)) continue;
      const request = this.requests.get(mapping.request);
      out.push({
        request: mapping.request,
        site: mapping.site,
        tunnel: mapping.tunnel,
        state: this.mappingStateAt(mapping, at),
        until: request ? request.until : null,
      });
    }
    return out;
  }

  heldAt(slotId, at) {
    return this.holdings(slotId, at).length > 0;
  }

  // ---- 网络申请与槽位分配 ----

  applyRequest(raw = {}) {
    const at = raw.at ?? this.clock ?? 0;
    this.advance(at);
    const id = raw.id ?? `live-r${this.seq}`;
    const fail = (reason, summary) => this.log(at, 'request-rejected', { request: id, reason, summary });
    if (this.requests.has(id)) return fail(REASON.DUPLICATE_REQUEST, `申请 ${id} 已存在`);
    const site = this.model.siteById.get(raw.site);
    if (!site) return fail(REASON.UNKNOWN_SITE, `站点 ${raw.site} 不存在`);
    if (!site.tunnels.includes(raw.tunnel)) {
      return fail(REASON.FOREIGN_TUNNEL, `隧道身份 ${raw.tunnel} 无权代表站点 ${site.id}`);
    }
    if (parseIpv4(raw.host) == null || !cidrContains(site.cidr, raw.host)) {
      return fail(REASON.HOST_OUTSIDE_NET, `主机 ${raw.host} 不在站点 ${site.id} 的网段 ${site.net} 内`);
    }
    if (!isPort(raw.port)) return fail(REASON.INVALID_FIELD, `端口非法: ${raw.port}`);
    if (!isTime(raw.until) || raw.until < at) {
      return fail(REASON.INVALID_FIELD, `授权期限非法: until=${raw.until}`);
    }
    const request = {
      id, at, site: site.id, tunnel: raw.tunnel, host: raw.host, port: raw.port,
      until: raw.until, target: `${raw.host}:${raw.port}`,
      status: 'waiting', slot: null, kind: null, wait: null,
    };
    this.requests.set(id, request);
    const placed = this.place(request, at);
    if (placed.placed) {
      const summary = request.kind === 'switch'
        ? `申请 ${id} 复用 ${request.slot}（同站同目标切换，旧映射进入承接流程）`
        : `申请 ${id} 分配中转槽位 ${request.slot}`;
      return this.log(at, 'request-assigned', { request: id, site: site.id, slot: request.slot, kind: request.kind, via: 'initial', summary });
    }
    request.wait = { since: at, mustWaitFor: placed.mustWaitFor };
    this.waiting.push(id);
    return this.log(at, 'request-waiting', {
      request: id, site: site.id, mustWaitFor: placed.mustWaitFor,
      summary: `容量不足：申请 ${id} 的安装须等待任一槽位的全部持有映射确认 released`,
    });
  }

  // 分配：同站同目标的在持映射 -> 切换复用同一槽位；否则找空位；都没有则报告须等待的变更。
  place(request, at) {
    const prior = [...this.mappings.values()].find(
      m => m.site === request.site && m.target === request.target && this.holdsAt(m, at)
    );
    if (prior) {
      request.kind = 'switch';
      request.slot = prior.slot;
      request.status = 'assigned';
      request.wait = null;
      this.createMapping(request, at);
      return { placed: true };
    }
    const free = this.model.slots.filter(slot => !this.heldAt(slot.id, at));
    if (free.length > 0) {
      request.kind = 'new';
      request.slot = free[0].id;
      request.status = 'assigned';
      request.wait = null;
      this.createMapping(request, at);
      return { placed: true };
    }
    const mustWaitFor = this.model.slots.map(slot => {
      const holdings = this.holdings(slot.id, at);
      return {
        slot: slot.id,
        address: slot.address,
        holdings,
        needReleaseOf: holdings.map(h => h.request),
      };
    });
    return { placed: false, mustWaitFor };
  }

  createMapping(request, at) {
    this.mappings.set(request.id, {
      request: request.id,
      site: request.site,
      tunnel: request.tunnel,
      slot: request.slot,
      target: request.target,
      createdAt: at,
      egress: emptySide(),
      ingress: emptySide(),
    });
  }

  // ---- 隧道回执：安装 / draining / 释放 ----

  applyReceipt(raw = {}) {
    const at = raw.at ?? this.clock ?? 0;
    this.advance(at);
    const id = raw.id ?? `live-e${this.seq}`;
    const fail = (reason, summary) => this.log(at, 'receipt-rejected', { receipt: id, reason, summary });
    const request = this.requests.get(raw.request);
    if (!request) return fail(REASON.UNKNOWN_REQUEST, `回执 ${id} 引用未知申请 ${raw.request}`);
    if (request.status !== 'assigned') {
      return fail(REASON.REQUEST_NOT_ASSIGNED, `申请 ${request.id} 尚未分配槽位（${request.status}），回执 ${id} 无效`);
    }
    if (raw.tunnel !== request.tunnel) {
      return fail(REASON.IDENTITY_MISMATCH, `回执隧道 ${raw.tunnel} 与申请 ${request.id} 登记的隧道 ${request.tunnel} 不一致`);
    }
    if (raw.slot !== request.slot) {
      return fail(REASON.SLOT_MISMATCH, `回执槽位 ${raw.slot} 与申请 ${request.id} 分配的 ${request.slot} 不一致`);
    }
    if (!['ingress', 'egress'].includes(raw.side)) return fail(REASON.INVALID_FIELD, `回执 side 非法: ${raw.side}`);
    if (!['applied', 'draining', 'released'].includes(raw.state)) return fail(REASON.INVALID_FIELD, `回执 state 非法: ${raw.state}`);
    const mapping = this.mappings.get(request.id);
    const side = mapping[raw.side];
    const current = side.releasedAt != null ? 'released'
      : side.drainingAt != null ? 'draining'
        : side.appliedAt != null ? 'applied' : 'none';
    if (!RECEIPT_TRANSITIONS[current].includes(raw.state)) {
      return fail(REASON.ILLEGAL_TRANSITION, `映射 ${request.id} 的 ${raw.side} 方向不允许 ${current} → ${raw.state}`);
    }
    side[`${raw.state}At`] = at;
    const entry = this.log(at, 'mapping-transition', {
      receipt: id, request: request.id, slot: mapping.slot, tunnel: mapping.tunnel,
      side: raw.side, state: raw.state, mappingState: this.mappingStateAt(mapping, at),
      summary: `映射 ${request.id}（${mapping.slot}/${mapping.tunnel}）${raw.side} → ${raw.state}`,
    });
    if (raw.state === 'released') this.retryWaiting(at);
    return entry;
  }

  // 释放确认后重试等待队列：只凭超时不回收，必须见到 released 回执。
  retryWaiting(at) {
    for (const id of [...this.waiting]) {
      const request = this.requests.get(id);
      if (!request || request.status !== 'waiting') {
        this.waiting = this.waiting.filter(w => w !== id);
        continue;
      }
      if (request.until < at) {
        request.status = 'expired';
        this.waiting = this.waiting.filter(w => w !== id);
        this.log(at, 'waiter-retried', { request: id, outcome: 'expired', summary: `申请 ${id} 超过授权期限 ${request.until} 仍未排期，标记 expired` });
        continue;
      }
      const placed = this.place(request, at);
      if (placed.placed) {
        this.waiting = this.waiting.filter(w => w !== id);
        this.log(at, 'waiter-retried', { request: id, outcome: 'assigned', slot: request.slot, kind: request.kind, summary: `槽位释放后重试：申请 ${id} 分配 ${request.slot}` });
      } else {
        request.wait = { since: request.wait?.since ?? at, mustWaitFor: placed.mustWaitFor };
        this.log(at, 'waiter-retried', { request: id, outcome: 'still-waiting', mustWaitFor: placed.mustWaitFor, summary: `申请 ${id} 继续等待：槽位仍被持有` });
      }
    }
  }

  // ---- 合成双向数据 ----

  applyTraffic(raw = {}) {
    const at = raw.at ?? this.clock ?? 0;
    this.advance(at);
    const id = raw.id ?? `live-f${this.seq}`;
    const record = {
      id, at, flow: raw.flow, tunnel: raw.tunnel, slot: raw.slot,
      source: raw.source, destination: raw.destination, kind: raw.kind,
    };
    this.records.push(record);
    const sourceEp = parseEndpoint(record.source);
    const destEp = parseEndpoint(record.destination);
    let verdict;
    if (!sourceEp || !destEp || !['begin', 'return'].includes(record.kind) || typeof record.flow !== 'string' || !record.flow) {
      verdict = { id, at, flow: record.flow ?? null, kind: record.kind ?? null, verdict: 'rejected', reason: REASON.INVALID_ENDPOINT, detail: '记录字段或端点格式非法', summary: `流量 ${id} 格式非法` };
    } else if (record.kind === 'begin') {
      verdict = this.beginVerdict(record, at, sourceEp, destEp);
    } else {
      verdict = this.returnVerdict(record, at, sourceEp, destEp);
    }
    this.verdicts.set(id, verdict);
    const type = record.kind === 'begin'
      ? (verdict.verdict === 'accepted' ? 'begin-accepted' : 'begin-rejected')
      : (verdict.verdict === 'delivered' ? 'return-delivered' : 'return-rejected');
    this.log(at, type, { traffic: id, flow: verdict.flow, reason: verdict.reason ?? null, via: verdict.via ?? null, summary: verdict.summary });
    return verdict;
  }

  // 出站（诊断请求）：必须命中在效授权、槽位与映射出站方向就绪，源地址须为槽位中转地址。
  beginVerdict(record, at, sourceEp, destEp) {
    const target = `${destEp.ip}:${destEp.port}`;
    const base = { id: record.id, at, flow: record.flow, kind: 'begin', tunnel: record.tunnel, slot: record.slot };
    const reject = (reason, detail) => ({ ...base, verdict: 'rejected', reason, detail, summary: `begin ${record.flow} 被拒：${detail}` });
    const candidates = [...this.requests.values()].filter(
      r => r.status === 'assigned' && r.tunnel === record.tunnel && r.target === target
    );
    if (candidates.length === 0) {
      return reject(REASON.NO_AUTHORIZATION, `隧道 ${record.tunnel} 到 ${target} 无匹配的维护授权`);
    }
    const eligible = candidates.filter(r => r.at <= at).sort((a, b) => b.at - a.at);
    if (eligible.length === 0) return reject(REASON.AUTHORIZATION_NOT_YET, '维护授权尚未生效');
    const request = eligible[0];
    if (at > request.until) {
      return reject(REASON.AUTHORIZATION_EXPIRED, `授权 ${request.id} 已于 ${request.until} 届满，不得发起新的维护流`);
    }
    const slot = this.model.slotById.get(record.slot);
    if (!slot) return reject(REASON.UNKNOWN_SLOT, `槽位 ${record.slot} 不存在`);
    if (record.slot !== request.slot) {
      return reject(REASON.SLOT_MISMATCH, `记录槽位 ${record.slot} 与授权 ${request.id} 分配的 ${request.slot} 不符`);
    }
    const mapping = this.mappings.get(request.id);
    const egress = sideStateAt(mapping.egress, at);
    if (egress !== 'applied') {
      return reject(REASON.EGRESS_NOT_INSTALLED, `映射 ${request.id} 出站方向未就绪（当前 ${egress}）`);
    }
    if (sourceEp.ip !== slot.address) {
      return reject(REASON.SOURCE_SLOT_MISMATCH, `源 ${sourceEp.ip} 不是槽位 ${slot.id} 的中转地址 ${slot.address}`);
    }
    const existing = this.flows.get(record.flow);
    if (existing) {
      return existing.request === request.id
        ? reject(REASON.DUPLICATE_BEGIN, `诊断流 ${record.flow} 已在授权 ${request.id} 下建立`)
        : reject(REASON.FLOW_CONFLICT, `诊断流 ${record.flow} 已在授权 ${existing.request} 下建立`);
    }
    this.flows.set(record.flow, {
      id: record.flow, request: request.id, site: request.site, slot: request.slot,
      tunnel: request.tunnel, target, transit: sourceEp.text, beganAt: at,
    });
    const path = `${record.source} → ${record.destination} 经由 ${record.tunnel}/${record.slot}`;
    return { ...base, verdict: 'accepted', request: request.id, site: request.site, path, summary: `诊断流 ${record.flow} 建立：${path}` };
  }

  // 入站（诊断回复）：地址端口相同还不够，隧道身份必须属于该诊断所在站点；
  // 备用隧道仅在入站确认后才可承接，且承接须不晚于旧映射释放。
  returnVerdict(record, at, sourceEp, destEp) {
    const base = { id: record.id, at, flow: record.flow, kind: 'return', tunnel: record.tunnel, slot: record.slot };
    const reject = (reason, detail) => ({ ...base, verdict: 'rejected', reason, detail, summary: `return ${record.flow} 被拒：${detail}` });
    const flow = this.flows.get(record.flow);
    if (!flow) return reject(REASON.UNKNOWN_FLOW, `诊断流 ${record.flow} 尚未建立，返回无处投递`);
    if (record.slot !== flow.slot) {
      return reject(REASON.SLOT_MISMATCH, `记录槽位 ${record.slot} 与诊断流槽位 ${flow.slot} 不符`);
    }
    if (sourceEp.text !== flow.target || destEp.text !== flow.transit) {
      return reject(REASON.ENDPOINT_MISMATCH, `源/目的 ${record.source}→${record.destination} 与已建立流 ${flow.target}→${flow.transit} 不符`);
    }
    const owner = this.model.tunnelSite.get(record.tunnel);
    if (!owner) return reject(REASON.UNKNOWN_TUNNEL, `隧道身份 ${record.tunnel} 未登记`);
    if (owner !== flow.site) {
      return reject(REASON.CROSS_SITE, `隧道 ${record.tunnel} 属于站点 ${owner}，而诊断流 ${record.flow} 属于站点 ${flow.site}；即使目标地址端口相同也不送达`);
    }
    const candidates = [...this.mappings.values()]
      .filter(m => m.slot === flow.slot && m.tunnel === record.tunnel && m.site === flow.site && m.target === flow.target)
      .sort((a, b) => (b.ingress.appliedAt ?? -1) - (a.ingress.appliedAt ?? -1) || (b.egress.appliedAt ?? -1) - (a.egress.appliedAt ?? -1));
    if (candidates.length === 0) {
      return reject(REASON.NO_MAPPING, `站点 ${flow.site} 在 ${record.slot}/${record.tunnel} 上没有可用映射`);
    }
    let failure = null;
    for (const mapping of candidates) {
      const ingress = sideStateAt(mapping.ingress, at);
      if (ingress === 'none') {
        failure ??= [REASON.INGRESS_NOT_INSTALLED, `隧道 ${record.tunnel} 的映射入站方向尚未确认：备用只收到出站确认时不能提前承接返回`];
        continue;
      }
      if (ingress === 'released') {
        failure ??= [REASON.MAPPING_RELEASED, '映射已确认释放，超过回收期限的返回不再交付'];
        continue;
      }
      let via = 'original';
      if (mapping.request !== flow.request) {
        if (mapping.egress.appliedAt == null) {
          failure ??= [REASON.MAPPING_INCOMPLETE, '承接映射尚未完整安装'];
          continue;
        }
        const installedAt = Math.max(mapping.ingress.appliedAt, mapping.egress.appliedAt);
        const old = this.mappings.get(flow.request);
        if (old && old.ingress.releasedAt != null && installedAt > old.ingress.releasedAt) {
          failure ??= [REASON.TAKEOVER_TOO_LATE, `承接完成于 ${installedAt}，晚于旧映射释放时刻 ${old.ingress.releasedAt}，超出安全承接时限`];
          continue;
        }
        via = 'takeover';
      }
      const request = this.requests.get(flow.request);
      const postAuthorization = at > request.until;
      const path = `${record.source} → ${record.destination} 经由 ${record.tunnel}/${record.slot}`;
      return {
        ...base,
        verdict: 'delivered',
        via,
        mappingState: ingress,
        postAuthorization,
        request: mapping.request,
        path,
        detail: postAuthorization
          ? `授权 ${request.id} 已于 ${request.until} 届满；回复在回收期限内（映射未释放）继续交付`
          : null,
        summary: `返回 ${record.flow} 交付（${via}${postAuthorization ? '，授权届满后' : ''}）：${path}`,
      };
    }
    const [reason, detail] = failure ?? [REASON.NO_MAPPING, '无可用映射'];
    return reject(reason, detail);
  }

  // ---- 撤下：为映射所有已应用方向补 released 回执 ----

  teardown(requestId, at) {
    const when = at ?? this.clock ?? 0;
    this.advance(when);
    const request = this.requests.get(requestId);
    if (!request) return [{ type: 'teardown-rejected', reason: REASON.UNKNOWN_REQUEST, summary: `申请 ${requestId} 不存在` }];
    const mapping = this.mappings.get(requestId);
    if (!mapping) return [{ type: 'teardown-rejected', reason: REASON.REQUEST_NOT_ASSIGNED, summary: `申请 ${requestId} 未分配槽位，无需撤下` }];
    const out = [];
    const anyApplied = ['egress', 'ingress'].some(side => mapping[side].appliedAt != null);
    if (!anyApplied) {
      mapping.egress.releasedAt = when;
      mapping.ingress.releasedAt = when;
      out.push(this.log(when, 'mapping-transition', {
        request: requestId, slot: mapping.slot, tunnel: mapping.tunnel, side: 'both', state: 'released',
        mappingState: 'released', summary: `映射 ${requestId} 尚未安装完成，直接释放`,
      }));
      this.retryWaiting(when);
      return out;
    }
    for (const side of ['egress', 'ingress']) {
      const state = mapping[side];
      if (state.appliedAt != null && state.releasedAt == null) {
        out.push(this.applyReceipt({
          id: `teardown-${requestId}-${side}`, at: when,
          tunnel: mapping.tunnel, request: requestId, slot: mapping.slot, side, state: 'released',
        }));
      }
    }
    if (out.length === 0) out.push({ type: 'teardown-noop', summary: `映射 ${requestId} 已完全释放` });
    return out;
  }
}
