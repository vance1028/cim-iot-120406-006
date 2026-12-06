// 证据库：相位节拍与环境录音分两条独立接入通道保存，绝不混表。
// 原始行形状与 data/shift.json 一致：{device,sequence,referenceAt,receivedAt,boot,tick,channel,values,relay?}。
// 同一 (device,boot,sequence) 的重复行（网关重放/重连补送）只登记为回放，不产生新的采样时刻。

let broadcastSerial = 0

export function normalizeRow(raw) {
  const row = { ...raw }
  row.values = Array.isArray(raw.values) ? [...raw.values] : [0, 0, 0, 0]
  row.referenceAt = Number(raw.referenceAt ?? 0)
  row.receivedAt = Number(raw.receivedAt ?? row.referenceAt)
  row.tick = Number(raw.tick ?? 0)
  row.boot = Number(raw.boot ?? 1)
  row.sequence = Number(raw.sequence ?? 0)
  return row
}

export class EvidenceStore {
  constructor(model, clock) {
    this.model = model
    this.clock = clock
    /** @type {any[]} 相位节拍（只读合成相位通道） */
    this.phaseBeats = []
    /** @type {any[]} 提示器语音槽位/执行回报 */
    this.voiceReports = []
    /** @type {any[]} 环境录音端听见的样本 */
    this.hearings = []
    /** @type {any[]} 服务侧登记的音频开始脉冲/实际播报区间 */
    this.broadcasts = []
    /** @type {any[]} 链路事件（连接、重连、补样登记） */
    this.linkEvents = []
    this._sampleKeys = new Set()
    /** device -> 链路会话状态 */
    this.sessions = new Map()
  }

  _session(device) {
    if (!this.sessions.has(device)) {
      this.sessions.set(device, { device, connected: true, opens: [], closes: [], reconnects: [] })
    }
    return this.sessions.get(device)
  }

  // 接入一条原始记录。forward 由服务层在需要时先把记录注入台架 observe。
  ingest(raw, meta = {}) {
    const row = normalizeRow(raw)
    row.id = meta.id ?? `${row.device}/${row.boot}/${row.sequence}/${row.channel ?? 'row'}/${this._count(row.channel)}`
    const key = `${row.device}/${row.boot}/${row.sequence}`
    const duplicateIdentity = this._sampleKeys.has(key)
    this._sampleKeys.add(key)
    row.duplicateIdentity = duplicateIdentity
    row.isRelay = Boolean(row.relay) || meta.kind === 'relay'
    row.backfilled = Boolean(row.backfill) || meta.kind === 'backfill'
    row.ingestedAt = meta.at ?? row.receivedAt

    if (row.channel === 'beat' || row.device === 'phase') {
      row.kind = 'phase-beat'
      this.phaseBeats.push(row)
    } else if (row.channel === 'heard' || row.device === 'ear') {
      row.kind = 'hearing'
      this.hearings.push(row)
    } else if (row.channel === 'voice' || ['north', 'south'].includes(row.device)) {
      row.kind = 'voice-report'
      this.voiceReports.push(row)
    } else {
      row.kind = 'unknown'
      this.linkEvents.push(row)
    }
    return row
  }

  _count(channel) {
    if (channel === 'beat') return this.phaseBeats.length
    if (channel === 'heard') return this.hearings.length
    return this.voiceReports.length
  }

  // 登记一次音频开始脉冲与播报占用区间（来自设备脉冲回报或合成世界事件）。
  recordBroadcast(event) {
    broadcastSerial += 1
    const duration = event.durationSeconds
      ?? this.model.schedule.announcementDurationSeconds?.[event.code]
      ?? 6
    const broadcast = {
      id: event.id ?? `pulse-${broadcastSerial}`,
      device: event.device,
      code: Number(event.code),
      direction: Number(event.direction),
      zone: Number(event.zone),
      at: Number(event.at),
      durationSeconds: duration,
      startsAt: Number(event.at),
      endsAt: Number(event.at) + duration,
      source: event.source ?? 'pulse-report',
      sequence: event.sequence ?? null,
      boot: event.boot ?? null,
    }
    this.broadcasts.push(broadcast)
    return broadcast
  }

  noteConnect(device, at) {
    const session = this._session(device)
    session.connected = true
    session.opens.push(at)
    this.linkEvents.push({ kind: 'connect', device, at })
  }

  noteDisconnect(device, at, reason = '') {
    const session = this._session(device)
    session.connected = false
    session.closes.push({ at, reason })
    this.linkEvents.push({ kind: 'disconnect', device, at, reason })
  }

  // 重连登记：补到的样本作为一批携带原始 referenceAt 的记录接入；
  // 采样周期确认（boot/sequence/tick/referenceAt）与链路确认（receivedAt/重连时刻）分开保存。
  noteReconnect(device, at, backfillRows = []) {
    const session = this._session(device)
    session.connected = true
    session.reconnects.push({ at, backfillCount: backfillRows.length })
    this.linkEvents.push({ kind: 'reconnect', device, at, backfillCount: backfillRows.length })
    const rows = backfillRows.map(raw => this.ingest({ ...raw, receivedAt: at, backfill: true }))
    return { reconnectAt: at, rows }
  }

  // 某签名（语音码/方向/听区）的全部声学样本时间范围（参考轴，含时钟误差界）。
  proofRangeForSignature(signature, { includeResidual = false } = {}) {
    const samples = this.hearings.filter(h =>
      h.values[0] === signature.code && h.values[1] === signature.direction && h.values[2] === signature.zone)
    if (samples.length === 0) return null
    let min = Infinity
    let max = -Infinity
    for (const h of samples) {
      const e = this.clock.error(h.device)
      min = Math.min(min, h.referenceAt - e)
      max = Math.max(max, h.referenceAt + e)
    }
    const byRef = samples.map(h => h.referenceAt).sort((a, b) => a - b)
    return {
      code: signature.code, direction: signature.direction, zone: signature.zone,
      sampleCount: samples.length,
      firstReferenceAt: byRef[0], lastReferenceAt: byRef[byRef.length - 1],
      provenFrom: min, provenTo: max,
      samples: samples.map(h => ({
        id: h.id, device: h.device, sequence: h.sequence, boot: h.boot,
        referenceAt: h.referenceAt, receivedAt: h.receivedAt, tick: h.tick,
        strength: h.values[3], backfilled: h.backfilled, relay: h.isRelay,
        duplicateIdentity: h.duplicateIdentity,
      })),
    }
  }
}
