import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { createModel } from '../src/model.mjs'
import { loadMaterials } from '../src/materials.mjs'
import { segmentWindows, planConcurrentRoutes, buildSwitchPlan, checkLegacySilentGap } from '../src/planner.mjs'

const model = createModel(await loadMaterials())

test('启用区间：detour 新段在 validAfter=55 后的下一次正确相位是 68–88', () => {
  const wins = segmentWindows(model, 'island-b-market', { afterAt: 55 })
  assert.equal(wins[0].windowStart, 68)
  assert.equal(wins[0].windowEnd, 88)
  assert.equal(wins[0].earliestBroadcastAt, 69)
  const live = segmentWindows(model, 'island-b-market', { afterAt: 100 })
  assert.equal(live[0].windowStart, 130)
  assert.equal(live[0].earliestBroadcastAt, 131)
})

test('相位3维护/红灯窗口（42–58, release=0）不会作为可办启用区间', () => {
  const wins = segmentWindows(model, 'island-b-market', { afterAt: 40 })
  assert.ok(!wins.some(w => w.windowStart === 42))
  assert.deepEqual(wins.map(w => w.windowStart), [68, 130])
})

test('两条新路线并发：共享段只安排一次播报并映射两条路线，计划可行', () => {
  const routes = model.shift.requests.filter(r => ['detour', 'alternative'].includes(r.id)).map(r => model.resolveRoute(r))
  const plan = planConcurrentRoutes(model, routes, { at: 100 })
  assert.equal(plan.feasible, true)
  const shared = plan.assignments.filter(a => a.segmentId === 'island-b-market')
  assert.equal(shared.length, 1)
  assert.deepEqual(shared[0].routes.sort(), ['alternative', 'detour'])
  assert.equal(shared[0].broadcastAt, 131)
  const detour = plan.routeWindows.find(r => r.routeId === 'detour')
  assert.equal(detour.feasible, true)
  assert.equal(detour.earliestAvailableAt, 131) // 两腿取最晚播报
  const alt = plan.routeWindows.find(r => r.routeId === 'alternative')
  assert.equal(alt.earliestAvailableAt, 131)
  const diff = plan.audibleDifferences.find(p =>
    (p.a.code === 19 && p.b.code === 21) || (p.a.code === 21 && p.b.code === 19))
  assert.ok(diff && diff.distinguishable)
})

test('共用听区中两个不同方向的并发需求被串行化，播报区间不重叠', () => {
  const fakeModel = {
    schedule: { announcementDurationSeconds: { 1: 5, 2: 5 }, captureReactionSeconds: 1 },
    listeningZones: { devA: [2], devB: [2] },
    messages: new Map([[1, '甲方向'], [2, '乙方向']]),
    segments: new Map([
      ['segA', { id: 'segA', phase: 9, device: 'devA', wire: 'modern', code: 1, direction: 1, zone: 2 }],
      ['segB', { id: 'segB', phase: 9, device: 'devB', wire: 'modern', code: 2, direction: 2, zone: 2 }],
    ]),
    phaseWindows: () => [{ phase: 9, release: 1, maintenance: 0, start: 100, end: 120 }],
  }
  const routes = [
    { id: 'rA', validAfter: 0, at: 0, segments: [fakeModel.segments.get('segA')] },
    { id: 'rB', validAfter: 0, at: 0, segments: [fakeModel.segments.get('segB')] },
  ]
  const plan = planConcurrentRoutes(fakeModel, routes, { at: 0 })
  assert.equal(plan.feasible, true)
  const [a, b] = plan.assignments
  assert.equal(a.broadcastAt, 101)
  assert.equal(b.broadcastAt, 106) // 等甲方向 101–106 播完
  assert.ok(a.broadcastEndsAt <= b.broadcastAt + 1e-9)
  // 资源占用记录
  assert.ok(plan.sharedResources.includes('zone:2'))
})

test('同一签名的共享路径不产生冲突（同一路径多路线复用）', () => {
  const seg = { id: 'segX', phase: 1, device: 'devS', wire: 'modern', code: 21, direction: 2, zone: 2 }
  const fakeModel = {
    schedule: { announcementDurationSeconds: { 21: 7 }, captureReactionSeconds: 1 },
    listeningZones: { devS: [2, 3] },
    messages: new Map([[21, 'x']]),
    segments: new Map([['segX', seg]]),
    phaseWindows: () => [{ phase: 1, release: 1, maintenance: 0, start: 60, end: 90 }],
  }
  const routes = [
    { id: 'r1', validAfter: 55, at: 40, segments: [seg] },
    { id: 'r2', validAfter: 62, at: 45, segments: [seg] },
  ]
  const plan = planConcurrentRoutes(fakeModel, routes, { at: 55 })
  assert.equal(plan.assignments.length, 1)
  assert.deepEqual(plan.assignments[0].routes.sort(), ['r1', 'r2'])
  // 需求 afterAt 取两条路线 validAfter 最大值 62；窗口起点 60+reaction1=61 被钳到 62
  assert.equal(plan.assignments[0].broadcastAt, 62)
})

test('切换计划：旧播报 drain 之后静音、新机待切换槽带相位接点并受相位门控', () => {
  const plan = buildSwitchPlan(model, {
    deviceId: 'south', fromSegmentId: 'island-a-market', toSegmentId: 'island-b-market',
    at: 100, lastAnnouncementAt: 120,
  })
  assert.equal(plan.drainUntil, 127) // 120 + 7s 词长
  assert.equal(plan.feasible, true)
  assert.equal(plan.nextWindow.windowStart, 130)
  const mute = plan.steps.find(s => s.type === 'mute')
  assert.deepEqual(mute.values, [0, 0, 2, 0])
  const arm = plan.steps.find(s => s.type === 'pending-slot-write')
  assert.deepEqual(arm.values, [21, 2, 2, 3]) // 第四项=等待触发相位
  const gate = plan.steps.find(s => s.type === 'phase-gate')
  assert.equal(gate.at, 130)
  const broadcast = plan.steps.find(s => s.type === 'broadcast-and-witness')
  assert.equal(broadcast.at, 131)
})

test('旧机切换无声间隔策略为设备表 [4,8] 秒', () => {
  assert.equal(checkLegacySilentGap(model, 5).ok, true)
  assert.equal(checkLegacySilentGap(model, 4).ok, true)
  assert.equal(checkLegacySilentGap(model, 8).ok, true)
  assert.equal(checkLegacySilentGap(model, 3).ok, false)
  assert.equal(checkLegacySilentGap(model, 9).ok, false)
})

test('旧机切换计划给出 4–8s 无声间隔验证窗口', () => {
  const plan = buildSwitchPlan(model, {
    deviceId: 'north', fromSegmentId: null, toSegmentId: 'clinic-island-a', at: 200,
  })
  assert.equal(plan.steps.some(s => s.type === 'legacy-slot-write'), true)
  const gap = plan.steps.find(s => s.type === 'legacy-gap-verify')
  assert.deepEqual(gap.window, [204, 208])
})
