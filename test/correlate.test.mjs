import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadMaterials } from '../src/materials.mjs'
import { createModel } from '../src/model.mjs'
import { EvidenceStore } from '../src/store.mjs'
import { classifyHearing, verifySegmentChain, reconcileShiftEvidence } from '../src/correlate.mjs'

const materials = await loadMaterials()
const model = createModel(materials)
const clock = model.clock

function freshStore() {
  const store = new EvidenceStore(model, clock)
  for (const row of materials.shift.observations) store.ingest(row)
  return store
}

test('三条关键录音的来源判定符合时钟误差与相位事实', () => {
  const store = freshStore()
  const bySeq = seq => store.hearings.find(h => h.device === 'ear' && h.sequence === seq)
  const c1 = classifyHearing(store, model, clock, bySeq(1))
  assert.equal(c1.verdict, 'valid')
  assert.equal(c1.sourceDevice, 'north')
  assert.equal(c1.matchedSegmentId, 'clinic-island-a')
  assert.ok(c1.pulseMatches.some(m => m.device === 'north' && m.at === 6))

  const c2 = classifyHearing(store, model, clock, bySeq(2))
  assert.equal(c2.verdict, 'residual')
  assert.equal(c2.matchedSegmentId, 'island-a-market')
  assert.equal(c2.pulseMatches.length, 0)
  assert.ok(c2.reasons.some(r => r.includes('超出该相位放行窗口') || r.includes('不对齐')))

  const c3 = classifyHearing(store, model, clock, bySeq(3))
  assert.equal(c3.verdict, 'valid')
  assert.equal(c3.sourceDevice, 'south')
  assert.equal(c3.matchedSegmentId, 'island-b-market')
})

test('north 中继行是同一采样身份的重放，不产生新脉冲时刻', () => {
  const store = freshStore()
  const relays = store.voiceReports.filter(r => r.isRelay)
  assert.equal(relays.length, 1)
  assert.equal(relays[0].receivedAt, 80)
  assert.equal(relays[0].referenceAt, 6)
  assert.equal(relays[0].duplicateIdentity, true)
  const originals = store.voiceReports.filter(r => r.device === 'north' && r.sequence === 1)
  assert.equal(originals.length, 2) // 原始 + 中继
})

test('段证据链：island-b-market 在 validAfter=55 后由 68 节拍+61 槽位+73 录音闭合', () => {
  const store = freshStore()
  const chain = verifySegmentChain(store, model, clock, 'island-b-market', { afterAt: 55 })
  assert.equal(chain.ok, true, chain.checks.filter(c => !c.ok).map(c => c.detail).join('; '))
  assert.equal(chain.phaseBeat.referenceAt, 68)
  assert.equal(chain.validHearing.referenceAt, 73)
  assert.equal(chain.configReport.values[3], 3) // 接点=相位3
})

test('段证据链：island-a-market 的 t=51 录音是越相余声，且段被围挡封闭 -> 链不成立', () => {
  const store = freshStore()
  const chain = verifySegmentChain(store, model, clock, 'island-a-market', { afterAt: 6 })
  assert.equal(chain.ok, false)
  assert.ok(chain.obstruction)
  const acoustic = chain.checks.find(c => c.name === 'acoustic-witness')
  assert.equal(acoustic.ok, false)
  assert.ok(acoustic.detail.includes('residual'))
})

test('段证据链：clinic-island-a 用 t=0 节拍余20秒覆盖 t=6 请求时刻，脉冲与录音闭合', () => {
  const store = freshStore()
  const chain = verifySegmentChain(store, model, clock, 'clinic-island-a', { afterAt: 6 })
  assert.equal(chain.ok, true, chain.checks.filter(c => !c.ok).map(c => c.detail).join('; '))
  assert.equal(chain.pulse.at, 6)
  assert.equal(chain.validHearing.referenceAt, 11)
})

test('班次整体复核：detour 新段闭合但首半段在 55 后缺节拍；initial-cross 含封闭段', () => {
  const store = freshStore()
  const result = reconcileShiftEvidence(model, clock, store, materials.shift.requests)
  const byId = Object.fromEntries(result.routeChains.map(r => [r.routeId, r]))
  const detourLegs = Object.fromEntries(byId.detour.chains.map(c => [c.segmentId, c.ok]))
  assert.equal(detourLegs['island-b-market'], true)
  assert.equal(detourLegs['clinic-island-a'], false) // 班次证据止于 ~80s，55 后无相位1节拍
  const initial = byId['initial-cross']
  assert.ok(initial.chains.some(c => c.segmentId === 'island-a-market' && !c.ok && c.obstruction))
  const alt = byId.alternative.chains
  assert.equal(alt.length, 1)
  assert.equal(alt[0].ok, true) // validAfter=62，68 相位 + 73 录音
})

test('旁边提示器串音：相位2 期间区2 听见 north 的码14 脉冲 -> adjacent 且与有效相位不符', () => {
  const store = freshStore()
  // t=30 处于相位2 放行窗口 24–41（节拍 t=24 余17），有效签名应为 south 的 19/1
  store.recordBroadcast({ device: 'north', code: 14, direction: 1, zone: 2, at: 30, durationSeconds: 6 })
  const hearing = store.ingest({
    device: 'ear', sequence: 99, referenceAt: 30, receivedAt: 30, boot: 1,
    tick: clock.tickAt('ear', 30), channel: 'heard', values: [14, 1, 2, 60],
  })
  const c = classifyHearing(store, model, clock, hearing)
  assert.equal(c.verdict, 'adjacent')
  assert.equal(c.sourceDevice, 'north')
  assert.ok(c.reasons.some(r => r.includes('共用听区 2') || r.includes('串音')))
  assert.ok(c.reasons.some(r => r.includes('相位 2 要求 19/1')))
})

test('重连补样按原始 referenceAt 扩展证明范围，登记时刻不扩大范围', () => {
  const store = new EvidenceStore(model, clock)
  const { rows } = store.noteReconnect('ear', 145, [
    { device: 'ear', sequence: 9, referenceAt: 100, receivedAt: 145, boot: 1, tick: 102, channel: 'heard', values: [21, 2, 2, 60] },
    { device: 'ear', sequence: 10, referenceAt: 120, receivedAt: 145, boot: 1, tick: 122, channel: 'heard', values: [21, 2, 2, 61] },
  ])
  assert.equal(rows.length, 2)
  assert.ok(rows.every(r => r.backfilled))
  const range = store.proofRangeForSignature({ code: 21, direction: 2, zone: 2 })
  assert.equal(range.firstReferenceAt, 100)
  assert.equal(range.lastReferenceAt, 120)
  assert.deepEqual([range.provenFrom, range.provenTo], [97, 123]) // ±ear error 3
})
