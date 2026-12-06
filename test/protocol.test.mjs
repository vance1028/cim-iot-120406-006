import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { startDevice } from '../bench/device.mjs'
import { BenchClient } from '../bench/protocol.mjs'

async function withServer(device, fn) {
  const server = await startDevice(device)
  const port = server.address().port
  const client = await new BenchClient({ id: device.id, wire: device.wire, port }).connect()
  try {
    return await fn(client)
  } finally {
    await client.close()
    server.close()
    await once(server, 'close')
  }
}

const legacyNorth = {
  id: 'north', wire: 'legacy', channel: 'voice',
  idle: [14, 1, 2, 0], writable: true, clockOffset: 65523, clockErrorSeconds: 2,
}
const modernSouth = {
  id: 'south', wire: 'modern', channel: 'voice',
  idle: [21, 2, 2, 3], writable: true, clockOffset: 65528, clockErrorSeconds: 3,
}

test('BenchClient 旧款帧：读默认槽、写新值收到 0x81 回执与设备序号', async () => {
  await withServer(legacyNorth, async client => {
    const read0 = await client.read()
    assert.equal(read0.ok, true)
    assert.deepEqual(read0.values, [14, 1, 2, 0])
    assert.equal(read0.boot, 1)
    const write = await client.write([21, 2, 2, 3], 89)
    assert.equal(write.ok, true)
    assert.equal(write.status, 0x81)
    assert.deepEqual(write.values, [21, 2, 2, 3])
    assert.equal(write.tick, 89)
    assert.equal(write.sequence, 1) // 首次修改推进设备序号
    const read1 = await client.read()
    assert.deepEqual(read1.values, [21, 2, 2, 3])
    const restarted = await client.restart()
    assert.equal(restarted.boot, 2)
    assert.equal(restarted.sequence, 0)
    assert.deepEqual(restarted.values, [14, 1, 2, 0])
  })
})

test('BenchClient 新款 JSON 行：write/observe/read/restart 全链路', async () => {
  await withServer(modernSouth, async client => {
    const read0 = await client.read()
    assert.equal(read0.ok, true)
    assert.equal(read0.device, 'south')
    assert.deepEqual(read0.values, [21, 2, 2, 3])
    const write = await client.write([19, 1, 2, 2], 20)
    assert.equal(write.ok, true)
    assert.equal(write.sequence, 1)
    assert.deepEqual(write.values, [19, 1, 2, 2])
    const observed = await client.observe([21, 2, 2, 3], 53)
    assert.equal(observed.sequence, 2)
    assert.deepEqual(observed.values, [21, 2, 2, 3])
    const restarted = await client.restart()
    assert.equal(restarted.boot, 2)
    assert.equal(restarted.sequence, 0)
  })
})

test('旧款设备拒绝坏校验和帧（服务端回 0xff）', async () => {
  const server = await startDevice(legacyNorth)
  try {
    const port = server.address().port
    const { connect } = await import('node:net')
    const socket = connect({ host: '127.0.0.1', port })
    await once(socket, 'connect')
    const { buildLegacyFrame } = await import('../bench/protocol.mjs')
    const bad = buildLegacyFrame(3, 1, 0, [1, 2, 3, 4])
    bad[18] ^= 0xff
    const replyPromise = new Promise(resolve => socket.once('data', resolve))
    socket.write(bad)
    const reply = await replyPromise
    assert.equal(reply[1], 0xff)
    socket.destroy()
  } finally {
    server.close()
    await once(server, 'close')
  }
})
