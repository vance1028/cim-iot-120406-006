#!/usr/bin/env node
// 命令行验收入口：npm run accept [-- --json]
// 自包含地启动四台合成台架（临时端口）、回放班次资料并执行完整受理/验证剧本。
import { runAcceptanceScenario } from '../src/acceptance.mjs'
import { formatAcceptanceReport } from '../src/report.mjs'

const args = process.argv.slice(2)
const asJson = args.includes('--json')

try {
  const report = await runAcceptanceScenario()
  if (asJson) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  } else {
    process.stdout.write(formatAcceptanceReport(report) + '\n')
  }
  process.exitCode = report.checks?.ok ? 0 : 1
} catch (error) {
  console.error('验收剧本执行失败：', error?.stack ?? error)
  process.exitCode = 1
}
