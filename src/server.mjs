import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadModel, replay } from './scenario.mjs';
import * as views from './views.mjs';

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function send(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body, null, 2));
}

// 本地互联演练服务：启动时回放资料目录，之后接受现场操作（申请/回执/流量/撤下）。
export async function createApp({ dataDir } = {}) {
  const model = await loadModel(dataDir);
  const engine = replay(model);
  const atOf = url => {
    if (!url.searchParams.has('at')) return engine.clock ?? 0;
    const value = Number(url.searchParams.get('at'));
    return Number.isInteger(value) && value >= 0 ? value : (engine.clock ?? 0);
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;
      if (req.method === 'GET') {
        if (path === '/api/overview') return send(res, 200, views.overview(engine));
        if (path === '/api/journal') return send(res, 200, engine.journal);
        if (path === '/api/pool') return send(res, 200, views.poolView(engine, atOf(url)));
        if (path === '/api/sites') {
          return send(res, 200, model.sites.map(s => ({ id: s.id, tenant: s.tenant, net: s.net, tunnels: s.tunnels })));
        }
        let match = /^\/api\/sites\/([^/]+)$/.exec(path);
        if (match) {
          const view = views.siteView(engine, match[1], atOf(url));
          return view ? send(res, 200, view) : send(res, 404, { error: `未知站点 ${match[1]}` });
        }
        match = /^\/api\/flows\/([^/]+)$/.exec(path);
        if (match) {
          const view = views.flowView(engine, match[1]);
          return view ? send(res, 200, view) : send(res, 404, { error: `未知诊断流 ${match[1]}` });
        }
        match = /^\/api\/requests\/([^/]+)$/.exec(path);
        if (match) {
          const view = views.requestView(engine, match[1]);
          return view ? send(res, 200, view) : send(res, 404, { error: `未知申请 ${match[1]}` });
        }
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        if (path === '/api/requests' || path === '/api/switch') return send(res, 200, engine.applyRequest(body));
        if (path === '/api/receipts') return send(res, 200, engine.applyReceipt(body));
        if (path === '/api/traffic') return send(res, 200, engine.applyTraffic(body));
        if (path === '/api/teardown') return send(res, 200, engine.teardown(body.request, body.at));
      }
      return send(res, 404, { error: '未知路由' });
    } catch (error) {
      return send(res, 400, { error: String(error?.message ?? error), code: error?.code ?? null });
    }
  });
  return { server, engine, model };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const flag = (name, fallback) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? args[index + 1] : fallback;
  };
  const port = Number(flag('port', process.env.PORT ?? 8080));
  const dataDir = flag('data-dir', undefined);
  const { server } = await createApp({ dataDir });
  server.listen(port, () => {
    console.log(`演练服务已启动: http://127.0.0.1:${port}/api/overview`);
  });
}
