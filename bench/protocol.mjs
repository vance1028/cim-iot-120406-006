// 台架设备协议客户端：同时支持旧款 20 字节二进制帧（north）与新款 UTF-8 JSON 行（south/phase/ear）。
// 帧格式见 /workspace/协议.md，与 bench/device.mjs 的服务端实现严格对应。
import { connect } from 'node:net'
import { once } from 'node:events'

export const FRAME_SIZE = 20
export const LEGACY_REQUEST_CODES = { read: 1, write: 2, observe: 3, restart: 4 }
export const LEGACY_REPLY_OK = 0x81
export const LEGACY_REPLY_REJECT = 0xff

export function mod65536(n) {
  return ((n % 65536) + 65536) % 65536
}

export function legacyChecksum(frame) {
  let total = 0
  for (let i = 0; i < FRAME_SIZE - 2; i += 1) total = (total + frame[i]) & 0xffff
  return total
}

// 构造旧款请求帧。requestId 是请求流水号（偏移2），与设备寄存器序号（回复偏移16）不同。
export function buildLegacyFrame(code, requestId, tick, values = [0, 0, 0, 0]) {
  const frame = Buffer.alloc(FRAME_SIZE)
  frame[0] = 0x54
  frame[1] = code
  frame.writeUInt16LE(requestId & 0xffff, 2)
  frame.writeUInt16LE(mod65536(tick), 4)
  for (let i = 0; i < 4; i += 1) frame.writeInt16LE(values[i] | 0, 8 + i * 2)
  frame.writeUInt16LE(legacyChecksum(frame), 18)
  return frame
}

export function decodeLegacyReply(buf) {
  if (buf.length < FRAME_SIZE || buf[0] !== 0x54) {
    return { ok: false, valid: false, raw: buf.toString('hex') }
  }
  const checksumStored = buf.readUInt16LE(18)
  const checksumActual = legacyChecksum(buf)
  const status = buf[1]
  return {
    valid: checksumStored === checksumActual,
    ok: status === LEGACY_REPLY_OK && checksumStored === checksumActual,
    rejected: status === LEGACY_REPLY_REJECT,
    status,
    requestId: buf.readUInt16LE(2),
    tick: buf.readUInt16LE(4),
    boot: buf.readUInt16LE(6),
    values: Array.from({ length: 4 }, (_, i) => buf.readInt16LE(8 + i * 2)),
    sequence: buf.readUInt16LE(16),
    checksumOk: checksumStored === checksumActual,
  }
}

const DEFAULT_TIMEOUT_MS = 3000

export class BenchClient {
  constructor({ id, wire, host = '127.0.0.1', port, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    if (!port) throw new Error(`BenchClient(${id}) 需要端口`)
    this.id = id
    this.wire = wire
    this.host = host
    this.port = port
    this.timeoutMs = timeoutMs
    this.socket = null
    this.requestSerial = 0
    this._jsonBuffer = Buffer.alloc(0)
    this._jsonWaiters = []
    this._frameBuffer = Buffer.alloc(0)
    this._frameWaiters = []
  }

  async connect() {
    const socket = connect({ host: this.host, port: this.port })
    this.socket = socket
    socket.on('error', () => {
      for (const waiter of this._jsonWaiters) waiter.reject?.(new Error(`${this.id} 连接错误`))
      this._jsonWaiters = []
      for (const waiter of this._frameWaiters) waiter.reject?.(new Error(`${this.id} 连接错误`))
      this._frameWaiters = []
    })
    if (this.wire === 'legacy') {
      socket.on('data', chunk => {
        this._frameBuffer = Buffer.concat([this._frameBuffer, chunk])
        while (this._frameBuffer.length >= FRAME_SIZE) {
          const frame = this._frameBuffer.subarray(0, FRAME_SIZE)
          this._frameBuffer = this._frameBuffer.subarray(FRAME_SIZE)
          const waiter = this._frameWaiters.shift()
          waiter?.resolve?.(decodeLegacyReply(frame))
        }
      })
    } else {
      socket.on('data', chunk => {
        this._jsonBuffer = Buffer.concat([this._jsonBuffer, chunk])
        let nl = this._jsonBuffer.indexOf(10)
        while (nl !== -1) {
          const line = this._jsonBuffer.subarray(0, nl).toString('utf8').trim()
          this._jsonBuffer = this._jsonBuffer.subarray(nl + 1)
          nl = this._jsonBuffer.indexOf(10)
          const waiter = this._jsonWaiters.shift()
          if (!waiter) continue
          try {
            waiter.resolve(JSON.parse(line))
          } catch (error) {
            waiter.reject(error)
          }
        }
      })
    }
    await once(socket, 'connect')
    return this
  }

  async close() {
    if (!this.socket) return
    await new Promise(resolve => {
      this.socket.once('close', resolve)
      this.socket.destroy()
      setTimeout(resolve, 200).unref?.()
    })
    this.socket = null
  }

  _withTimeout(promise, label) {
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${this.id} ${label} 超时（${this.timeoutMs}ms）`)), this.timeoutMs)
    })
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
  }

  // ---- 新款 JSON 行协议 ----
  async call(operation, extra = {}) {
    if (this.wire !== 'modern') throw new Error(`${this.id} 是旧款设备，请使用帧接口`)
    this.requestSerial = (this.requestSerial + 1) & 0xffff || 1
    const id = extra.id ?? this.requestSerial
    const request = { id, operation, ...extra }
    delete request.id
    const payload = JSON.stringify({ id, operation, ...extra }) + '\n'
    const reply = await this._withTimeout(new Promise((resolve, reject) => {
      this._jsonWaiters.push({ resolve, reject })
      this.socket.write(payload)
    }), operation)
    return reply
  }

  async readModern() {
    return this.call('read')
  }

  async writeModern(values, tick) {
    return this.call('write', { tick: mod65536(tick), values })
  }

  async observeModern(values, tick) {
    return this.call('observe', { tick: mod65536(tick), values })
  }

  async restartModern() {
    return this.call('restart')
  }

  // ---- 旧款二进制帧协议 ----
  async sendFrame(code, { tick = 0, values = [0, 0, 0, 0], requestId } = {}) {
    if (this.wire !== 'legacy') throw new Error(`${this.id} 是新款设备，请使用 JSON 行接口`)
    this.requestSerial = (this.requestSerial + 1) & 0xffff || 1
    const id = requestId ?? this.requestSerial
    const frame = buildLegacyFrame(code, id, tick, values)
    return this._withTimeout(new Promise((resolve, reject) => {
      this._frameWaiters.push({ resolve, reject })
      this.socket.write(frame)
    }), `frame code=${code}`)
  }

  async readLegacy() {
    return this.sendFrame(LEGACY_REQUEST_CODES.read)
  }

  async writeLegacy(values, tick) {
    return this.sendFrame(LEGACY_REQUEST_CODES.write, { tick, values })
  }

  async observeLegacy(values, tick) {
    return this.sendFrame(LEGACY_REQUEST_CODES.observe, { tick, values })
  }

  async restartLegacy() {
    return this.sendFrame(LEGACY_REQUEST_CODES.restart, { tick: 0 })
  }

  // ---- 两代共用统一接口 ----
  async read() {
    return this.wire === 'legacy' ? this.readLegacy() : this.readModern()
  }

  async write(values, tick) {
    return this.wire === 'legacy' ? this.writeLegacy(values, tick) : this.writeModern(values, tick)
  }

  async observe(values, tick) {
    return this.wire === 'legacy' ? this.observeLegacy(values, tick) : this.observeModern(values, tick)
  }

  async restart() {
    return this.wire === 'legacy' ? this.restartLegacy() : this.restartModern()
  }
}

// 一次性连接并执行操作的便捷函数（CLI/脚本用）。
export async function withClient(device, port, fn) {
  const client = await new BenchClient({ id: device.id, wire: device.wire, port }).connect()
  try {
    return await fn(client)
  } finally {
    await client.close()
  }
}
