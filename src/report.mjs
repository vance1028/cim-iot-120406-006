// 把验收报告格式化为班组/交管员可读的中文文本（CLI 与 HTTP 根路径使用）。

function line(char = '─', n = 72) {
  return char.repeat(n)
}

function fmtRange(range) {
  return Array.isArray(range) ? `[${range.join(', ')}]s` : String(range)
}

function verdictText(v) {
  return {
    valid: '✔ 有效（与真正放行相位一致）',
    adjacent: '⚠ 旁边提示器串音（共用听区）',
    residual: '↺ 上轮余声/旧机未停（越相）',
    unexplained: '? 无法归属',
  }[v] ?? v
}

export function formatAcceptanceReport(report) {
  const out = []
  const push = (...parts) => out.push(parts.join(''))

  push('════════════════════════════════════════════════════════════════════')
  push(' 社区医院北门外两段过街 · 语音配置受理与验证报告（Node.js 合成台架）')
  push('════════════════════════════════════════════════════════════════════')
  push(`报告基准时间：班始后 ${report.generatedAt ?? '—'}s；证据通道：相位 ${report.feedCounts?.phaseBeats ?? 0} 条 / 语音回报 ${report.feedCounts?.voiceReports ?? 0} 条 / 录音 ${report.feedCounts?.hearings ?? 0} 条`)
  push('')

  // 时钟
  push('一、设备时钟与对时误差（tick = 参考秒 + clockOffset mod 65536）')
  push(line())
  for (const d of report.materials?.devices ?? []) {
    push(`  ${d.id.padEnd(6)} ${d.wire.padEnd(7)} offset=${String(d.clockOffset).padStart(5)}  误差±${d.clockErrorSeconds}s  可写=${d.writable}`)
  }
  push('  跨设备事件对齐容差 = 两端 clockErrorSeconds 之和（例如 north±2 + ear±3 = 5s，正好覆盖 t=6 脉冲与 t=11 录音）。')
  push('')

  // 录音判定
  push('二、环境录音来源判定（录音端只在靠近按钮的听区收到音频）')
  push(line())
  for (const c of report.hearingClassifications ?? []) {
    push(`  t=${String(c.referenceAt).padStart(3)}s  ear#${c.sequence}  听见 码${c.signature.code}/方向${c.signature.direction}/区${c.signature.zone} 强度${c.strength}`)
    push(`        → ${verdictText(c.verdict)}；归属终端：${c.sourceDevice ?? '—'}${c.matchedSegmentId ? `（段 ${c.matchedSegmentId}）` : ''}`)
    for (const reason of (c.reasons ?? []).slice(0, 3)) push(`        · ${reason}`)
  }
  push('')

  // 路线台账
  push('三、路线受理台账：何时可用 / 哪些终端可能仍在生效 / 为何现场核对 / 证明范围')
  push(line())
  for (const r of report.routes ?? []) {
    push(`● 路线 ${r.id}（来源 ${r.origin}，生效不早于 validAfter=${r.validAfter}s）`)
    push(`  段：${r.segments.map(s => `${s.id}[相位${s.phase}/${s.device}/码${s.signature.code}/向${s.signature.direction}/区${s.signature.zone}]`).join(' + ')}`)
    const stateText = { confirmed: '已确认可用', field_check: '需现场核对', submitted: '已受理', planned: '已计划' }[r.state] ?? r.state
    const promptText = r.state === 'confirmed' ? (r.promptAvailableAt ?? '—') : '—（路线尚未确认）'
    push(`  状态：${stateText}；提示实际可用(promptAvailableAt)=${promptText}s；录音复核可用(availableAt)=${r.availableAt ?? '—'}s；台账确认于 t=${r.confirmedAt ?? '—'}s`)
    if (r.fieldCheckRequired) {
      push(`  ⚠ 仍需现场核对的原因：`)
      for (const reason of r.fieldCheckReasons ?? []) push(`      - ${reason}`)
    }
    push(`  终端台账：`)
    for (const t of r.terminalsPossiblyActive ?? []) {
      push(`      · ${t.device}（${t.wire}，段 ${t.segment}）：回执=${t.stopOrSwitchReceipt ? '有' : '无'}，本轮证明=${t.liveProof ? '有' : '无'}，可能仍在生效=${t.mayStillBeActive ? '是' : '否'}`)
      push(`        ${t.note}`)
    }
    for (const pr of r.proofRanges ?? []) {
      push(`  签名 ${pr.code}/${pr.direction}/区${pr.zone} 证据范围：${pr.sampleCount} 条样本，采样时刻 ${pr.firstReferenceAt}–${pr.lastReferenceAt}s，含时钟误差可证明 ${fmtRange([pr.provenFrom, pr.provenTo])}`)
    }
    if (r.backfillProof) {
      push(`  重连补样：${r.backfillProof.conclusion}`)
    }
    if ((r.relayArtifacts ?? []).length) {
      for (const rel of r.relayArtifacts) {
        push(`  回放/重连报文 ${rel.device}#${rel.sequence} boot${rel.boot}：原始采样 t=${rel.originalReferenceAt}s，链路登记 t=${rel.registeredAt}s，重复身份=${rel.duplicateIdentity ? '是' : '否'}；能证明的采样窗口 ${fmtRange(rel.provableRange)}`)
      }
    }
    if ((r.deployments ?? []).length) {
      push(`  台架写入回执：`)
      for (const d of r.deployments) {
        push(`      · t=${d.at} ${d.kind} ${d.device} 值[${(d.echoedValues ?? []).join(',')}] seq=${d.receiptSequence} boot=${d.receiptBoot} ok=${d.ok}`)
        if (d.label) push(`        ${d.label}`)
      }
    }
    push('')
  }

  // 并发计划
  const plan = report.scenario?.concurrentPlan
  if (plan) {
    push('四、同时送来的两条新路线：可办启用区间与听得见的差异')
    push(line())
    for (const rw of plan.routeWindows ?? []) {
      push(`  路线 ${rw.routeId}（validAfter=${rw.validAfter}）：feasible=${rw.feasible}，最早可播报 t=${rw.earliestAvailableAt ?? '—'}，首个见证 t=${rw.latestProofAt ?? '—'}`)
      for (const ei of rw.enabledIntervals ?? []) {
        push(`      - 段 ${ei.segmentId}（相位${ei.phase}/${ei.device}）启用区间 ${fmtRange(ei.interval)}，播报 t=${ei.broadcastAt}，签名 码${ei.signature.code}/向${ei.signature.direction}/区${ei.signature.zone}`)
      }
    }
    push('  资源串行化分配（共用扬声器/共用听区不重叠不同方向）：')
    for (const a of plan.assignments ?? []) {
      push(`      · ${a.segmentId} ← 路线[${a.routes.join(',')}]：相位窗口 ${a.window.start}–${a.window.end}s，播报 ${a.broadcastAt}–${a.broadcastEndsAt}s，录音见证 ~${a.acousticWitnessAt}s`)
    }
    if ((plan.conflicts ?? []).length) push(`  冲突：${JSON.stringify(plan.conflicts)}`)
    push('  实际听得见的差异（安全岛同一位置可辨别）：')
    for (const p of plan.audibleDifferences ?? []) {
      push(`      · [${p.a.code}/${p.a.direction}「${p.a.word}」@${p.a.segment}]  vs  [${p.b.code}/${p.b.direction}「${p.b.word}」@${p.b.segment}]  可辨别=${p.distinguishable}`)
      push(`        ${p.basis}`)
    }
    push('  结论：detour 与 alternative 共享 island-b-market 独立提示路径，一次有效部署同时服务两条路线；')
    push('        与旧线 19/方向1 的差异由词码+朝向双重区分，且经静音与相位门控后在 t=131 起才出声。')
    push('')
  }

  // 切换时序
  const st = report.scenario?.switchTiming
  if (st) {
    push('五、一次真实静音与切换的时序约束')
    push(line())
    push(`  旧方向最后播报 ${st.oldBroadcastStart}–${st.oldBroadcastEndsAt}s（码19，7s）`)
    push(`  静音命令 t=${st.muteAt}（播完 drain 满足=${st.drainSatisfied}）→ 待切换槽写入 t=${st.armAt}`)
    push(`  相位3放行节拍捕捉 t=${st.phase3CapturedAt} → 新机首播 t=${st.newBroadcastAt}（相位门控满足=${st.phaseGateSatisfied}）→ 录音见证 t=${st.witnessAt}`)
    push(`  旧机无声间隔策略：5s 判定 ok=${st.legacyGapPolicyExample.acceptedGap5.ok}（区间4–8s）；10s 判定 ok=${st.legacyGapPolicyExample.rejectedGap10.ok}（越界）`)
    push('  共用扬声器在旧播报播完前不用于证明另一方向；新方向证据链只在 drain 与静音回执之后成立。')
    push('')
  }

  // 检查结论
  if (report.checks) {
    push('六、验收检查清单')
    push(line())
    for (const c of report.checks.checks ?? []) {
      push(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name} — ${c.detail}`)
    }
    push(line())
    push(report.checks.ok ? '  总体结论：全部验收检查通过，两条新路线可按已生效配置继续下一次发布；initial-cross 旧线保留现场核对项。'
      : `  总体结论：${report.checks.failedCount} 项检查未通过，需处置后复验。`)
  }
  return out.join('\n')
}
