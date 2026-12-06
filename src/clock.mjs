// 设备时钟模型：
// 台架上每台设备的本机时钟按每秒一格，tick = (参考秒 + clockOffset) mod 65536；
// clockErrorSeconds 是设备表给出的对时误差界，跨设备对事件做时间对齐时用误差和做容差。
import { mod65536 } from '../bench/protocol.mjs'

export class ClockTable {
  constructor(devices) {
    this.byId = new Map(devices.map(device => [device.id, device]))
  }

  has(id) {
    return this.byId.has(id)
  }

  offset(id) {
    return this.byId.get(id)?.clockOffset ?? 0
  }

  error(id) {
    return this.byId.get(id)?.clockErrorSeconds ?? 0
  }

  // 参考时间 t（班始后秒）-> 设备本机 tick
  tickAt(id, t) {
    return mod65536(Math.round(t) + this.offset(id))
  }

  // 设备 tick -> 参考时间估计；hint 用于在 65536 秒回绕中选最近的周期
  referenceAtTick(id, tick, hint = 0) {
    const base = mod65536(tick - this.offset(id))
    const wrap = Math.round((hint - base) / 65536)
    return base + wrap * 65536
  }

  // 两条分别来自不同设备时钟的时间记录能否对应同一事件
  aligns(idA, tA, idB, tB, extraTolerance = 0) {
    const tolerance = this.error(idA) + this.error(idB) + extraTolerance
    return Math.abs(tA - tB) <= tolerance + 1e-9
  }

  // 单台设备时间戳在参考轴上的不确定区间
  window(id, t) {
    const e = this.error(id)
    return [t - e, t + e]
  }

  // 边界比较：t 是否落在 beat 证明的放行区间 [beatRef, beatRef+remaining] 内，
  // 并计入两端设备时钟误差。
  withinBeatWindow(beat, t, otherDeviceId) {
    const end = beat.referenceAt + beat.values[2]
    const slack = this.error(beat.device) + (otherDeviceId ? this.error(otherDeviceId) : 0)
    return t >= beat.referenceAt - slack && t <= end + slack
  }
}

// 两个参考时间区间是否相交（区间端点为各记录的时钟误差界）
export function windowsOverlap(aStart, aEnd, bStart, bEnd) {
  return aStart <= bEnd + 1e-9 && bStart <= aEnd + 1e-9
}
