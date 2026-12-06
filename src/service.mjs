// 语音配置受理与验证服务（合成台架上的受理端）。
// 职责边界：相位只从 phase 台架/相位馈入只读消费；配置写入 north/south 台架并保存回执；
// 证据复核在本地完成；不直接驱动真实路口。
import { BenchClient } from '../bench/protocol.mjs'
import { EvidenceStore } from './store.mjs'
import { reconcileShiftEvidence, verifySegmentChain, classifyHearing } from './correlate.mjs'
import { planConcurrentRoutes, buildSwitchPlan } from './planner.mjs'

export class LinkSet {
  constructor() {
    this.clients = new Map()
  }

  add(client) {
    this.clients.set(client.id, client)
    return this
  }

  get(deviceId) {
    return this.clients.get(deviceId) ?? null
  }

  has(deviceId) {
    return this.clients.has(deviceId)
  }

  async closeAll() {
    await Promise.all([...this.clients.values()].map(c => c.close().catch(() => {})))
  }
}

export class CrosswalkService {
  /**
   * @param {object} options
   * @param {ReturnType<typeof createModel>} options.model
   * @param {LinkSet} [options.links] 已连接的台架客户端；缺省为纯证据模式
   * @param {() => number} [options.now] 参考时钟（班始后秒），场景脚本可 setNow
   */
  constructor(options = {}) {
    const { model, links = new LinkSet(), now } = options
    this.model = model
    this.clock = model.clock
    this.links = links
    this.store = new EvidenceStore(model, this.clock)
    this._now = 0
    this._nowFn = now ?? (() => this._now)
    /** routeId -> 台账条目 */
    this.routes = new Map()
    /** 部署/静音/切换回执流水 */
    this.deployments = []
    this.wordbookOverrides = new Map()
    this.auditLog = []
  }

  get now() {
    return this._nowFn()
  }

  setNow(t) {
    this._now = Number(t)
  }

  log(event) {
    this.auditLog.push({ at: this.now, ...event })
  }

  // ---------- 接入 ----------

  // 接入一条原始记录到对应独立通道；forward=true 时同时通过台架 observe 写入设备寄存器。
  async ingest(raw, { forward = false, ...meta } = {}) {
    const row = this.store.ingest(raw, meta)
    if (forward) {
      const client = this.links.get(raw.device)
      if (client) {
        const receipt = await client.observe(raw.values, raw.tick)
        row.benchReceipt = normalizeReceipt(client.id, receipt, client.wire)
      }
    }
    return row
  }

  // 直接登记一次播报脉冲/占用（合成世界或设备实际方向回报）。
  recordBroadcast(event) {
    return this.store.recordBroadcast(event)
  }

  noteReconnect(device, at, backfillRows = []) {
    return this.store.noteReconnect(device, at, backfillRows)
  }

  updateWord(code, text) {
    this.wordbookOverrides.set(Number(code), text)
    this.model.messages.set(Number(code), text)
    this.log({ type: 'wordbook-update', code: Number(code), text })
    return { code: Number(code), text }
  }

  // ---------- 配置受理 ----------

  submitRoute(request, { origin = 'operator' } = {}) {
    if (!request?.id) throw new Error('路线来件必须有 id')
    const resolved = this.model.resolveRoute(request)
    const existing = this.routes.get(request.id)
    const entry = existing ?? {
      id: request.id,
      origin,
      request: resolved.raw,
      resolved,
      state: 'submitted',
      createdAt: this.now,
      plans: [],
      deployments: [],
      shiftReconciliation: null,
      live: null,
      notes: [],
    }
    entry.request = resolved.raw
    entry.resolved = resolved
    entry.origin = existing?.origin ?? origin
    this.routes.set(request.id, entry)
    this.log({ type: 'route-submitted', routeId: request.id, segments: resolved.segmentIds, validAfter: resolved.validAfter })
    return entry
  }

  getRoute(routeId) {
    const entry = this.routes.get(routeId)
    if (!entry) throw new Error(`没有受理过路线 ${routeId}`)
    return entry
  }

  async readDevice(deviceId) {
    const client = this.links.get(deviceId)
    if (!client) throw new Error(`设备 ${deviceId} 没有台架连接（证据模式不可读寄存器）`)
    const device = this.model.devices.get(deviceId)
    const reply = await client.read()
    return normalizeReceipt(deviceId, reply, device?.wire ?? client.wire)
  }

  // 向台架写入配置（真实 TCP 写入 + 回包回执）。kind: config|mute|arm|restart
  async deploy(deviceId, values, { at = this.now, kind = 'config', label = '', routeIds = [], requestId } = {}) {
    const client = this.links.get(deviceId)
    if (!client) throw new Error(`设备 ${deviceId} 没有台架连接，无法受理写入`)
    const device = this.model.devices.get(deviceId)
    if (!device) throw new Error(`设备表中没有 ${deviceId}`)
    const tick = this.clock.tickAt(deviceId, at)
    const reply = await client.write(values, tick)
    const receipt = normalizeReceipt(deviceId, reply, device.wire)
    const record = {
      id: `deploy-${this.deployments.length + 1}`,
      at,
      tickSent: tick,
      device: deviceId,
      wire: device.wire,
      kind,
      label,
      routeIds: [...routeIds],
      requestId: requestId ?? client.requestSerial,
      valuesSent: [...values],
      receipt,
      ok: receipt.ok === true,
    }
    this.deployments.push(record)
    for (const routeId of routeIds) {
      const entry = this.routes.get(routeId)
      if (entry) entry.deployments.push(record)
    }
    this.log({ type: 'deploy', ...record })
    if (!record.ok) throw new Error(`${deviceId} 拒绝写入：${JSON.stringify(receipt)}`)
    return record
  }

  async restartDevice(deviceId, { at = this.now, routeIds = [] } = {}) {
    const client = this.links.get(deviceId)
    if (!client) throw new Error(`设备 ${deviceId} 没有台架连接`)
    const device = this.model.devices.get(deviceId)
    const reply = await client.restart()
    const receipt = normalizeReceipt(deviceId, reply, device?.wire ?? client.wire)
    const record = { id: `restart-${this.deployments.length + 1}`, at, device: deviceId, kind: 'restart', routeIds: [...routeIds], receipt, ok: receipt.ok === true }
    this.deployments.push(record)
    for (const routeId of routeIds) this.routes.get(routeId)?.deployments.push(record)
    this.log({ type: 'restart', ...record })
    return record
  }

  // ---------- 计划 ----------

  planRoutes(routeIds, { at = this.now } = {}) {
    const routes = routeIds.map(id => this.getRoute(id).resolved)
    const plan = planConcurrentRoutes(this.model, routes, { at })
    for (const id of routeIds) {
      const entry = this.getRoute(id)
      entry.plans.push({ at, plan: routePlanProjection(plan, id) })
      entry.state = 'planned'
    }
    return plan
  }

  switchPlan(routeId, options) {
    const entry = this.getRoute(routeId)
    const target = entry.resolved.segments[entry.resolved.segments.length - 1]
    const plan = buildSwitchPlan(this.model, { ...options, toSegmentId: target.id })
    entry.notes.push({ at: this.now, type: 'switch-plan', plan })
    return plan
  }

  // ---------- 复核 ----------

  reconcileShift(requests = this.model.shift.requests) {
    const result = reconcileShiftEvidence(this.model, this.clock, this.store, requests)
    for (const routeResult of result.routeChains) {
      const request = requests.find(r => r.id === routeResult.routeId) ?? { id: routeResult.routeId }
      const entry = this.routes.get(routeResult.routeId) ?? this.submitRoute(request, { origin: 'shift' })
      entry.shiftReconciliation = routeResult
      const evaluation = evaluateRouteState(routeResult.chains, this.model, routeResult.routeId)
      entry.state = evaluation.state
      entry.shiftReasons = evaluation.reasons
    }
    this.shiftReconciliation = result
    return result
  }

  // 对已受理路线按当前证据库复核，更新台账状态。evidenceAfter 可把复核限定在某次验收周期。
  verifyRoute(routeId, { at = this.now, evidenceAfter = null } = {}) {
    const entry = this.getRoute(routeId)
    const afterAt = evidenceAfter ?? entry.resolved.validAfter
    const chains = entry.resolved.segments.map(segment =>
      verifySegmentChain(this.store, this.model, this.clock, segment.id, { afterAt, now: at }))
    const state = evaluateRouteState(chains, this.model, routeId)
    entry.verifications = entry.verifications ?? []
    entry.verifications.push({ at, afterAt, chains, state })
    entry.state = state.state
    if (!entry.live) entry.live = {}
    entry.live.lastVerificationAt = at
    entry.live.evidenceAfter = afterAt
    entry.live.chains = chains
    entry.live.state = state.state
    entry.live.reasons = state.reasons
    return { routeId, at, afterAt, state, chains }
  }

  // 汇总某条路线的查询视图：何时可用、哪些终端可能仍在生效、为何需现场核对、证明时间范围。
  routeReport(routeId) {
    const entry = this.getRoute(routeId)
    const latest = entry.verifications?.at(-1) ?? null
    const chains = latest?.chains ?? entry.shiftReconciliation?.chains ?? []
    const terminals = collectTerminals(this.model, entry, chains)
    const proofRanges = entry.resolved.segments.map(segment =>
      this.store.proofRangeForSignature(signatureOfSegment(segment))).filter(Boolean)
    const allHearings = this.store.hearings
    const backfillSamples = allHearings.filter(h => h.backfilled)
    const relayVoice = this.store.voiceReports.filter(h => h.isRelay || h.duplicateIdentity)
    const relayHearings = allHearings.filter(h => h.isRelay || h.duplicateIdentity)
    const relaySamples = [...relayVoice, ...relayHearings]
    const confirmedChains = chains.filter(c => c.ok && !c.obstruction)
    const availableAt = chains.length === entry.resolved.segments.length && chains.every(c => c.ok)
      ? Math.max(...chains.map(c => c.acousticConfirmedAt ?? c.promptAvailableAt ?? 0))
      : (entry.live?.availableAt ?? null)
    const promptAvailableAt = chains.length ? Math.max(...chains.map(c => c.promptAvailableAt ?? -Infinity)) : null
    const fieldCheck = entry.state === 'field_check' || chains.some(c => c.checks.some(chk => chk.name === 'segment-open' && !chk.ok))
    return {
      id: entry.id,
      origin: entry.origin,
      request: entry.request,
      validAfter: entry.resolved.validAfter,
      segments: entry.resolved.segments.map(s => ({ id: s.id, phase: s.phase, device: s.device, signature: { code: s.code, direction: s.direction, zone: s.zone }, word: s.word })),
      state: entry.state,
      availableAt,
      promptAvailableAt: Number.isFinite(promptAvailableAt) ? promptAvailableAt : null,
      confirmedAt: latest?.at ?? null,
      fieldCheckRequired: fieldCheck,
      fieldCheckReasons: collectFieldReasons(entry, chains, terminals),
      terminalsPossiblyActive: terminals,
      proofRanges,
      backfillProof: summarizeBackfill(backfillSamples, this.clock),
      relayArtifacts: relaySamples.map(h => ({ device: h.device, sequence: h.sequence, boot: h.boot,
        originalReferenceAt: h.referenceAt, registeredAt: h.receivedAt, relay: h.relay, duplicateIdentity: h.duplicateIdentity,
        provableRange: [h.referenceAt - this.clock.error(h.device), h.referenceAt + this.clock.error(h.device)] })),
      deployments: entry.deployments.map(d => ({ at: d.at, device: d.device, kind: d.kind, label: d.label, ok: d.ok, receiptSequence: d.receipt?.sequence, receiptBoot: d.receipt?.boot, echoedValues: d.receipt?.values })),
      chains: chains.map(chainProjection),
    }
  }

  acceptanceReport() {
    const routes = [...this.routes.keys()].map(id => this.routeReport(id))
    const classifications = this.store.hearings.map(h => classifyHearing(this.store, this.model, this.clock, h))
    return {
      generatedAt: this.now,
      materials: {
        devices: this.model.site.devices.map(d => ({ id: d.id, wire: d.wire, clockOffset: d.clockOffset, clockErrorSeconds: d.clockErrorSeconds, writable: d.writable })),
        phaseWindows: this.model.phaseSchedule,
        messages: Object.fromEntries(this.model.messages),
        audibilityMinimum: this.model.audibilityMinimum,
        legacySwitchSilentGap: this.model.oldMuteSeconds,
      },
      feedCounts: {
        phaseBeats: this.store.phaseBeats.length,
        voiceReports: this.store.voiceReports.length,
        hearings: this.store.hearings.length,
        broadcasts: this.store.broadcasts.length,
        linkEvents: this.store.linkEvents.length,
      },
      hearingClassifications: classifications,
      routes,
      deployments: this.deployments.map(d => ({ at: d.at, device: d.device, kind: d.kind, label: d.label, ok: d.ok, valuesSent: d.valuesSent, receipt: d.receipt })),
      linkEvents: this.store.linkEvents,
    }
  }

  async close() {
    await this.links.closeAll()
  }
}

function signatureOfSegment(segment) {
  return { code: segment.code, direction: segment.direction, zone: segment.zone }
}

function normalizeReceipt(deviceId, reply, wire) {
  if (wire === 'modern' || (reply && typeof reply === 'object' && 'device' in reply && 'sequence' in reply && !('checksumOk' in reply))) {
    // 现代 JSON 回包
    return {
      wire: 'modern', ok: Boolean(reply.ok), id: reply.id, device: reply.device ?? deviceId,
      boot: reply.boot, sequence: reply.sequence, tick: reply.tick, values: reply.values,
    }
  }
  // 旧帧解码结果
  return {
    wire: 'legacy', ok: Boolean(reply?.ok), valid: reply?.valid, rejected: reply?.rejected,
    requestId: reply?.requestId, boot: reply?.boot, sequence: reply?.sequence,
    tick: reply?.tick, values: reply?.values, checksumOk: reply?.checksumOk,
  }
}

function routePlanProjection(plan, routeId) {
  const own = plan.routeWindows.find(r => r.routeId === routeId)
  return { feasible: plan.feasible, own, assignments: plan.assignments.filter(a => a.routes.includes(routeId)) }
}

function chainProjection(chain) {
  return {
    segmentId: chain.segmentId,
    phase: chain.phase,
    device: chain.device,
    signature: chain.signature,
    ok: chain.ok,
    checks: chain.checks,
    clockChecks: chain.clockChecks ?? [],
    phaseBeat: chain.phaseBeat ?? null,
    configReport: chain.configReport ?? null,
    pulse: chain.pulse ?? null,
    validHearing: chain.validHearing ?? null,
    promptAvailableAt: chain.promptAvailableAt ?? null,
    acousticConfirmedAt: chain.acousticConfirmedAt ?? null,
    obstruction: chain.obstruction ?? null,
    hearingVerdicts: (chain.hearingVerdicts ?? []).map(v => ({
      hearingId: v.hearingId, referenceAt: v.referenceAt, verdict: v.verdict,
      sourceDevice: v.sourceDevice, reasons: v.reasons, strength: v.strength,
    })),
  }
}

function evaluateRouteState(chains, model, routeId) {
  const openChains = chains.filter(c => !c.obstruction)
  const blocked = chains.find(c => c.obstruction)
  const failed = chains.filter(c => !c.ok)
  if (blocked && failed.length === 0) {
    return { state: 'field_check', reasons: [
      `路线含封闭段 ${blocked.segmentId}（t=${blocked.obstruction.at} ${blocked.obstruction.reason ?? '围挡'}），需现场核对物理接点与绕行引导`,
    ] }
  }
  if (failed.length === 0) {
    return { state: 'confirmed', reasons: [] }
  }
  const reasons = []
  for (const chain of failed) {
    for (const check of chain.checks.filter(c => !c.ok)) reasons.push(`[${chain.segmentId}/${check.name}] ${check.detail}`)
  }
  // 旧侧无停止回执/只有回放证据时，不能纳入新配置覆盖。
  const staleLegacy = chains.some(c => c.segmentId && model.segments.get(c.segmentId)?.wire === 'legacy' &&
    c.hearingVerdicts?.every(v => v.duplicateIdentity || v.isRelay))
  if (staleLegacy) reasons.push('旧提示器侧缺少新的停止/切换回执，仅有重放样本，不能纳入新配置覆盖')
  return { state: 'field_check', reasons }
}

function collectTerminals(model, entry, chains) {
  const terminals = []
  const seen = new Set()
  for (const chain of chains) {
    const segment = entry.resolved.segments.find(s => s.id === chain.segmentId)
    const deviceId = chain.device
    if (seen.has(deviceId)) continue
    seen.add(deviceId)
    const device = model.devices.get(deviceId) ?? null
    const deployForDevice = entry.deployments.filter(d => d.device === deviceId)
    const stopReceipt = deployForDevice.some(d => ['mute', 'config', 'arm', 'restart'].includes(d.kind))
    const liveProof = Boolean(chain.validHearing || chain.pulse)
    terminals.push({
      device: deviceId,
      wire: segment?.wire ?? device?.wire ?? null,
      segment: chain.segmentId,
      signature: chain.signature,
      stopOrSwitchReceipt: stopReceipt,
      liveProof,
      mayStillBeActive: !stopReceipt && !liveProof,
      note: stopReceipt
        ? `已有 ${deployForDevice.length} 条台架写入回执（${deployForDevice.map(d => d.kind).join('/')}）`
        : liveProof
          ? '本轮有脉冲/录音佐证当前生效'
          : '没有停止/切换回执，且证据仅为历史或重放；可能继续播报原提示',
      lastKnown: chain.configReport ?? null,
    })
  }
  return terminals
}

function collectFieldReasons(entry, chains, terminals) {
  const reasons = []
  for (const chain of chains) {
    for (const check of chain.checks.filter(c => !c.ok)) {
      reasons.push(`${chain.segmentId}：${check.detail}`)
    }
  }
  for (const terminal of terminals) {
    if (terminal.mayStillBeActive) {
      reasons.push(`终端 ${terminal.device}（${terminal.segment}）可能仍在生效：${terminal.note}`)
    }
  }
  if (entry.live?.reasons) reasons.push(...entry.live.reasons)
  return [...new Set(reasons)]
}

function summarizeBackfill(samples, clock) {
  if (samples.length === 0) return null
  const refs = samples.map(h => h.referenceAt).sort((a, b) => a - b)
  const minRef = refs[0]
  const maxRef = refs[refs.length - 1]
  const errors = samples.map(h => clock.error(h.device))
  const maxError = Math.max(...errors)
  return {
    count: samples.length,
    samplingReferenceRange: [minRef, maxRef],
    provableRange: [minRef - maxError, maxRef + maxError],
    registeredAtBySample: samples.map(h => ({ referenceAt: h.referenceAt, receivedAt: h.receivedAt })),
    conclusion: `重连补到的 ${samples.length} 条样本按原始采样时刻证明 t∈[${minRef}, ${maxRef}]（计入最大时钟误差±${maxError}s 为 [${minRef - maxError}, ${maxRef + maxError}]）；补送登记时刻不等于采样时刻，不扩大采样证明范围。`,
  }
}

// 便捷工厂：连接四个台架端口并返回服务。
export async function createConnectedService(model, ports) {
  const links = new LinkSet()
  for (const device of model.site.devices) {
    const port = ports[device.id]
    if (!port) continue
    const client = await new BenchClient({ id: device.id, wire: device.wire, port }).connect()
    links.add(client)
  }
  return new CrosswalkService({ model, links })
}
