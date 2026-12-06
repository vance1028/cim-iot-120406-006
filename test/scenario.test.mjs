import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { runAcceptanceScenario, evaluateReport } from '../src/acceptance.mjs'
import { createHttpApp } from '../src/http.mjs'
import { CrosswalkService } from '../src/service.mjs'
import { createModel } from '../src/model.mjs'
import { loadMaterials } from '../src/materials.mjs'

test('端到端验收剧本：24 项检查全部通过，路线台账回答全部验收问题', async () => {
  const report = await runAcceptanceScenario()
  const evaluation = evaluateReport(report)
  assert.equal(evaluation.ok, true, evaluation.checks.filter(c => !c.ok).map(c => `${c.name}: ${c.detail}`).join('\n'))
  assert.equal(evaluation.failedCount, 0)

  const byId = new Map(report.routes.map(r => [r.id, r]))
  assert.equal(byId.get('detour').state, 'confirmed')
  assert.equal(byId.get('alternative').state, 'confirmed')
  assert.equal(byId.get('initial-cross').fieldCheckRequired, true)

  // 真实 TCP 台架回执存在且回显正确
  const receiptKinds = report.deployments.filter(d => d.device === 'south').map(d => d.kind)
  assert.deepEqual(receiptKinds, ['config', 'mute', 'arm'])
  assert.ok(report.deployments.every(d => d.ok))

  // 相位与录音是分开接入的两条通道
  assert.ok(report.feedCounts.phaseBeats >= 7)
  assert.ok(report.feedCounts.hearings >= 7)
})

test('HTTP 接口：健康检查与 /api/scenario/run 全流程', async () => {
  const materials = await loadMaterials()
  const model = createModel(materials)
  const service = new CrosswalkService({ model }) // 证据模式，无台架连接
  const server = createHttpApp(service)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const health = await fetch(`http://127.0.0.1:${port}/api/health`).then(r => r.json())
    assert.equal(health.ok, true)
    assert.deepEqual(health.links, [])

    const run = await fetch(`http://127.0.0.1:${port}/api/scenario/run`, { method: 'POST' })
    assert.equal(run.status, 200)
    const report = await run.json()
    assert.equal(report.checks.ok, true, report.checks.checks.filter(c => !c.ok).map(c => c.name).join(','))
    assert.ok(report.routes.length >= 3)

    const routes = await fetch(`http://127.0.0.1:${port}/api/routes`).then(r => r.json())
    assert.ok(Array.isArray(routes))
    // 证据模式服务本身未受理路线 -> 空列表（scenario 是独立自包含运行）
    assert.equal(routes.length, 0)

    const notFound = await fetch(`http://127.0.0.1:${port}/api/routes/missing`)
    assert.equal(notFound.status, 400)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('HTTP 常驻服务（种子班次）可查询路线与中文报告', async () => {
  const { startHttpServer } = await import('../src/http.mjs')
  const started = await startHttpServer({ httpPort: 0, seedShift: true })
  try {
    const routes = await fetch(`http://127.0.0.1:${started.port}/api/routes`).then(r => r.json())
    assert.equal(routes.length, 3)
    const detour = routes.find(r => r.id === 'detour')
    assert.equal(detour.fieldCheckRequired, true) // 仅班次证据：首半段 55 后缺相位节拍
    const initial = routes.find(r => r.id === 'initial-cross')
    assert.equal(initial.fieldCheckRequired, true)
    const report = await fetch(`http://127.0.0.1:${started.port}/api/report`).then(r => r.json())
    assert.equal(report.hearingClassifications.length, 3)
  } finally {
    started.server.close()
    await started.service.close()
  }
})
