// 受理计划器（纯逻辑，不碰 Socket）：
// - 为路线的每个独立过街段计算“标记可用之后的下一次正确相位”启用区间；
// - 两条新路线并发时，按共用扬声器/共用听区做串行化，给出能办的启用区间；
// - 静音与切换遵守：旧机切换无声间隔 4–8s；新机暂持下一轮、只在捕捉到指定相位后播报；
//   共用扬声器必须等当前播报（含播完时长）结束后，同一时段才允许用于证明另一方向接好；
// - 输出新旧/路线间“实际听得见的差异”签名。
import { sameSignature, signatureOf } from './model.mjs'

export const MUTE_VECTOR = zone => [0, 0, zone, 0]

// 单个段在 afterAt 之后可用于证明音频的相位窗口（合成时刻表中的放行窗口）。
export function segmentWindows(model, segmentId, { afterAt = 0, horizon = 100000 } = {}) {
  const segment = model.segments.get(segmentId)
  if (!segment) throw new Error(`未知段 ${segmentId}`)
  const windows = model.phaseWindows(segment.phase, { after: afterAt })
  return windows
    .filter(w => w.start <= horizon)
    .map(w => ({
      segmentId,
      phase: segment.phase,
      device: segment.device,
      signature: signatureOf(segment),
      windowStart: w.start,
      windowEnd: w.end,
      released: w.release === 1,
      maintenance: w.maintenance ?? 0,
      note: w.note ?? '',
      // 播报最早可在相位放行后 reactionSeconds 开始，且整条语音应在窗口内播完
      earliestBroadcastAt: w.start + (model.schedule.captureReactionSeconds ?? 1),
      latestBroadcastStart: w.end - (model.schedule.announcementDurationSeconds?.[segment.code] ?? 6),
    }))
    .filter(w => w.earliestBroadcastAt <= w.latestBroadcastStart + 1e-9)
}

// 校验一次旧机切换测得的无声间隔是否落在设备表 oldMuteSeconds 区间。
export function checkLegacySilentGap(model, gapSeconds) {
  const [lo, hi] = model.oldMuteSeconds?.length === 2 ? model.oldMuteSeconds
    : (model.schedule.legacySwitchSilentGap ?? [4, 8])
  return { gapSeconds, min: lo, max: hi, ok: Number.isFinite(gapSeconds) && gapSeconds >= lo - 1e-9 && gapSeconds <= hi + 1e-9 }
}

// 构造一次“真实静音 + 切换”的步骤计划与时间约束。
// fromSignature/toSignature 为切换前后的语音签名；lastAnnouncementAt 为旧方向最后一次播报开始时刻。
export function buildSwitchPlan(model, {
  deviceId,
  fromSegmentId = null,
  toSegmentId,
  at = 0,
  lastAnnouncementAt = null,
  lastAnnouncementDuration = null,
}) {
  const toSegment = model.segments.get(toSegmentId)
  if (!toSegment) throw new Error(`未知目标段 ${toSegmentId}`)
  const fromSegment = fromSegmentId ? model.segments.get(fromSegmentId) : null
  const fromSig = fromSegment ? signatureOf(fromSegment) : null
  const toSig = signatureOf(toSegment)
  const durationTo = model.schedule.announcementDurationSeconds?.[toSig.code] ?? 6
  const durationFrom = fromSig
    ? (lastAnnouncementDuration ?? model.schedule.announcementDurationSeconds?.[fromSig.code] ?? 6)
    : 0

  // 共用扬声器给仍在岛上的人播完以前，不能用于证明另一方向。
  const lastEndsAt = lastAnnouncementAt != null ? lastAnnouncementAt + durationFrom : at
  const drainUntil = Math.max(at, lastEndsAt)

  const targetWindows = segmentWindows(model, toSegmentId, { afterAt: Math.max(at, drainUntil - 1) })
  const nextWindow = targetWindows[0] ?? null

  const steps = [
    {
      order: 1,
      type: 'drain-check',
      at: drainUntil,
      description: `确认 ${deviceId} 上旧方向${fromSig ? ` ${fromSig.code}/${fromSig.direction}` : ''} 的播报已播完（占用至 t=${drainUntil}）`,
      constraint: `静音/切换证明不得早于 t=${drainUntil}`,
    },
    {
      order: 2,
      type: 'mute',
      at: drainUntil,
      device: deviceId,
      values: MUTE_VECTOR(toSig.zone),
      description: '下发静音（语音码0）并取得台架写入回执',
    },
  ]

  if (toSegment.wire === 'legacy') {
    const [gapLo, gapHi] = model.oldMuteSeconds?.length === 2 ? model.oldMuteSeconds : [4, 8]
    const switchAt = drainUntil
    const newPulseEarliest = switchAt + gapLo
    const newPulseLatest = switchAt + gapHi
    steps.push({
      order: 3,
      type: 'legacy-slot-write',
      at: switchAt,
      device: deviceId,
      values: [toSig.code, toSig.direction, toSig.zone, 0],
      description: '旧机只有一份生效槽：直接写入新值替换，切换期间存在无声间隔',
    })
    steps.push({
      order: 4,
      type: 'legacy-gap-verify',
      at: newPulseEarliest,
      window: [newPulseEarliest, newPulseLatest],
      description: `测量旧机切换无声间隔应在 ${gapLo}–${gapHi}s；新音频开始脉冲应落在 [t=${newPulseEarliest}, t=${newPulseLatest}]`,
    })
  } else {
    steps.push({
      order: 3,
      type: 'pending-slot-write',
      at: drainUntil,
      device: deviceId,
      values: [toSig.code, toSig.direction, toSig.zone, toSegment.phase],
      description: `新机写入待切换槽：词码${toSig.code}、方向${toSig.direction}、接点/等待相位=${toSegment.phase}，暂持下一轮`,
    })
    steps.push({
      order: 4,
      type: 'phase-gate',
      at: nextWindow ? nextWindow.windowStart : null,
      requiredPhase: toSegment.phase,
      description: nextWindow
        ? `只在实际捕捉到相位${toSegment.phase}放行节拍（下一窗口 t=${nextWindow.windowStart}–${nextWindow.windowEnd}）后播报`
        : `没有找到相位${toSegment.phase}的后续放行窗口`,
    })
    steps.push({
      order: 5,
      type: 'broadcast-and-witness',
      at: nextWindow ? nextWindow.earliestBroadcastAt : null,
      description: `捕捉相位后播 ${toSig.code}/${toSig.direction}，并由区${toSig.zone}录音端在时钟误差容差内见证`,
    })
  }

  return {
    device: deviceId,
    fromSegmentId,
    toSegmentId,
    fromSignature: fromSig,
    toSignature: toSig,
    drainUntil,
    nextWindow,
    silentGapPolicy: toSegment.wire === 'legacy' ? checkLegacySilentGap(model, null) : null,
    steps,
    feasible: Boolean(nextWindow),
  }
}

// 并发路线计划：把路线集合解析为去重后的段需求（同一路径被多条路线共享时只安排一次播报），
// 再在相位窗口内做资源串行化。
export function planConcurrentRoutes(model, routes, { at = 0 } = {}) {
  const routeList = routes.map(route => (route?.segments ? route : model.resolveRoute(route)))
  const requirements = new Map() // segmentId -> requirement
  for (const route of routeList) {
    for (const segment of route.segments) {
      if (!requirements.has(segment.id)) {
        requirements.set(segment.id, {
          segmentId: segment.id,
          segment,
          routes: [],
          afterAt: Math.max(at, route.validAfter ?? route.at ?? 0),
        })
      }
      requirements.get(segment.id).routes.push(route.id)
      requirements.get(segment.id).afterAt = Math.max(requirements.get(segment.id).afterAt, route.validAfter ?? route.at ?? 0)
    }
  }

  // 资源：每台扬声器自身 + 每个被覆盖听区（共用安全岛位置）。
  const occupancy = new Map() // resourceKey -> [{start,end,signature,segmentId,device}]
  const resourceKeysFor = segment => {
    const keys = [`speaker:${segment.device}`]
    const zones = model.listeningZones[segment.device] ?? [segment.zone]
    for (const zone of zones) keys.push(`zone:${zone}`)
    return keys
  }

  const assignments = []
  const conflicts = []
  const ordered = [...requirements.values()].sort((a, b) => a.afterAt - b.afterAt || a.segment.phase - b.segment.phase)

  for (const req of ordered) {
    const segment = req.segment
    const duration = model.schedule.announcementDurationSeconds?.[segment.code] ?? 6
    const windows = segmentWindows(model, req.segmentId, { afterAt: req.afterAt })
    let assigned = null
    for (const win of windows) {
      // 计划时刻可能正处在一个已开始的放行窗口内：播报起点不得早于计划/生效时刻。
      let start = Math.max(win.earliestBroadcastAt, req.afterAt)
      // 资源串行：与已占区间重叠且签名不同（不同方向/词码）时，顺延到占用结束。
      for (let guard = 0; guard < 12; guard += 1) {
        let blockedUntil = start
        for (const key of resourceKeysFor(segment)) {
          for (const occ of occupancy.get(key) ?? []) {
            const different = !sameSignature(segment.signature ?? signatureOf(segment), occ.signature)
            const overlaps = start < occ.end && occ.start < start + duration
            if (overlaps && different) blockedUntil = Math.max(blockedUntil, occ.end)
          }
        }
        if (blockedUntil <= start + 1e-9) break
        start = blockedUntil
      }
      const end = start + duration
      if (start >= win.windowStart - 1e-9 && end <= win.windowEnd + 1e-9 && start <= win.latestBroadcastStart + 1e-9) {
        assigned = {
          segmentId: segment.id,
          routes: req.routes,
          device: segment.device,
          wire: segment.wire,
          phase: segment.phase,
          signature: signatureOf(segment),
          zone: segment.zone,
          window: { start: win.windowStart, end: win.windowEnd },
          broadcastAt: start,
          broadcastEndsAt: end,
          acousticWitnessAt: start + (model.schedule.acousticProofDelaySeconds ?? 3),
          enableInterval: [Math.max(req.afterAt, win.windowStart), win.windowEnd],
          contact: segment.contact,
        }
        for (const key of resourceKeysFor(segment)) {
          if (!occupancy.has(key)) occupancy.set(key, [])
          occupancy.get(key).push({ start, end, signature: signatureOf(segment), segmentId: segment.id, device: segment.device })
        }
        break
      }
    }
    if (assigned) {
      assignments.push(assigned)
    } else {
      conflicts.push({ segmentId: req.segmentId, routes: req.routes, reason: '在所有后续正确相位窗口内都无法完成无冲突播报（窗口不足或共享资源被占）' })
    }
  }

  // 每条路线的启用区间 = 其各段分配窗口的交集/并集说明。
  const routeWindows = routeList.map(route => {
    const mine = assignments.filter(a => a.routes.includes(route.id))
    return {
      routeId: route.id,
      validAfter: route.validAfter,
      segments: route.segmentIds,
      enabledIntervals: mine.map(a => ({
        segmentId: a.segmentId, phase: a.phase,
        interval: a.enableInterval, broadcastAt: a.broadcastAt,
        signature: a.signature, device: a.device,
      })),
      feasible: mine.length === route.segments.length,
      earliestAvailableAt: mine.length ? Math.max(...mine.map(a => a.broadcastAt)) : null,
      latestProofAt: mine.length ? Math.max(...mine.map(a => a.acousticWitnessAt)) : null,
    }
  })

  const differences = buildAudibleDifferences(model, assignments, routeList)

  return {
    at,
    assignments,
    conflicts,
    routeWindows,
    audibleDifferences: differences,
    sharedResources: [...occupancy.keys()],
    feasible: conflicts.length === 0 && routeWindows.every(r => r.feasible),
  }
}

// 实际听得见的差异：比较本次计划涉及的不同签名（含被替换的旧签名）。
export function buildAudibleDifferences(model, assignments, routes = []) {
  const sigs = new Map()
  for (const a of assignments) {
    sigs.set(`${a.signature.code}/${a.signature.direction}/${a.signature.zone}`, {
      signature: a.signature, word: model.messages.get(a.signature.code) ?? null,
      segmentId: a.segmentId, device: a.device, firstBroadcastAt: a.broadcastAt,
    })
  }
  // 把已知旧接线签名（被围挡替换的 island-a-market 19/1）也纳入对照。
  for (const segment of model.segments.values()) {
    const key = `${segment.code}/${segment.direction}/${segment.zone}`
    if (!sigs.has(key)) {
      sigs.set(key, { signature: signatureOf(segment), word: segment.word, segmentId: segment.id, device: segment.device, firstBroadcastAt: null, historical: true })
    }
  }
  const list = [...sigs.values()]
  const pairs = []
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      const a = list[i]
      const b = list[j]
      const distinguishable = a.signature.code !== b.signature.code || a.signature.direction !== b.signature.direction
      if (distinguishable) {
        pairs.push({
          a: { code: a.signature.code, direction: a.signature.direction, zone: a.signature.zone, word: a.word, segment: a.segmentId, device: a.device },
          b: { code: b.signature.code, direction: b.signature.direction, zone: b.signature.zone, word: b.word, segment: b.segmentId, device: b.device },
          distinguishable,
          basis: `语音码 ${a.signature.code}≠${b.signature.code} 或方向 ${a.signature.direction}≠${b.signature.direction}；在共用听区${a.signature.zone}可凭词与朝向区分`,
        })
      }
    }
  }
  return pairs
}

// 给报告用：两条路线是否共享同一条提示路径（签名与段完全一致）。
export function sharedPromptPath(routeA, routeB) {
  const setA = new Set(routeA.segmentIds)
  return routeB.segmentIds.filter(id => setA.has(id))
}
