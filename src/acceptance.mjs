// 端到端合成验收剧本：
// 1) 在进程内启动四台台架设备（临时端口），服务通过真实 TCP 协议接入；
// 2) 回放 data/shift.json 的原始观测（相位/语音/录音分通道，且逐条 observe 回台架）；
// 3) 受理三条班次来件并做班次证据复核；
// 4) 在班后延续的合成周期里执行：改词/改接点 -> 真实写入回执 -> 静音 -> 待切换槽 ->
//    捕捉指定相位 -> 新机播报 -> 录音见证 -> 断链重连补样 -> 路线确认；
// 5) 产出可被 CLI / HTTP / 测试共用的完整报告与逐项检查结论。
import { startDevice } from '../bench/device.mjs'
import { BenchClient } from '../bench/protocol.mjs'
import { loadMaterials } from './materials.mjs'
import { createModel } from './model.mjs'
import { CrosswalkService, LinkSet } from './service.mjs'
import { checkLegacySilentGap } from './planner.mjs'

export const SCRIPT = {
  liveStartAt: 100,
  phase1BeatAt: 100,
  northPulseAt: 102,
  northHearingAt: 104,
  configDeployAt: 105,
  phase2BeatAt: 111,
  oldBroadcastAt: 120,
  muteAt: 127,
  armAt: 128,
  phase3BeatAt: 130,
  newBroadcastAt: 131,
  firstWitnessAt: 134,
  disconnectAt: 135,
  repeatBroadcastAt: 138,
  backfillAt1: 138,
  backfillAt2: 142,
  reconnectAt: 145,
  verifyAt: 146,
}

export async function runAcceptanceScenario(options = {}) {
  const materials = options.materials ?? await loadMaterials()
  const model = createModel(materials)
  const servers = []
  const links = new LinkSet()
  const ports = {}
  const timeline = []

  for (const device of model.site.devices) {
    const server = await startDevice(device, 0)
    servers.push(server)
    const port = server.address().port
    ports[device.id] = port
    const client = await new BenchClient({ id: device.id, wire: device.wire, port }).connect()
    links.add(client)
  }

  const service = new CrosswalkService({ model, links })
  const s = SCRIPT
  const tick = (deviceId, t) => service.clock.tickAt(deviceId, t)

  try {
    // ---- 阶段 A：班次原始证据回放（相位与录音分开接入，并转发台架 observe）----
    for (const row of model.shift.observations) {
      service.setNow(row.receivedAt)
      const ingested = await service.ingest(row, { forward: true })
      timeline.push({
        step: 'shift-observe', device: row.device, sequence: row.sequence,
        referenceAt: row.referenceAt, receivedAt: row.receivedAt,
        relay: row.relay ?? null, benchAccepted: ingested.benchReceipt?.ok === true,
        benchSequence: ingested.benchReceipt?.sequence ?? null,
      })
    }
    for (const request of model.shift.requests) service.submitRoute(request, { origin: 'shift' })
    const shiftResult = service.reconcileShift(model.shift.requests)

    // ---- 阶段 B：两条新路线并发计划（detour / alternative）----
    service.setNow(s.liveStartAt)
    const concurrentPlan = service.planRoutes(['detour', 'alternative'], { at: s.liveStartAt })

    // 台架静态/当前寄存器读回（证明读路径与两代协议可用）
    const reads = {}
    for (const id of ['north', 'south', 'phase', 'ear']) {
      reads[id] = await service.readDevice(id)
    }

    // 调试员针对新围挡修改播报词（词书覆盖；接点通过写入向量第四项=相位体现）
    service.updateWord(21, '从岛背面去集市（围挡调整线）')

    const emit = async row => {
      service.setNow(row.referenceAt)
      return service.ingest(row, { forward: true })
    }

    // ---- 阶段 C：首半段在后续相位1周期内的正确引导（detour 的 clinic-island-a 腿）----
    await emit({
      device: 'phase', sequence: 5, referenceAt: s.phase1BeatAt, receivedAt: s.phase1BeatAt,
      boot: 1, tick: tick('phase', s.phase1BeatAt), channel: 'beat', values: [1, 1, 8, 0],
    })
    await emit({
      device: 'north', sequence: 2, referenceAt: s.northPulseAt, receivedAt: s.northPulseAt,
      boot: 1, tick: tick('north', s.northPulseAt), channel: 'voice', values: [14, 1, 2, 1],
    })
    service.recordBroadcast({
      device: 'north', code: 14, direction: 1, zone: 2, at: s.northPulseAt,
      durationSeconds: model.schedule.announcementDurationSeconds[14], source: 'legacy-audio-start-pulse', sequence: 2, boot: 1,
    })
    await emit({
      device: 'ear', sequence: 4, referenceAt: s.northHearingAt, receivedAt: s.northHearingAt,
      boot: 1, tick: tick('ear', s.northHearingAt), channel: 'heard', values: [14, 1, 2, 64],
    })

    // ---- 阶段 D：现场台架收到真实新配置并回执（接点 phase2->phase3，词 19->21）----
    const configDeploy = await service.deploy('south', [21, 2, 2, 3], {
      at: s.configDeployAt, kind: 'config',
      label: '围挡调整：接点改相位3、播报词改21（从岛背面去集市）',
      routeIds: ['detour', 'alternative'],
    })

    // ---- 阶段 E：换路前旧方向最后一轮播完（共用扬声器占用至 127）----
    await emit({
      device: 'phase', sequence: 6, referenceAt: s.phase2BeatAt, receivedAt: s.phase2BeatAt,
      boot: 1, tick: tick('phase', s.phase2BeatAt), channel: 'beat', values: [2, 1, 16, 0],
    })
    await emit({
      device: 'south', sequence: 3, referenceAt: s.oldBroadcastAt, receivedAt: s.oldBroadcastAt,
      boot: 1, tick: tick('south', s.oldBroadcastAt), channel: 'voice', values: [19, 1, 2, 2],
    })
    const oldBroadcast = service.recordBroadcast({
      device: 'south', code: 19, direction: 1, zone: 2, at: s.oldBroadcastAt,
      durationSeconds: model.schedule.announcementDurationSeconds[19], source: 'old-active-final-round', sequence: 3, boot: 1,
    })

    // ---- 阶段 F：班组办理一次真实静音（旧播报恰好播完）----
    const muteDeploy = await service.deploy('south', [0, 0, 2, 0], {
      at: s.muteAt, kind: 'mute',
      label: '真实静音：停止旧方向 code19，避免安全岛同位错听',
      routeIds: ['detour', 'alternative'],
    })

    // ---- 阶段 G：新机写入待切换槽并暂持（只等指定相位3被实际捕捉）----
    const armDeploy = await service.deploy('south', [21, 2, 2, 3], {
      at: s.armAt, kind: 'arm',
      label: '待切换槽写入：code21/方向2/区2/触发相位3，暂持下一轮',
      routeIds: ['detour', 'alternative'],
    })

    // ---- 阶段 H：相位3正确放行被台架捕捉，新机才播报实际方向 ----
    await emit({
      device: 'phase', sequence: 7, referenceAt: s.phase3BeatAt, receivedAt: s.phase3BeatAt,
      boot: 1, tick: tick('phase', s.phase3BeatAt), channel: 'beat', values: [3, 1, 20, 0],
    })
    await emit({
      device: 'south', sequence: 4, referenceAt: s.newBroadcastAt, receivedAt: s.newBroadcastAt,
      boot: 1, tick: tick('south', s.newBroadcastAt), channel: 'voice', values: [21, 2, 2, 3],
    })
    const newBroadcast = service.recordBroadcast({
      device: 'south', code: 21, direction: 2, zone: 2, at: s.newBroadcastAt,
      durationSeconds: model.schedule.announcementDurationSeconds[21], source: 'modern-actual-direction-report', sequence: 4, boot: 1,
    })
    await emit({
      device: 'ear', sequence: 5, referenceAt: s.firstWitnessAt, receivedAt: s.firstWitnessAt,
      boot: 1, tick: tick('ear', s.firstWitnessAt), channel: 'heard', values: [21, 2, 2, 70],
    })

    // ---- 阶段 I：录音链路中断后重连，补到缓冲样本（保留原始采样时刻）----
    service.store.noteDisconnect('ear', s.disconnectAt, '靠近按钮的录音端链路中断')
    service.recordBroadcast({
      device: 'south', code: 21, direction: 2, zone: 2, at: s.repeatBroadcastAt,
      durationSeconds: model.schedule.announcementDurationSeconds[21], source: 'phase3-repeat', sequence: 5, boot: 1,
    })
    const backfill = service.noteReconnect('ear', s.reconnectAt, [
      { device: 'ear', sequence: 6, referenceAt: s.backfillAt1, receivedAt: s.reconnectAt, boot: 1, tick: tick('ear', s.backfillAt1), channel: 'heard', values: [21, 2, 2, 67] },
      { device: 'ear', sequence: 7, referenceAt: s.backfillAt2, receivedAt: s.reconnectAt, boot: 1, tick: tick('ear', s.backfillAt2), channel: 'heard', values: [21, 2, 2, 63] },
    ])

    // ---- 阶段 J：按已生效配置复核两条路线 ----
    service.setNow(s.verifyAt)
    const verifyDetour = service.verifyRoute('detour', { at: s.verifyAt, evidenceAfter: s.liveStartAt })
    const verifyAlternative = service.verifyRoute('alternative', { at: s.verifyAt, evidenceAfter: s.liveStartAt })
    for (const [id, verification] of [['detour', verifyDetour], ['alternative', verifyAlternative]]) {
      const entry = service.getRoute(id)
      entry.live = {
        ...(entry.live ?? {}),
        availableAt: s.newBroadcastAt,
        firstAcousticConfirmedAt: s.firstWitnessAt,
        verificationAt: s.verifyAt,
        state: verification.state.state,
        reasons: verification.state.reasons,
      }
    }

    const report = service.acceptanceReport()
    report.scenario = {
      script: SCRIPT,
      ports,
      timeline,
      reads,
      shiftReconciliation: {
        hearingClassifications: shiftResult.hearingClassifications.map(c => ({
          hearingId: c.hearingId, referenceAt: c.referenceAt, signature: c.signature,
          verdict: c.verdict, sourceDevice: c.sourceDevice, reasons: c.reasons,
        })),
        routeStates: shiftResult.routeChains.map(r => ({
          routeId: r.routeId,
          chainOk: r.chains.map(c => ({ segmentId: c.segmentId, ok: c.ok, failedChecks: c.checks.filter(x => !x.ok).map(x => x.name) })),
        })),
      },
      concurrentPlan,
      deployReceipts: {
        config: configDeploy.receipt,
        mute: muteDeploy.receipt,
        arm: armDeploy.receipt,
      },
      switchTiming: {
        oldBroadcastStart: oldBroadcast.startsAt,
        oldBroadcastEndsAt: oldBroadcast.endsAt,
        muteAt: s.muteAt,
        drainSatisfied: s.muteAt >= oldBroadcast.endsAt - 1e-9,
        armAt: s.armAt,
        phase3CapturedAt: s.phase3BeatAt,
        newBroadcastAt: newBroadcast.startsAt,
        phaseGateSatisfied: newBroadcast.startsAt >= s.phase3BeatAt,
        witnessAt: s.firstWitnessAt,
        legacyGapPolicyExample: {
          acceptedGap5: checkLegacySilentGap(model, 5),
          rejectedGap10: checkLegacySilentGap(model, 10),
        },
      },
      backfill: {
        reconnectAt: backfill.reconnectAt,
        rows: backfill.rows.map(r => ({ sequence: r.sequence, referenceAt: r.referenceAt, receivedAt: r.receivedAt, values: r.values })),
      },
      liveVerify: {
        detour: summarizeVerification(verifyDetour),
        alternative: summarizeVerification(verifyAlternative),
      },
    }
    report.checks = evaluateReport(report, model)
    return report
  } finally {
    await links.closeAll()
    for (const server of servers) {
      await new Promise(resolve => server.close(resolve))
    }
  }
}

function summarizeVerification(verification) {
  return {
    routeId: verification.routeId,
    state: verification.state.state,
    reasons: verification.state.reasons,
    chains: verification.chains.map(c => ({
      segmentId: c.segmentId, ok: c.ok,
      promptAvailableAt: c.promptAvailableAt, acousticConfirmedAt: c.acousticConfirmedAt,
      failedChecks: c.checks.filter(x => !x.ok).map(x => ({ name: x.name, detail: x.detail })),
    })),
  }
}

// 把报告转成一组可判定的验收检查（CLI 退出码与测试共用）。
export function evaluateReport(report, model = null) {
  const checks = []
  const add = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail })

  // 1) 时钟模型：每条班次记录的 tick 都等于 (referenceAt + offset) mod 65536
  if (model) {
    let allTickOk = true
    const bad = []
    for (const row of model.shift.observations) {
      const expected = model.clock.tickAt(row.device, row.referenceAt)
      if (expected !== row.tick) { allTickOk = false; bad.push(`${row.device}#${row.sequence}`) }
    }
    add('clock-tick-mapping', allTickOk, allTickOk ? '11 条班次记录的设备 tick 均与 clockOffset 模型精确一致' : `不一致：${bad.join(',')}`)
  }

  const cls = report.hearingClassifications ?? []
  const byKey = (ref, seq) => cls.find(c => c.referenceAt === ref && c.sequence === seq)
  const ear1 = byKey(11, 1)
  const ear2 = byKey(51, 2)
  const ear3 = byKey(73, 3)
  add('shift-ear-11-valid', ear1?.verdict === 'valid' && ear1?.sourceDevice === 'north',
    `t=11 code14 录音判定 ${ear1?.verdict}/${ear1?.sourceDevice}`)
  add('shift-ear-51-residual', ear2?.verdict === 'residual',
    `t=51 code19 越相录音判定 ${ear2?.verdict}（应为上轮余声）`)
  add('shift-ear-73-valid', ear3?.verdict === 'valid' && ear3?.sourceDevice === 'south',
    `t=73 code21 录音判定 ${ear3?.verdict}/${ear3?.sourceDevice}`)

  const routes = new Map((report.routes ?? []).map(r => [r.id, r]))
  const detour = routes.get('detour')
  const alternative = routes.get('alternative')
  const initial = routes.get('initial-cross')
  add('route-detour-confirmed-live', detour?.state === 'confirmed' && detour?.fieldCheckRequired === false,
    `detour 状态=${detour?.state} fieldCheck=${detour?.fieldCheckRequired}`)
  add('route-alternative-confirmed-live', alternative?.state === 'confirmed' && alternative?.fieldCheckRequired === false,
    `alternative 状态=${alternative?.state}`)
  add('route-initial-field-check', initial?.fieldCheckRequired === true,
    `initial-cross 需现场核对=${initial?.fieldCheckRequired}；原因 ${(initial?.fieldCheckReasons ?? []).length} 条`)
  add('initial-reasons-cover-closure-and-stale',
    JSON.stringify(initial?.fieldCheckReasons ?? []).includes('island-a-market') &&
    (initial?.fieldCheckReasons ?? []).some(r => r.includes('residual') || r.includes('余声') || r.includes('可能仍在生效')),
    '现场核对原因覆盖封闭段与旧侧余声/未回执终端')

  add('detour-available-times', detour?.availableAt === 134 && detour?.promptAvailableAt === 131,
    `detour availableAt=${detour?.availableAt} promptAvailableAt=${detour?.promptAvailableAt}（期望 134/131）`)
  add('alternative-available-times', alternative?.availableAt === 134 && alternative?.promptAvailableAt === 131,
    `alternative availableAt=${alternative?.availableAt} promptAvailableAt=${alternative?.promptAvailableAt}`)

  // 部署回执
  const deploys = report.deployments ?? []
  const southDeploys = deploys.filter(d => d.device === 'south')
  add('deploy-receipts-ok', southDeploys.length === 3 && southDeploys.every(d => d.ok),
    `south 写入回执 ${southDeploys.length} 条全部 ok：${southDeploys.map(d => `${d.kind}@${d.at} seq${d.receipt?.sequence}`).join('；')}`)
  const configReceipt = report.scenario?.deployReceipts?.config
  add('deploy-echoes-new-config', Array.isArray(configReceipt?.values) && configReceipt.values.join(',') === '21,2,2,3',
    `配置写入回包回显 [${configReceipt?.values?.join(',')}]`)
  const muteReceipt = report.scenario?.deployReceipts?.mute
  add('mute-receipt-echoes-silence', Array.isArray(muteReceipt?.values) && muteReceipt.values[0] === 0,
    `静音写入回包 code=${muteReceipt?.values?.[0]}`)

  // 剧本中所有转发到台架的 observe 都被受理
  const timeline = report.scenario?.timeline ?? []
  const failedForward = timeline.filter(t => t.benchAccepted === false)
  add('shift-rows-accepted-by-bench', timeline.length > 0 && failedForward.length === 0,
    `转发台架记录 ${timeline.length} 条，拒绝 ${failedForward.length} 条`)

  // 切换时序约束
  const st = report.scenario?.switchTiming
  add('switch-drain-before-mute', st?.drainSatisfied === true, '旧方向播报 120+7=127 播完，静音命令在 t=127')
  add('switch-phase-gate', st?.phaseGateSatisfied === true, '新机在 t=130 捕捉相位3后，t=131 才播报')
  add('legacy-gap-policy', st?.legacyGapPolicyExample?.acceptedGap5?.ok === true && st?.legacyGapPolicyExample?.rejectedGap10?.ok === false,
    '旧机无声间隔 4–8s 判定：5s 受理、10s 越界')

  // 并发计划
  const plan = report.scenario?.concurrentPlan
  const sharedAssign = plan?.assignments?.find(a => a.segmentId === 'island-b-market')
  add('concurrent-plan-feasible', plan?.feasible === true, `并发计划 feasible=${plan?.feasible}，分配 ${plan?.assignments?.length} 段`)
  add('concurrent-shared-path-once', sharedAssign && sharedAssign.broadcastAt === 131 &&
    sharedAssign.routes.includes('detour') && sharedAssign.routes.includes('alternative'),
    '两条路线共享 island-b-market 同一条提示路径，只安排一次 t=131 播报并同时映射两条路线')
  const diffPair = plan?.audibleDifferences?.find(p =>
    p.a.code === 19 && p.b.code === 21 || p.a.code === 21 && p.b.code === 19)
  add('audible-difference-19-vs-21', Boolean(diffPair?.distinguishable),
    '新旧方向可听差异：19/方向1“往集市” vs 21/方向2“从岛背面去集市”')

  // 重连补样证明范围
  const bf = detour?.backfillProof
  add('backfill-proof-range', bf?.count === 2 && JSON.stringify(bf.provableRange) === JSON.stringify([135, 145]),
    `补样 ${bf?.count} 条，采样区间 ${JSON.stringify(bf?.samplingReferenceRange)}，可证明范围 ${JSON.stringify(bf?.provableRange)}`)
  const relay = initial?.relayArtifacts?.find(r => r.device === 'north' && r.originalReferenceAt === 6)
  add('relay-replay-proves-original-window-only', Boolean(relay?.duplicateIdentity) && JSON.stringify(relay?.provableRange) === JSON.stringify([4, 8]),
    `north relay 行是 seq1 重放，只能证明原采样窗口 ${JSON.stringify(relay?.provableRange)}，登记时刻 ${relay?.registeredAt} 仅证明链路`)

  // 终端台账
  const detourTerminals = detour?.terminalsPossiblyActive ?? []
  add('detour-terminals-receipted-or-proven', detourTerminals.length === 2 &&
    detourTerminals.every(t => !t.mayStillBeActive),
    `detour 终端 ${detourTerminals.map(t => `${t.device}:${t.mayStillBeActive ? '可能在效' : '已回执/已证明'}`).join('，')}`)
  const initialSouth = initial?.terminalsPossiblyActive?.find(t => t.device === 'south' && t.segment === 'island-a-market')
  add('initial-old-south-flagged', initialSouth?.mayStillBeActive === true,
    'initial-cross 的旧 island-a-market/south 侧无停止回执且无本轮有效录音，标记可能仍在生效')

  const failed = checks.filter(c => !c.ok)
  return { ok: failed.length === 0, checks, failedCount: failed.length }
}
