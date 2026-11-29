const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const CIDR_RE = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\/(\d{1,2})$/;
const ENDPOINT_RE = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}):(\d{1,5})$/;

export class ModelError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ModelError';
  }
}

export function parseIpv4(text) {
  const match = IPV4_RE.exec(String(text));
  if (!match) return null;
  let value = 0;
  for (let i = 1; i <= 4; i += 1) {
    const octet = Number(match[i]);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

export function parseCidr(text) {
  const match = CIDR_RE.exec(String(text));
  if (!match) return null;
  const base = parseIpv4(match[1]);
  const bits = Number(match[2]);
  if (base == null || bits > 32) return null;
  return { base, bits, text: String(text) };
}

export function cidrContains(cidr, ip) {
  const parsed = typeof cidr === 'string' ? parseCidr(cidr) : cidr;
  const value = typeof ip === 'string' ? parseIpv4(ip) : ip;
  if (!parsed || value == null) return false;
  if (parsed.bits === 0) return true;
  const shift = 32 - parsed.bits;
  return (parsed.base >>> shift) === (value >>> shift);
}

export function isPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

export function isTime(value) {
  return Number.isInteger(value) && value >= 0;
}

export function parseEndpoint(text) {
  const match = ENDPOINT_RE.exec(String(text));
  if (!match) return null;
  const port = Number(match[2]);
  if (parseIpv4(match[1]) == null || !isPort(port)) return null;
  return { ip: match[1], port, text: `${match[1]}:${port}` };
}

function requireId(row, feed, seen) {
  if (!row || typeof row.id !== 'string' || row.id.length === 0) {
    throw new ModelError(`${feed} 存在无 id 记录`);
  }
  if (seen.has(row.id)) throw new ModelError(`${feed} 的 id 重复: ${row.id}`);
  seen.add(row.id);
}

// 把五组演练资料校验并整理成引擎可用的模型。
// 资料本身损坏（引用悬空、身份冲突、格式非法）属于硬错误，直接抛出。
export function validateFeeds(feeds) {
  const { sites = [], pool = [], requests = [], receipts = [], traffic = [] } = feeds;

  const siteById = new Map();
  const tunnelSite = new Map();
  for (const row of sites) {
    if (!row || typeof row.id !== 'string' || !row.id) throw new ModelError('sites 存在无 id 记录');
    if (siteById.has(row.id)) throw new ModelError(`sites 的 id 重复: ${row.id}`);
    if (typeof row.tenant !== 'string' || !row.tenant) {
      throw new ModelError(`站点 ${row.id} 缺少 tenant`);
    }
    const cidr = parseCidr(row.net);
    if (!cidr) throw new ModelError(`站点 ${row.id} 的网段无法解析: ${row.net}`);
    if (!Array.isArray(row.tunnels) || row.tunnels.length === 0) {
      throw new ModelError(`站点 ${row.id} 缺少隧道身份列表`);
    }
    const tunnels = new Set();
    for (const tunnel of row.tunnels) {
      if (typeof tunnel !== 'string' || !tunnel) {
        throw new ModelError(`站点 ${row.id} 含无效隧道身份`);
      }
      if (tunnels.has(tunnel)) throw new ModelError(`站点 ${row.id} 的隧道身份重复: ${tunnel}`);
      if (tunnelSite.has(tunnel)) {
        throw new ModelError(`隧道身份 ${tunnel} 同时登记在站点 ${tunnelSite.get(tunnel)} 与 ${row.id}`);
      }
      tunnels.add(tunnel);
      tunnelSite.set(tunnel, row.id);
    }
    siteById.set(row.id, { id: row.id, tenant: row.tenant, net: row.net, cidr, tunnels: [...tunnels] });
  }

  const slotById = new Map();
  const addresses = new Set();
  for (const row of pool) {
    if (!row || typeof row.id !== 'string' || !row.id) throw new ModelError('pool 存在无 id 记录');
    if (slotById.has(row.id)) throw new ModelError(`pool 的 id 重复: ${row.id}`);
    if (parseIpv4(row.address) == null) throw new ModelError(`槽位 ${row.id} 的中转地址非法: ${row.address}`);
    if (addresses.has(row.address)) throw new ModelError(`中转地址重复分配: ${row.address}`);
    addresses.add(row.address);
    slotById.set(row.id, { id: row.id, address: row.address });
  }

  const requestById = new Map();
  for (const row of requests) {
    if (!row || typeof row.id !== 'string' || !row.id) throw new ModelError('requests 存在无 id 记录');
    if (requestById.has(row.id)) throw new ModelError(`requests 的 id 重复: ${row.id}`);
    if (!isTime(row.at) || !isTime(row.until) || row.until < row.at) {
      throw new ModelError(`申请 ${row.id} 的时间字段非法: at=${row.at} until=${row.until}`);
    }
    const site = siteById.get(row.site);
    if (!site) throw new ModelError(`申请 ${row.id} 引用未知站点 ${row.site}`);
    if (!site.tunnels.includes(row.tunnel)) {
      throw new ModelError(`申请 ${row.id} 的隧道身份 ${row.tunnel} 无权代表站点 ${row.site}`);
    }
    if (parseIpv4(row.host) == null) throw new ModelError(`申请 ${row.id} 的主机地址非法: ${row.host}`);
    if (!cidrContains(site.cidr, row.host)) {
      throw new ModelError(`申请 ${row.id} 的主机 ${row.host} 不在站点网段 ${site.net} 内`);
    }
    if (!isPort(row.port)) throw new ModelError(`申请 ${row.id} 的端口非法: ${row.port}`);
    requestById.set(row.id, {
      id: row.id, at: row.at, site: row.site, tunnel: row.tunnel,
      host: row.host, port: row.port, until: row.until,
      target: `${row.host}:${row.port}`,
    });
  }

  const receiptList = [];
  const receiptIds = new Set();
  for (const row of receipts) {
    requireId(row, 'receipts', receiptIds);
    if (!isTime(row.at)) throw new ModelError(`回执 ${row.id} 的时间非法: ${row.at}`);
    const request = requestById.get(row.request);
    if (!request) throw new ModelError(`回执 ${row.id} 引用未知申请 ${row.request}`);
    if (request.tunnel !== row.tunnel) {
      throw new ModelError(`回执 ${row.id} 的隧道 ${row.tunnel} 与申请 ${row.request} 登记的 ${request.tunnel} 不一致`);
    }
    if (!slotById.has(row.slot)) throw new ModelError(`回执 ${row.id} 引用未知槽位 ${row.slot}`);
    if (!['ingress', 'egress'].includes(row.side)) throw new ModelError(`回执 ${row.id} 的 side 非法: ${row.side}`);
    if (!['applied', 'draining', 'released'].includes(row.state)) {
      throw new ModelError(`回执 ${row.id} 的 state 非法: ${row.state}`);
    }
    receiptList.push({ id: row.id, at: row.at, tunnel: row.tunnel, request: row.request, slot: row.slot, side: row.side, state: row.state });
  }

  const trafficList = [];
  const trafficIds = new Set();
  for (const row of traffic) {
    requireId(row, 'traffic', trafficIds);
    if (!isTime(row.at)) throw new ModelError(`流量 ${row.id} 的时间非法: ${row.at}`);
    if (typeof row.flow !== 'string' || !row.flow) throw new ModelError(`流量 ${row.id} 缺少 flow`);
    if (typeof row.tunnel !== 'string' || !row.tunnel) throw new ModelError(`流量 ${row.id} 缺少 tunnel`);
    if (!slotById.has(row.slot)) throw new ModelError(`流量 ${row.id} 引用未知槽位 ${row.slot}`);
    if (!['begin', 'return'].includes(row.kind)) throw new ModelError(`流量 ${row.id} 的 kind 非法: ${row.kind}`);
    if (!parseEndpoint(row.source) || !parseEndpoint(row.destination)) {
      throw new ModelError(`流量 ${row.id} 的端点格式非法: ${row.source} -> ${row.destination}`);
    }
    trafficList.push({
      id: row.id, at: row.at, flow: row.flow, tunnel: row.tunnel, slot: row.slot,
      source: row.source, destination: row.destination, kind: row.kind,
    });
  }

  return {
    sites: [...siteById.values()],
    slots: [...slotById.values()],
    requests: [...requestById.values()],
    receipts: receiptList,
    traffic: trafficList,
    siteById,
    slotById,
    tunnelSite,
    requestById,
  };
}
