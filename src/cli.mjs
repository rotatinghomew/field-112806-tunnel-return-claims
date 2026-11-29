import { loadModel, replay } from './scenario.mjs';
import * as views from './views.mjs';
import { createApp } from './server.mjs';

const USAGE = `本地互联演练服务 CLI

查询：
  replay                     回放资料并输出判定日志与概览
  overview                   输出概览
  journal                    输出全部判定日志
  pool [--at T]              槽位持有、待释放原因与等待者
  site <id> [--at T]         站点视图（授权、映射、诊断流、持有槽位）
  flow <id>                  某条诊断的正反路径与每条记录判定
  request <id>               申请状态与未分配原因

操作（先回放资料，再应用该操作）：
  apply   --site S --tunnel T --host H --port P --until U [--id I] [--at T]
  switch  （同 apply；同站同目标会自动识别为切换并复用槽位）
  receipt --request R --tunnel T --slot S --side ingress|egress --state applied|draining|released [--id I] [--at T]
  begin   --flow F --tunnel T --slot S --source IP:PORT --destination IP:PORT [--id I] [--at T]
  return  --flow F --tunnel T --slot S --source IP:PORT --destination IP:PORT [--id I] [--at T]
  teardown --request R [--at T]
  serve   [--port P] [--data-dir DIR]

通用：--data-dir DIR 指定资料目录（默认项目内 data/）。`;

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next != null && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function num(value) {
  return value == null || value === true ? undefined : Number(value);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { flags, positional } = parseFlags(rest);
  if (!command || command === 'help' || command === '--help') {
    console.log(USAGE);
    return;
  }
  const dataDir = flags['data-dir'] === true ? undefined : flags['data-dir'];

  if (command === 'serve') {
    const port = Number(flags.port ?? 8080);
    const { server } = await createApp({ dataDir });
    server.listen(port, () => {
      console.log(`演练服务已启动: http://127.0.0.1:${port}/api/overview`);
    });
    return;
  }

  const model = await loadModel(dataDir);
  const engine = replay(model);
  const at = num(flags.at);
  let out;
  switch (command) {
    case 'replay':
      out = { journal: engine.journal, overview: views.overview(engine) };
      break;
    case 'overview':
      out = views.overview(engine);
      break;
    case 'journal':
      out = engine.journal;
      break;
    case 'pool':
      out = views.poolView(engine, at ?? engine.clock ?? 0);
      break;
    case 'site':
      out = views.siteView(engine, positional[0], at ?? engine.clock ?? 0);
      if (!out) throw new Error(`未知站点 ${positional[0]}`);
      break;
    case 'flow':
      out = views.flowView(engine, positional[0]);
      if (!out) throw new Error(`未知诊断流 ${positional[0]}`);
      break;
    case 'request':
      out = views.requestView(engine, positional[0]);
      if (!out) throw new Error(`未知申请 ${positional[0]}`);
      break;
    case 'apply':
    case 'switch':
      out = engine.applyRequest({
        id: flags.id, at, site: flags.site, tunnel: flags.tunnel,
        host: flags.host, port: num(flags.port), until: num(flags.until),
      });
      break;
    case 'receipt':
      out = engine.applyReceipt({
        id: flags.id, at, tunnel: flags.tunnel, request: flags.request,
        slot: flags.slot, side: flags.side, state: flags.state,
      });
      break;
    case 'begin':
    case 'return':
      out = engine.applyTraffic({
        id: flags.id, at, flow: flags.flow, tunnel: flags.tunnel, slot: flags.slot,
        source: flags.source, destination: flags.destination, kind: command,
      });
      break;
    case 'teardown':
      out = engine.teardown(flags.request, at);
      break;
    default:
      throw new Error(`未知命令 ${command}\n\n${USAGE}`);
  }
  console.log(JSON.stringify(out, null, 2));
}

main().catch(error => {
  console.error(JSON.stringify({ error: String(error?.message ?? error) }, null, 2));
  process.exitCode = 1;
});
