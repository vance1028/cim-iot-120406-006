// 场地域模型：把 site.json / shift.json / schedule.json 组织成可查询的索引，
// 并负责把使用方来件（路线请求）解析成有序的独立过街段。
import { ClockTable } from './clock.mjs'

export function createModel({ site, shift, schedule }) {
  const devices = new Map(site.devices.map(device => [device.id, device]))
  const clock = new ClockTable(site.devices)

  const segments = new Map()
  for (const [segmentId, plan] of Object.entries(schedule.segmentPlan)) {
    segments.set(segmentId, { ...plan, id: segmentId, word: schedule.wordbook?.[plan.code] ?? site.messages[String(plan.code)] ?? plan.word })
  }

  // phase 编号（site.phases 的键是字符串）-> 段
  const phaseToSegment = new Map()
  for (const [phaseKey, segmentId] of Object.entries(site.phases)) {
    phaseToSegment.set(Number(phaseKey), segments.get(segmentId) ?? { id: segmentId, phase: Number(phaseKey) })
  }
  for (const segment of segments.values()) {
    if (!phaseToSegment.has(segment.phase)) phaseToSegment.set(segment.phase, segment)
  }

  const channelsByDevice = new Map()
  for (const segment of segments.values()) {
    if (!channelsByDevice.has(segment.device)) channelsByDevice.set(segment.device, [])
    channelsByDevice.get(segment.device).push(segment)
  }

  const walkEdges = (site.links ?? []).map(([from, to, minSeconds, maxSeconds]) => ({
    from, to, minSeconds, maxSeconds,
  }))
  const connectors = schedule.walkConnectors ?? []

  const messages = new Map()
  for (const [code, text] of Object.entries(site.messages)) messages.set(Number(code), text)
  for (const [code, text] of Object.entries(schedule.wordbook ?? {})) messages.set(Number(code), text)

  const phaseSchedule = [...(schedule.phaseSchedule ?? [])].sort((a, b) => a.start - b.start)
  const obstructionAt = new Map((site.obstructions ?? []).map(o => [o.edge, o]))

  function phaseWindows(phase, { after = -Infinity, releasedOnly = true } = {}) {
    return phaseSchedule.filter(window =>
      window.phase === phase &&
      window.end > after &&
      (!releasedOnly || (window.release === 1 && window.maintenance === 0)))
  }

  function phaseStateAt(t) {
    return phaseSchedule.find(window => t >= window.start && t <= window.end) ?? null
  }

  // 解析一条路线来件为有序段。显式 segments 优先；from/to  journeys 用 links 推断。
  function resolveRoute(request) {
    let segmentIds = [...(request.segments ?? [])]
    if (segmentIds.length === 0 && request.from && request.to) {
      segmentIds = inferJourneySegments(request.from, request.to)
    }
    const resolved = segmentIds.map(id => {
      const segment = segments.get(id)
      if (!segment) throw new Error(`路线 ${request.id} 引用了未知过街段 ${id}`)
      return { ...segment }
    })
    return {
      id: request.id,
      raw: request,
      at: request.at ?? 0,
      validAfter: request.validAfter ?? request.at ?? 0,
      minimumSeconds: request.minimumSeconds ?? null,
      segmentIds,
      segments: resolved,
      walkPlan: buildWalkPlan(resolved, walkEdges, connectors),
    }
  }

  function inferJourneySegments(from, to) {
    // 诊所 -> 安全岛A -> 集市 是原始两段；围挡后到集市的调整路径走 island-b。
    if (from === 'clinic' && to === 'market') return ['clinic-island-a', 'island-a-market']
    if (from === 'clinic' && to === 'island-a') return ['clinic-island-a']
    if (from === 'island-a' && to === 'market') return ['island-a-market']
    if (from === 'island-b' && to === 'market') return ['island-b-market']
    return []
  }

  function buildWalkPlan(resolvedSegments, edges, connectorRows) {
    const legs = []
    for (const segment of resolvedSegments) {
      const edge = edges.find(e => e.from === segment.from && e.to === segment.to)
      legs.push({ kind: 'crossing', segment: segment.id, from: segment.from, to: segment.to,
        minSeconds: edge?.minSeconds ?? null, maxSeconds: edge?.maxSeconds ?? null })
      // 段之间若存在步行转接（如 island-a -> island-b），补一条 connector
      const next = resolvedSegments[resolvedSegments.indexOf(segment) + 1]
      if (next && segment.to !== next.from) {
        const connector = connectorRows.find(c => c.from === segment.to && c.to === next.from)
          ?? edges.find(e => e.from === segment.to && e.to === next.from)
        if (connector) {
          legs.push({ kind: 'connector', from: connector.from, to: connector.to,
            minSeconds: connector.minSeconds, maxSeconds: connector.maxSeconds, connector: true })
        }
      }
    }
    return legs
  }

  return {
    site, shift, schedule, devices, clock, segments, phaseToSegment, channelsByDevice,
    walkEdges, connectors, messages, phaseSchedule, obstructionAt,
    listeningZones: site.listeningZones ?? {},
    audibilityMinimum: site.audibilityMinimum ?? 0,
    oldMuteSeconds: site.oldMuteSeconds ?? schedule.legacySwitchSilentGap ?? [4, 8],
    waitingIsland: site.waitingIsland ?? {},
    phaseClockError: site.phaseClockErrorSeconds ?? clock.error('phase'),
    resolveRoute, phaseWindows, phaseStateAt,
  }
}

export function signatureOf(segment) {
  return { code: segment.code, direction: segment.direction, zone: segment.zone }
}

export function sameSignature(a, b) {
  return !!a && !!b && a.code === b.code && a.direction === b.direction && a.zone === b.zone
}
