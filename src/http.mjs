// 受理与验证服务的 HTTP 接口（仅 Node 内置 http）。
// 既可作为常驻服务连接单独启动的台架进程（--north/--south/--phase/--ear 端口），
// 也可在无设备端口时以证据模式运行；POST /api/scenario/run 会自包含启动临时台架跑完整剧本。
import { createServer } from 'node:http'
import { loadMaterials } from './materials.mjs'
import { createModel } from './model.mjs'
import { CrosswalkService, LinkSet } from './service.mjs'
import { BenchClient } from '../bench/protocol.mjs'
import { runAcceptanceScenario } from './acceptance.mjs'
import { formatAcceptanceReport } from './report.mjs'

const MAX_BODY = 2 * 1024 * 1024

export function createHttpApp(service, { scenarioRunner = runAcceptanceScenario } = {}) {
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const pathname = url.pathname.replace(/\/+$/, '') || '/'
    const json = (status, payload) => {
      const body = JSON.stringify(payload, null, 2)
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
      res.end(body)
    }
    const text = (status, body, type = 'text/plain; charset=utf-8') => {
      res.writeHead(status, { 'content-type': type })
      res.end(body)
    }
    const readBody = () => new Promise((resolve, reject) => {
      let data = ''
      req.on('data', chunk => {
        data += chunk
        if (data.length > MAX_BODY) { reject(new Error('请求体过大')); req.destroy() }
      })
      req.on('end', () => {
        if (!data) return resolve({})
        try { resolve(JSON.parse(data)) } catch (error) { reject(error) }
      })
      req.on('error', reject)
    })

    try {
      if (req.method === 'GET' && (pathname === '/' || pathname === '/help')) {
        return text(200, [
          '交叉路口过街语音配置受理与验证服务（Node.js 内置库）',
          '接口：',
          '  GET  /api/health                 健康与台架连接',
          '  GET  /api/materials               场地/设备/时刻表',
          '  GET  /api/report                  当前服务全量验收报告',
          '  POST /api/scenario/run            自包含端到端验收剧本（启动临时台架）',
          '  POST /api/ingest                  接入原始记录 {record:{device,channel,...}}',
          '  POST /api/routes                  受理路线来件',
          '  GET  /api/routes                  路线台账视图列表',
          '  GET  /api/routes/:id              单路线查询（可用时间/终端/核对原因/证明范围）',
          '  POST /api/plan                    并发计划 {ids:[...], at}',
          '  POST /api/routes/:id/plan         单路线计划 {at}',
          '  POST /api/routes/:id/verify       复核 {at, evidenceAfter}',
          '  GET  /api/devices/:id/read        读台架当前寄存器',
          '  POST /api/deploy                  写配置/静音/切换 {device,values,at,kind,routeIds}',
          '  GET  /api/text-report             中文文本报告（最近一次 scenario 缓存）',
        ].join('\n'))
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        return json(200, { ok: true, service: true, links: [...service.links.clients.keys()], now: service.now })
      }

      if (req.method === 'GET' && pathname === '/api/materials') {
        return json(200, {
          devices: service.model.site.devices,
          phases: service.model.site.phases,
          phaseSchedule: service.model.phaseSchedule,
          segmentPlan: service.model.schedule.segmentPlan,
          links: service.model.walkEdges,
          listeningZones: service.model.listeningZones,
          messages: Object.fromEntries(service.model.messages),
          audibilityMinimum: service.model.audibilityMinimum,
          legacySwitchSilentGap: service.model.oldMuteSeconds,
        })
      }

      if (req.method === 'GET' && pathname === '/api/report') {
        return json(200, service.acceptanceReport())
      }

      if (req.method === 'GET' && pathname === '/api/text-report') {
        if (!lastScenarioReport) return text(404, '尚未运行 /api/scenario/run')
        return text(200, formatAcceptanceReport(lastScenarioReport))
      }

      if (req.method === 'POST' && pathname === '/api/scenario/run') {
        const report = await scenarioRunner()
        lastScenarioReport = report
        return json(200, report)
      }

      if (req.method === 'POST' && pathname === '/api/ingest') {
        const body = await readBody()
        const record = body.record ?? body
        const row = await service.ingest(record, { forward: Boolean(body.forward) })
        return json(200, { ok: true, row: { id: row.id, kind: row.kind, duplicateIdentity: row.duplicateIdentity } })
      }

      if (req.method === 'POST' && pathname === '/api/routes') {
        const body = await readBody()
        const entry = service.submitRoute(body, { origin: body.origin ?? 'api' })
        return json(201, service.routeReport(entry.id))
      }

      if (req.method === 'GET' && pathname === '/api/routes') {
        return json(200, [...service.routes.keys()].map(id => service.routeReport(id)))
      }

      let match = pathname.match(/^\/api\/routes\/([^/]+)$/)
      if (req.method === 'GET' && match) {
        return json(200, service.routeReport(decodeURIComponent(match[1])))
      }

      if (req.method === 'POST' && pathname === '/api/plan') {
        const body = await readBody()
        const ids = body.ids ?? [...service.routes.keys()]
        const plan = service.planRoutes(ids, { at: body.at ?? service.now })
        return json(200, plan)
      }

      match = pathname.match(/^\/api\/routes\/([^/]+)\/plan$/)
      if (req.method === 'POST' && match) {
        const body = await readBody()
        const plan = service.planRoutes([match[1]], { at: body.at ?? service.now })
        return json(200, plan)
      }

      match = pathname.match(/^\/api\/routes\/([^/]+)\/verify$/)
      if (req.method === 'POST' && match) {
        const body = await readBody()
        const result = service.verifyRoute(match[1], { at: body.at ?? service.now, evidenceAfter: body.evidenceAfter ?? null })
        return json(200, { routeId: result.routeId, state: result.state, chains: result.chains.map(c => ({ segmentId: c.segmentId, ok: c.ok, checks: c.checks })) })
      }

      match = pathname.match(/^\/api\/devices\/([^/]+)\/read$/)
      if (req.method === 'GET' && match) {
        return json(200, await service.readDevice(match[1]))
      }

      if (req.method === 'POST' && pathname === '/api/deploy') {
        const body = await readBody()
        const record = await service.deploy(body.device, body.values, {
          at: body.at ?? service.now, kind: body.kind ?? 'config', label: body.label ?? '',
          routeIds: body.routeIds ?? [],
        })
        return json(200, record)
      }

      return json(404, { ok: false, error: `未知路径 ${req.method} ${pathname}` })
    } catch (error) {
      return json(400, { ok: false, error: error.message, stack: process.env.NODE_ENV === 'test' ? error.stack : undefined })
    }
  })
}

let lastScenarioReport = null

export async function startHttpServer({ httpPort = 0, ports = {}, seedShift = true } = {}) {
  const materials = await loadMaterials()
  const model = createModel(materials)
  const links = new LinkSet()
  for (const device of model.site.devices) {
    const port = ports[device.id]
    if (!port) continue
    const client = await new BenchClient({ id: device.id, wire: device.wire, port: Number(port) }).connect()
    links.add(client)
  }
  const service = new CrosswalkService({ model, links })
  if (seedShift) {
    for (const row of model.shift.observations) service.store.ingest(row)
    for (const request of model.shift.requests) service.submitRoute(request, { origin: 'shift' })
    service.reconcileShift(model.shift.requests)
  }
  const server = createHttpApp(service)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(httpPort, '127.0.0.1', resolve)
  })
  return { server, service, links, port: server.address().port }
}
