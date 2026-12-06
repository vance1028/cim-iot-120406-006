#!/usr/bin/env node
// 常驻 HTTP 受理服务：
//   node bin/server.mjs --http-port 7330 \
//     --north 7320 --south 7321 --phase 7322 --ear 7323
// 不传设备端口时为证据模式（仍可调用 POST /api/scenario/run 自包含演练）。
import { startHttpServer } from '../src/http.mjs'

function parseArgs(argv) {
  const opts = { httpPort: 7330, ports: {} }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--http-port') opts.httpPort = Number(argv[++i])
    else if (['--north', '--south', '--phase', '--ear'].includes(arg)) {
      opts.ports[arg.slice(2)] = Number(argv[++i])
    } else if (arg.startsWith('--')) {
      const [key, value] = arg.split('=')
      opts[key.slice(2)] = value
    }
  }
  return opts
}

const opts = parseArgs(process.argv.slice(2))
const { server, port, service } = await startHttpServer(opts)
console.log(JSON.stringify({
  service: 'crosswalk-voice-config',
  httpPort: port,
  endpoints: ['/api/health', '/api/report', '/api/routes', '/api/scenario/run', '/api/text-report'],
  connectedDevices: [...service.links.clients.keys()],
}, null, 2))

const shutdown = async () => {
  server.close()
  await service.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
