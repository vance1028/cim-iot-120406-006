// 载入合成台架的全部资料：设备表 site.json、班次原始记录 shift.json、
// 以及本服务使用的合成相位时刻表与接点/播报词接线 schedule.json。
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const dataFile = name => path.join(REPO_ROOT, 'data', name)

export async function readJsonFile(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

export async function loadMaterials(options = {}) {
  const site = await readJsonFile(options.site ?? dataFile('site.json'))
  const shift = await readJsonFile(options.shift ?? dataFile('shift.json'))
  const schedule = await readJsonFile(options.schedule ?? dataFile('schedule.json'))
  return { site, shift, schedule }
}
