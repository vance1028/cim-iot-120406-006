// 验收复核核心：
// 1) 用设备表时钟误差把录音样本与相位节拍、提示器脉冲/槽位回报对齐；
// 2) 把一段录音判定为 valid（与真正有效相位一致的本路提示）/ adjacent（旁边提示器串入共用听区）
//    / residual（上轮余声或旧机未停）/ unexplained；
// 3) 为每条独立过街段组装“相位-配置-脉冲-录音”证据链。
import { sameSignature, signatureOf } from './model.mjs'

export function signatureOfRow(values) {
  return { code: values[0], direction: values[1], zone: values[2] }
}

function nearest(items, t, score) {
  let best = null
  let bestScore = Infinity
  for (const item of items) {
    const s = score(item)
    if (s < bestScore) { bestScore = s; best = item }
  }
  return best
}

// 找到与录音时间对齐的音频开始脉冲（显式播报区间 或 旧机 played=1 的 voice 回报）。
export function findPulseMatches(store, clock, hearing) {
  const sig = signatureOfRow(hearing.values)
  const matches = []
  for (const b of store.broadcasts) {
    if (!sameSignature(sig, { code: b.code, direction: b.direction, zone: b.zone })) continue
    const delta = Math.abs(b.at - hearing.referenceAt)
    const tolerance = clock.error(b.device) + clock.error('ear')
    if (delta <= tolerance + 1e-9) {
      matches.push({ kind: 'broadcast', id: b.id, device: b.device, at: b.at, delta, tolerance,
        endsAt: b.endsAt, source: b.source })
    }
  }
  for (const report of store.voiceReports) {
    const device = store.model.devices.get(report.device)
    if (!device || device.wire !== 'legacy') continue
    if (report.values[3] !== 1) continue // 旧机第四项=是否已播：1 表示音频开始脉冲
    if (!sameSignature(sig, signatureOfRow(report.values))) continue
    const delta = Math.abs(report.referenceAt - hearing.referenceAt)
    const tolerance = clock.error(report.device) + clock.error('ear')
    if (delta <= tolerance + 1e-9) {
      matches.push({ kind: 'legacy-pulse-report', id: report.id, device: report.device,
        sequence: report.sequence, boot: report.boot, at: report.referenceAt, delta, tolerance })
    }
  }
  return matches.sort((a, b) => a.delta - b.delta)
}

// 与录音签名一致的语音槽位回报（配置/实际方向回报），按时间排列。
export function findConfigMatches(store, hearing) {
  const sig = signatureOfRow(hearing.values)
  return store.voiceReports
    .filter(r => sameSignature(sig, signatureOfRow(r.values)))
    .map(r => ({ id: r.id, device: r.device, sequence: r.sequence, boot: r.boot,
      referenceAt: r.referenceAt, receivedAt: r.receivedAt, tick: r.tick,
      flagOrTrigger: r.values[3], relay: r.isRelay, duplicateIdentity: r.duplicateIdentity }))
    .sort((a, b) => a.referenceAt - b.referenceAt)
}

// 找到与指定时刻相容的已放行相位节拍（可按相位过滤）。
// 节拍第三项是“剩余秒”，因此节拍证明的是参考轴上的放行区间 [refAt, refAt+remaining]；
// 区间边界再计入两端时钟误差。对瞬时事件（脉冲/录音）也额外给出与节拍标记时刻的 Δ 与误差和。
export function findPhaseBeatsAt(store, clock, t, { phase = null, otherDevice = 'ear' } = {}) {
  const candidates = store.phaseBeats.filter(b =>
    b.values[1] === 1 && b.values[3] === 0 && (phase == null || b.values[0] === phase))
  const matches = []
  for (const beat of candidates) {
    const within = clock.withinBeatWindow(beat, t, otherDevice)
    const delta = Math.abs(beat.referenceAt - t)
    const tolerance = clock.error(beat.device) + clock.error(otherDevice)
    const instantAligned = delta <= tolerance + 1e-9
    if (within) {
      matches.push({ id: beat.id, phase: beat.values[0], at: beat.referenceAt,
        remaining: beat.values[2], delta, tolerance, instantAligned,
        matchBy: instantAligned ? 'interval+instant' : 'interval' })
    }
  }
  return matches.sort((a, b) => {
    // 优先瞬时对齐，其次距离节拍标记更近
    if (a.instantAligned !== b.instantAligned) return a.instantAligned ? -1 : 1
    return a.delta - b.delta
  })
}

// 录音时刻对应的、已放行的相位节拍证明（beat 剩余秒给出放行区间右端）。
export function findPhaseProofForHearing(store, clock, hearing) {
  return findPhaseBeatsAt(store, clock, hearing.referenceAt, { phase: null, otherDevice: hearing.device })
}

// 全局判定一条录音的来源类别。expectedSegmentId 用于验收某条路线时给出期望签名。
export function classifyHearing(store, model, clock, hearing, { expectedSegmentId = null } = {}) {
  const sig = signatureOfRow(hearing.values)
  const reasons = []
  const pulseMatches = findPulseMatches(store, clock, hearing)
  const configMatches = findConfigMatches(store, hearing)
  const phaseMatches = findPhaseProofForHearing(store, clock, hearing)
  const strengthOk = hearing.values[3] >= model.audibilityMinimum

  // 录音时刻合成时刻表所处相位（可能是维护/红灯/间隙）
  const stateAt = model.phaseStateAt(hearing.referenceAt)
  const phaseBeatAt = nearest(store.phaseBeats, hearing.referenceAt,
    b => Math.abs(b.referenceAt - hearing.referenceAt))
  const activeSegment = stateAt ? model.segments.get(
    model.phaseToSegment.get(stateAt.phase)?.id ?? model.phaseToSegment.get(stateAt.phase)) : null
  const expectedSegment = expectedSegmentId ? model.segments.get(expectedSegmentId) : activeSegment

  let verdict = 'unexplained'
  let sourceDevice = null
  let matchedSegmentId = null

  const signatureOfExpected = expectedSegment ? signatureOf(expectedSegment) : null
  const signatureMatchesExpected = signatureOfExpected && sameSignature(sig, signatureOfExpected)
  const phaseReleasesAt = stateAt && stateAt.release === 1 && stateAt.maintenance === 0
  const phaseBeatReleases = phaseMatches.length > 0

  if (signatureMatchesExpected && (phaseReleasesAt || phaseBeatReleases)) {
    // 本路提示：签名与“当时真正放行相位”对应的段一致，且有相位对齐证据。
    const hasPulse = pulseMatches.length > 0
    const hasConfigChain = configMatches.some(c => c.referenceAt <= hearing.referenceAt + 1)
    if (hasPulse || hasConfigChain) {
      verdict = 'valid'
      sourceDevice = expectedSegment.device
      matchedSegmentId = expectedSegment.id
      reasons.push(`录音签名 ${sig.code}/${sig.direction}/区${sig.zone} 与有效相位 ${expectedSegment.phase} 对应段 ${expectedSegment.id} 的提示一致`)
      if (phaseMatches[0]) reasons.push(`与相位节拍 t=${phaseMatches[0].at}（相位${phaseMatches[0].phase}）时钟对齐，Δ=${phaseMatches[0].delta}≤误差和${phaseMatches[0].tolerance}`)
      else if (stateAt) reasons.push(`落在合成相位表放行窗口 ${stateAt.start}–${stateAt.end}（相位${stateAt.phase}）内`)
      if (pulseMatches[0]) reasons.push(`对齐到 ${pulseMatches[0].device} 音频开始脉冲 t=${pulseMatches[0].at}，Δ=${pulseMatches[0].delta}≤${pulseMatches[0].tolerance}`)
      if (hasConfigChain && !hasPulse) reasons.push('无独立脉冲回报，但槽位配置回报先于录音且相位链完整（新机“捕捉相位后播报”）')
      if (!strengthOk) reasons.push(`声强 ${hearing.values[3]} 低于可听下限 ${model.audibilityMinimum}（仅作弱证据）`)
    }
  }

  if (verdict !== 'valid') {
    // 旁边提示器：存在与录音时钟对齐、但来自另一台扬声器的实时脉冲。
    const liveOther = pulseMatches.find(m => m.device !== (expectedSegment?.device ?? null)) ?? pulseMatches[0]
    if (liveOther && pulseMatches.length > 0) {
      verdict = 'adjacent'
      sourceDevice = liveOther.device
      reasons.push(`录音与 ${liveOther.device} 的实时音频脉冲对齐（t=${liveOther.at}，Δ=${liveOther.delta}≤${liveOther.tolerance}），该扬声器覆盖共用听区 ${sig.zone}`)
      if (expectedSegment && !sameSignature(sig, signatureOf(expectedSegment))) {
        reasons.push(`但当时有效相位 ${expectedSegment.phase} 要求 ${expectedSegment.code}/${expectedSegment.direction}，录音方向/词码不一致 → 共用安全岛位置串音/听错风险`)
      }
    } else {
      // 上轮余声：签名能在历史接线中找到（被替换的旧段/旧配置），但当前没有对齐的实时脉冲与放行相位。
      const knownChannel = [...model.segments.values()].find(seg => sameSignature(sig, signatureOf(seg)))
      if (knownChannel) {
        verdict = 'residual'
        sourceDevice = knownChannel.device
        matchedSegmentId = knownChannel.id
        const oldWindow = model.phaseWindows(knownChannel.phase, { releasedOnly: false })
          .find(w => hearing.referenceAt >= w.start - clock.error('phase') && hearing.referenceAt <= w.end + clock.error('phase') + clock.error('ear'))
        reasons.push(`录音签名对应已被换路取代的 ${knownChannel.id}（码${knownChannel.code}/方向${knownChannel.direction}，相位${knownChannel.phase}）`)
        if (oldWindow) {
          reasons.push(`录音时刻 t=${hearing.referenceAt} 已超出该相位放行窗口 ${oldWindow.start}–${oldWindow.end}（计入时钟误差），不能作为本轮有效提示`)
        } else {
          reasons.push(`录音时刻 t=${hearing.referenceAt} 与该相位任何节拍都不对齐，缺少本轮音频开始脉冲`)
        }
        const staleConfig = configMatches.filter(c => c.referenceAt < hearing.referenceAt - 5)
        if (staleConfig.length) reasons.push(`最近的旧槽位回报在 t=${staleConfig[staleConfig.length - 1].referenceAt}（${staleConfig[staleConfig.length - 1].device} seq${staleConfig[staleConfig.length - 1].sequence}）；旧侧若未收到停止回执可能继续原提示`)
      } else {
        verdict = 'unexplained'
        reasons.push('录音签名不在已知接线/词表中，且无对齐脉冲或相位证据')
      }
    }
  }

  return {
    hearingId: hearing.id,
    device: hearing.device,
    sequence: hearing.sequence,
    boot: hearing.boot,
    referenceAt: hearing.referenceAt,
    receivedAt: hearing.receivedAt,
    tick: hearing.tick,
    signature: sig,
    strength: hearing.values[3],
    strengthOk,
    verdict,
    sourceDevice,
    matchedSegmentId,
    duplicateIdentity: hearing.duplicateIdentity,
    isRelay: hearing.isRelay,
    backfilled: hearing.backfilled,
    pulseMatches,
    configMatches,
    phaseMatches,
    phaseStateAt: stateAt ? { phase: stateAt.phase, release: stateAt.release, maintenance: stateAt.maintenance, start: stateAt.start, end: stateAt.end } : null,
    reasons,
  }
}

// 为一条段组装证据链。afterAt 用于“路线标记可用之后的下一次正确相位”约束。
export function verifySegmentChain(store, model, clock, segmentId, { afterAt = 0, now = Infinity } = {}) {
  const segment = model.segments.get(segmentId)
  if (!segment) throw new Error(`未知段 ${segmentId}`)
  const checks = []
  const clockChecks = []

  // 1) 相位证据：存在该相位的放行节拍（release=1, maintenance=0），且节拍证明的
  //    放行区间覆盖 afterAt（标记/请求时刻）或其之后的证据时段。
  const phaseCandidates = store.phaseBeats
    .filter(b => b.values[0] === segment.phase && b.values[1] === 1 && b.values[3] === 0)
    .map(b => ({ beat: b, provenEnd: b.referenceAt + b.values[2] }))
    .filter(({ beat, provenEnd }) => provenEnd >= afterAt - 1e-9)
    .sort((a, b) => a.beat.referenceAt - b.beat.referenceAt)
  const phaseBeat = phaseCandidates[0]?.beat ?? null
  if (phaseBeat) {
    checks.push({ name: 'phase-captured', ok: true, detail: `相位${segment.phase}放行节拍 t=${phaseBeat.referenceAt}（余${phaseBeat.values[2]}s，证明放行至 ~${phaseBeat.referenceAt + phaseBeat.values[2]}s；seq${phaseBeat.sequence}/boot${phaseBeat.boot}）` })
  } else {
    checks.push({ name: 'phase-captured', ok: false, detail: `afterAt=${afterAt} 之后/覆盖该时刻的相位${segment.phase}放行节拍不存在` })
  }

  // 2) 配置证据：服务部署回执 或 设备 voice 回报中存在匹配签名且接点相位正确的槽位。
  const configReports = store.voiceReports
    .filter(r => r.device === segment.device &&
      r.values[0] === segment.code && r.values[1] === segment.direction && r.values[2] === segment.zone)
    .sort((a, b) => a.referenceAt - b.referenceAt)
  const contactOk = segment.wire === 'modern'
    ? configReports.some(r => r.values[3] === segment.phase)
    : true
  const configReport = configReports.find(r => (segment.wire === 'modern' ? r.values[3] === segment.phase : true)) ?? configReports[0] ?? null
  if (configReport) {
    checks.push({
      name: 'config-slot', ok: contactOk,
      detail: `${segment.device} 槽位回报 ${configReport.id} t=${configReport.referenceAt} 值=[${configReport.values.join(',')}]` +
        (segment.wire === 'modern' ? `，等待触发相位=${configReport.values[3]}（要求${segment.phase}）` : '（旧机唯一生效槽）'),
    })
  } else {
    checks.push({ name: 'config-slot', ok: false, detail: `${segment.device} 没有匹配 ${segment.code}/${segment.direction}/区${segment.zone} 的槽位或部署回执` })
  }

  // 3) 脉冲证据（旧机必须有音频开始脉冲；新机可用实际播报区间或录音链佐证）。
  const pulses = store.broadcasts
    .filter(b => b.device === segment.device && sameSignature(signatureOf(segment), { code: b.code, direction: b.direction, zone: b.zone }) && b.at >= afterAt)
    .sort((a, b) => a.at - b.at)
  const legacyPulses = store.voiceReports
    .filter(r => r.device === segment.device && model.devices.get(r.device)?.wire === 'legacy' &&
      r.values[3] === 1 && sameSignature(signatureOf(segment), signatureOfRow(r.values)) && r.referenceAt >= afterAt)
    .sort((a, b) => a.referenceAt - b.referenceAt)
  const pulse = pulses[0] ?? legacyPulses[0] ?? null
  if (pulse) {
    const at = pulse.at ?? pulse.referenceAt
    checks.push({ name: 'audio-start-pulse', ok: true, detail: `${segment.device} 音频开始脉冲 t=${at}` })
    const alignedBeats = findPhaseBeatsAt(store, clock, at, { phase: segment.phase, otherDevice: segment.device })
    if (alignedBeats.length > 0) {
      const match = alignedBeats[0]
      const basis = match.matchBy === 'interval+instant'
        ? `瞬时对齐 Δ=${match.delta}≤误差和${match.tolerance}`
        : `落在节拍证明放行区间内（节拍 t=${match.at} 余${match.remaining}s，事件 Δ=${match.delta}，边界含时钟误差）`
      clockChecks.push({ name: 'pulse-vs-phase-clock', ok: true, detail: `脉冲 t=${at} 与相位${segment.phase}节拍 t=${match.at} 相容：${basis}` })
    } else {
      const delta = phaseBeat ? Math.abs(at - phaseBeat.referenceAt) : null
      const tol = clock.error(segment.device) + clock.error('phase')
      clockChecks.push({ name: 'pulse-vs-phase-clock', ok: false, detail: `脉冲 t=${at} 与相位${segment.phase}的任何放行节拍区间都不相容（最近节拍 t=${phaseBeat?.referenceAt ?? '无'}，Δ=${delta}，容差${tol}）` })
      checks.push({ name: 'pulse-phase-alignment', ok: false, detail: `脉冲与指定相位时钟不对齐：t=${at} 附近无相位${segment.phase}放行区间` })
    }
  } else if (segment.wire === 'legacy') {
    checks.push({ name: 'audio-start-pulse', ok: false, detail: '旧提示器缺少采样周期内的音频开始脉冲（第四项=1）' })
  } else {
    checks.push({ name: 'audio-start-pulse', ok: true, detail: '新机未另报脉冲；以“捕捉相位后实际方向回报+录音链”佐证' })
  }

  // 4) 录音证据：在 afterAt 之后、与相位/脉冲时钟对齐的可听样本，且判定为 valid。
  const hearingVerdicts = store.hearings
    .filter(h => h.values[0] === segment.code && h.values[1] === segment.direction && h.values[2] === segment.zone && h.referenceAt >= afterAt - 1)
    .map(h => classifyHearing(store, model, clock, h, { expectedSegmentId: segmentId }))
    .sort((a, b) => a.referenceAt - b.referenceAt)
  const validHearing = hearingVerdicts.find(v => v.verdict === 'valid' && v.strengthOk) ?? hearingVerdicts.find(v => v.verdict === 'valid') ?? null
  if (validHearing) {
    checks.push({ name: 'acoustic-witness', ok: true, detail: `录音 ${validHearing.hearingId} t=${validHearing.referenceAt} 听见 ${segment.code}/${segment.direction}/区${segment.zone} 声强${validHearing.strength}，判定 valid` })
    clockChecks.push({ name: 'ear-vs-phase-clock', ok: validHearing.phaseMatches.length > 0 || Boolean(validHearing.phaseStateAt),
      detail: `录音与相位时钟对齐匹配 ${validHearing.phaseMatches.length} 条` })
  } else {
    const hadSamples = hearingVerdicts.length > 0
    checks.push({
      name: 'acoustic-witness', ok: false,
      detail: hadSamples
        ? `有同签名录音但无一判定 valid：${hearingVerdicts.map(v => `${v.hearingId}@${v.referenceAt}:${v.verdict}`).join('；')}`
        : `afterAt=${afterAt} 之后没有匹配签名的环境录音（录音端只在靠近按钮时收到音频）`,
    })
  }

  // 围挡封闭的段不可作为可用路线。
  const obstruction = model.obstructionAt.get(segment.id)
  if (obstruction) {
    checks.push({ name: 'segment-open', ok: false, detail: `段 ${segment.id} 自 t=${obstruction.at} 起因${obstruction.reason ?? '围挡'}封闭（${obstruction.state}）` })
  } else {
    checks.push({ name: 'segment-open', ok: true, detail: '段无封闭记录' })
  }

  const ok = checks.every(c => c.ok)
  const firstProofAt = [phaseBeat?.referenceAt, configReport?.referenceAt, pulse ? (pulse.at ?? pulse.referenceAt) : null, validHearing?.referenceAt]
    .filter(t => Number.isFinite(t)).sort((a, b) => a - b)[0] ?? null
  const acousticAt = validHearing?.referenceAt ?? null
  return {
    segmentId,
    phase: segment.phase,
    device: segment.device,
    signature: signatureOf(segment),
    ok,
    checks,
    clockChecks,
    phaseBeat: phaseBeat ? { id: phaseBeat.id, referenceAt: phaseBeat.referenceAt, sequence: phaseBeat.sequence, boot: phaseBeat.boot } : null,
    configReport: configReport ? { id: configReport.id, referenceAt: configReport.referenceAt, sequence: configReport.sequence, values: configReport.values } : null,
    pulse: pulse ? { at: pulse.at ?? pulse.referenceAt, id: pulse.id ?? `${pulse.device}/${pulse.sequence}` } : null,
    validHearing: validHearing ? { id: validHearing.hearingId, referenceAt: validHearing.referenceAt, strength: validHearing.strength } : null,
    hearingVerdicts,
    proofStartedAt: firstProofAt,
    promptAvailableAt: pulse ? (pulse.at ?? pulse.referenceAt) : (phaseBeat?.referenceAt ?? null),
    acousticConfirmedAt: acousticAt,
    obstruction: obstruction ?? null,
  }
}

// 对班次文件做一次性复核：每条录音的来源判定 + 每个使用方来件路线的证据链。
export function reconcileShiftEvidence(model, clock, store, requests) {
  const hearingClassifications = store.hearings.map(h => classifyHearing(store, model, clock, h))
  const routeChains = requests.map(request => {
    const route = model.resolveRoute(request)
    const chains = route.segments.map(segment => verifySegmentChain(store, model, clock, segment.id, { afterAt: route.validAfter }))
    return { routeId: route.id, validAfter: route.validAfter, chains }
  })
  return { hearingClassifications, routeChains }
}
