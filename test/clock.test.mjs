import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { ClockTable } from '../src/clock.mjs'
import { buildLegacyFrame, decodeLegacyReply, mod65536 } from '../bench/protocol.mjs'

const read = async name => JSON.parse(await readFile(new URL('../data/' + name, import.meta.url), 'utf8'))
const { devices } = await read('site.json')
const { observations } = await read('shift.json')

test('班次每条记录的设备 tick 都符合 clockOffset 回绕模型', () => {
  const clock = new ClockTable(devices)
  for (const row of observations) {
    assert.equal(clock.tickAt(row.device, row.referenceAt), row.tick,
      `${row.device}#${row.sequence} t=${row.referenceAt}`)
    const back = clock.referenceAtTick(row.device, row.tick, row.referenceAt)
    assert.equal(back, row.referenceAt)
  }
})

test('跨设备对齐容差为两台设备误差之和，关键证据对恰好落在边界', () => {
  const clock = new ClockTable(devices)
  // north 脉冲 t=6（±2）与 ear 录音 t=11（±3）：Δ=5=2+3
  assert.ok(clock.aligns('north', 6, 'ear', 11))
  // phase3 放行节拍 t=68（±2）与 ear t=73（±3）：Δ=5
  assert.ok(clock.aligns('phase', 68, 'ear', 73))
  // t=51 的旧码录音与 phase2 节拍 t=24 相差 27，远超容差
  assert.ok(!clock.aligns('phase', 24, 'ear', 51))
  // 回绕：north offset=65523(-13)，t=6 -> tick 65529；t=102 -> 89
  assert.equal(clock.tickAt('north', 6), 65529)
  assert.equal(clock.tickAt('north', 102), 89)
})

test('旧帧构造/解码校验和自洽', () => {
  const frame = buildLegacyFrame(2, 7, 1234, [21, 2, 2, 3])
  assert.equal(frame[0], 0x54)
  assert.equal(frame[1], 2)
  assert.equal(frame.readUInt16LE(2), 7)
  assert.equal(frame.readUInt16LE(4), 1234)
  assert.equal(frame.readInt16LE(8), 21)
  assert.equal(frame.readInt16LE(14), 3)
  // 服务端编码的回复可被客户端解码器解析
  const reply = Buffer.alloc(20)
  reply[0] = 0x54
  reply[1] = 0x81
  reply.writeUInt16LE(7, 2)
  reply.writeUInt16LE(9000, 4)
  reply.writeUInt16LE(2, 6)
  for (const [i, v] of [21, 2, 2, 3].entries()) reply.writeInt16LE(v, 8 + i * 2)
  reply.writeUInt16LE(3, 16)
  let sum = 0
  for (const b of reply.subarray(0, 18)) sum = (sum + b) & 0xffff
  reply.writeUInt16LE(sum, 18)
  const decoded = decodeLegacyReply(reply)
  assert.equal(decoded.ok, true)
  assert.equal(decoded.boot, 2)
  assert.equal(decoded.sequence, 3)
  assert.deepEqual(decoded.values, [21, 2, 2, 3])
  assert.equal(mod65536(-1), 65535)
})
