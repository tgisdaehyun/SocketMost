// Host-side self test for src/audi (no SPI/GPIO): a fake OS8104A driver plays
// the MMI side and the timing master.   npx ts-node testing/audi-selftest.ts
import assert from 'assert'
import { EventEmitter } from 'events'
import net from 'net'
import path from 'path'
import {
  NdjsonLog,
  RxAssembler,
  TelemetryServer,
  TxQueue,
  assertNoKomoFBlock,
  attachFBlockIdsResponder,
} from '../src/audi/common'
import { attachAmpSinkHandlers } from '../src/audi/amp-sink-emu'
import { startF033Emulator } from '../src/audi/f033-emu'
import { F033_D23, F033_FBLOCK_IDS } from '../src/audi/f033-templates'
import { OS8104A } from '../src/driver/OS8104A'
import { getRegisterConfig } from '../src/driver/RegisterConfig'
import { Registers } from '../src/driver/Registers'
import { AllocResult, MostRxMessage, Os8104Events } from '../src/modules/Messages'

type Sent = { target: number; fb: number; inst: number; fkt: number; op: number; tel: number; data: number[] }

class FakeOs extends EventEmitter {
  sent: Sent[] = []
  regs = new Map<number, number>()
  allocCalls = 0
  deallocCalls = 0
  inFlight = false
  grant = [0x08, 0x09, 0x0a, 0x0b]

  sendControlMessage(
    m: { targetAddressHigh: number; targetAddressLow: number; fBlockID: number; instanceID: number; fktID: number; opType: number; data: number[] | Buffer },
    telId = 0,
  ) {
    assert.ok(!this.inFlight, 'second message written before TX complete')
    this.inFlight = true
    this.sent.push({
      target: (m.targetAddressHigh << 8) | m.targetAddressLow,
      fb: m.fBlockID,
      inst: m.instanceID,
      fkt: m.fktID,
      op: m.opType,
      tel: telId,
      data: [...m.data],
    })
    setTimeout(() => {
      this.inFlight = false
      this.emit(Os8104Events.MessageSent)
    }, 1)
  }
  allocate() {
    this.allocCalls++
    const [loc1, loc2, loc3, loc4] = this.grant
    setTimeout(() => this.emit(Os8104Events.AllocResult, { loc1, loc2, loc3, loc4, cl: loc1, answer1: 'ALLOC_GRANT', freeChannels: 40 }), 2)
  }
  deallocate() {
    this.deallocCalls++
    setTimeout(() => this.emit(Os8104Events.DeallocResult, { answer: 'DEALLOC_GRANT' }), 2)
  }
  writeReg(a: number, v: number[]) {
    this.regs.set(a, v[0])
    return null
  }
  readSingleReg() {
    return 0
  }
  getNodePosition() {
    return 3
  }
  getMaxPosition() {
    return 6
  }
  rxMsg(src: number, fb: number, inst: number, fkt: number, op: number, data: number[], tel = 0) {
    const buf = Buffer.alloc(13)
    Buffer.from(data).copy(buf)
    const m: MostRxMessage = {
      type: 0,
      sourceAddrHigh: src >> 8,
      sourceAddrLow: src & 0xff,
      fBlockID: fb,
      instanceID: inst,
      fktID: fkt,
      opType: op,
      telID: tel,
      telLen: data.length,
      data: buf,
    }
    this.emit(Os8104Events.MostMessageRx, m)
  }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const quietLog = () => {
  const l = new NdjsonLog('selftest')
  ;(l as unknown as { write: (r: object) => void }).write = () => undefined
  return l
}

async function testReassembly() {
  const os = new FakeOs()
  const rx = new RxAssembler(os as unknown as OS8104A, quietLog())
  const got: number[][] = []
  rx.onReply(r => got.push([...r.data]))
  os.rxMsg(0x0100, 0x22, 1, 0x110, 0xc, [0x00, 0xa1, 0xa2], 1)
  os.rxMsg(0x0100, 0x22, 1, 0x110, 0xc, [0x01, 0xb1], 2)
  os.rxMsg(0x0100, 0x22, 1, 0x110, 0xc, [0x02, 0xc1], 3)
  assert.deepStrictEqual(got, [[0xa1, 0xa2, 0xb1, 0xc1]])
  console.log('ok reassembly')
}

async function testTxGate() {
  const os = new FakeOs()
  const tx = new TxQueue(os as unknown as OS8104A, false, quietLog())
  const ok = await tx.send({ target: 0x0400, fBlockID: 1, instanceID: 1, fktID: 0, opType: 1, data: [] })
  assert.strictEqual(ok, false)
  assert.strictEqual(os.sent.length, 0)
  console.log('ok tx gate (no --allow-tx => nothing sent)')
}

async function testEmulator() {
  const os = new FakeOs()
  const emu = startF033Emulator(os as unknown as OS8104A, quietLog(), {
    allowTx: true,
    route: [0x49, 0x59, 0x69, 0x79],
    srcDelay: 0x01,
    fblockIds: F033_FBLOCK_IDS,
    profile: 'audi-f033',
  })
  const MMI = 0x0100

  os.rxMsg(MMI, 0x01, 0x01, 0x000, 0x1, [])
  await sleep(20)
  assert.deepStrictEqual(os.sent.pop(), { target: MMI, fb: 0x01, inst: 0x01, fkt: 0, op: 0xc, tel: 0, data: [0xca, 0x01, 0x06, 0x57] })

  os.rxMsg(MMI, 0xca, 0x01, 0xd23, 0x1, [])
  await sleep(400)
  assert.strictEqual(os.sent.length, F033_D23.length)
  assert.deepStrictEqual(os.sent.map(s => s.tel).slice(1, 7), [1, 2, 2, 2, 2, 3])
  assert.deepStrictEqual(os.sent.slice(1, 7).map(s => s.data[0]), [0, 1, 2, 3, 4, 5])
  assert.ok(os.sent.every(s => s.target === MMI && s.fb === 0xca && s.inst === 0x01))
  os.sent = []

  os.rxMsg(MMI, 0xca, 0x01, 0x101, 0x2, [0x01])
  await sleep(40)
  assert.strictEqual(os.allocCalls, 1)
  assert.deepStrictEqual([0x08, 0x09, 0x0a, 0x0b].map(a => os.regs.get(a)), [0x49, 0x59, 0x69, 0x79])
  assert.deepStrictEqual(os.sent.pop()!.data, [0x01, 0x01, 0x08, 0x09, 0x0a, 0x0b])
  assert.deepStrictEqual(emu.granted(), [0x08, 0x09, 0x0a, 0x0b])

  os.rxMsg(MMI, 0xca, 0x01, 0x101, 0x2, [0x01]) // repeated Allocate: no second resource request
  await sleep(20)
  assert.strictEqual(os.allocCalls, 1)

  os.rxMsg(MMI, 0xca, 0x01, 0x102, 0x2, [0x01])
  await sleep(40)
  assert.strictEqual(os.deallocCalls, 1)
  assert.deepStrictEqual(os.sent.pop(), { target: MMI, fb: 0xca, inst: 0x01, fkt: 0x102, op: 0xc, tel: 0, data: [0x01] })
  assert.strictEqual(emu.granted(), null)

  os.rxMsg(MMI, 0xca, 0x01, 0x20b, 0x0, [0x01])
  await sleep(40)
  assert.deepStrictEqual(os.sent.slice(-3).map(s => [s.fkt, s.op, ...s.data]), [[0x20b, 0xb], [0x20b, 0xc, 1], [0x20a, 0xc, 1]])
  console.log('ok f033 emulator (FBlockIDs, D23, Allocate/DeAllocate with granted channels, 20B)')
}

async function testEmulatorDryRun() {
  const os = new FakeOs()
  startF033Emulator(os as unknown as OS8104A, quietLog(), {
    allowTx: false,
    route: [0x49, 0x59, 0x69, 0x79],
    srcDelay: 0x01,
    fblockIds: F033_FBLOCK_IDS,
    profile: 'audi-f033',
  })
  os.rxMsg(0x0100, 0xca, 0x01, 0x101, 0x2, [0x01])
  await sleep(30)
  assert.strictEqual(os.allocCalls, 0)
  assert.strictEqual(os.sent.length, 0)
  assert.strictEqual(os.regs.size, 0)
  console.log('ok f033 dry run (no allocate, no routing, nothing sent)')
}

async function testAmpSinkEmulator() {
  const os = new FakeOs()
  const log = quietLog()
  const f033 = startF033Emulator(os as unknown as OS8104A, log, {
    allowTx: true,
    route: [0x49, 0x59, 0x69, 0x79],
    srcDelay: 0x01,
    fblockIds: [0xca, 0x01, 0x22, 0x01],
    profile: 'audi-f033',
  })
  const amp = attachAmpSinkHandlers(os as unknown as OS8104A, f033.rx, f033.tx, log, {
    allowTx: true,
    fblockType: 0x31,
    sinkMode: 'discrete-64fs',
  })
  const MMI = 0x0100

  // Dual FBlockIDs [CA 01 22 01]
  os.rxMsg(MMI, 0x01, 0x01, 0x000, 0x1, [])
  await sleep(20)
  assert.deepStrictEqual(os.sent.pop()!.data, [0xca, 0x01, 0x22, 0x01])

  // FBlockType 0x0CFD -> 0x31 (Bose 6000)
  os.rxMsg(MMI, 0x22, 0x01, 0xcfd, 0x1, [])
  await sleep(20)
  assert.deepStrictEqual(os.sent.pop(), { target: MMI, fb: 0x22, inst: 0x01, fkt: 0xcfd, op: 0xc, tel: 0, data: [0x31] })

  // Sink 5 (12B AE51) Connect via segmented RX -> routes SX0, SX2, SX3 + bSDC1=0xD3
  const ch12 = [0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b]
  os.rxMsg(MMI, 0x22, 0x01, 0x111, 0x2, [0x00, 0x05, 0x02, ...ch12.slice(0, 8)], 1)
  os.rxMsg(MMI, 0x22, 0x01, 0x111, 0x2, [0x01, ...ch12.slice(8)], 3)
  await sleep(40)
  assert.strictEqual(amp.activeSink(), 0x05)
  assert.deepStrictEqual(amp.activeChannels(), ch12)
  assert.strictEqual(os.regs.get(0x82), 0xd3) // bSDC1 unmuted 64*Fs Philips I2S
  assert.deepStrictEqual([0x47, 0x4f, 0x67, 0x6f].map(a => os.regs.get(a)), [0x10, 0x11, 0x12, 0x13])
  assert.deepStrictEqual([0x45, 0x4d, 0x65, 0x6d].map(a => os.regs.get(a)), [0x14, 0x15, 0x16, 0x17])
  assert.deepStrictEqual([0x44, 0x4c, 0x64, 0x6c].map(a => os.regs.get(a)), [0x18, 0x19, 0x1a, 0x1b])
  assert.strictEqual(os.regs.get(0x57), 0xf8) // 16-bit zero pad

  // DisConnect clears MRT to 0xF8
  os.rxMsg(MMI, 0x22, 0x01, 0x112, 0x2, [0x05])
  await sleep(20)
  assert.strictEqual(amp.activeSink(), null)
  assert.strictEqual(os.regs.get(0x47), 0xf8)
  console.log('ok amp-sink emulator (dual [CA 01 22 01], 0xCFD=0x31, Sink 5 12B MRT SX0/SX2/SX3, DisConnect)')
}

async function testSimultaneousInterrupts() {
  // Verify RegisterConfig keeps async packet interrupts disabled (bPCTC = 0)
  for (const profile of ['default', 'audi-f033'] as const) {
    const cfg = getRegisterConfig(
      { nodeAddressHigh: 0x01, nodeAddressLow: 0x01, groupAddress: 0x02 },
      0,
      0,
      false,
      profile,
    )
    const pctcWrites = cfg.filter(([reg]) => reg === Registers.REG_bPCTC)
    assert.ok(pctcWrites.length >= 1, `missing REG_bPCTC write in ${profile}`)
    assert.ok(
      pctcWrites.every(([, val]) => val === 0x00),
      `REG_bPCTC must be 0x00 in ${profile}`,
    )
  }

  // Exercise the real OS8104A.prototype.interruptHandler without SPI/GPIO
  const writes: [number, number[]][] = []
  const rxFrame = Buffer.alloc(20)
  rxFrame[0] = 0x01 // control type
  rxFrame[1] = 0x01 // src high (0x0100 MMI)
  rxFrame[2] = 0x00 // src low
  rxFrame[3] = 0xca // FBlock 0xCA
  rxFrame[4] = 0x01 // Inst 0x01
  rxFrame.writeUInt16BE((0x20b << 4) | 0x0, 5) // fktID 0x20b, opType 0x0
  rxFrame[7] = 0x01 // telID 0, telLen 1
  rxFrame[8] = 0x01 // payload byte

  const allocResp = Buffer.alloc(20)
  allocResp[7] = 1 // ALLOC_GRANT
  allocResp[8] = 36 // freeChannels
  allocResp[9] = 0x0c // loc1 / cl
  allocResp[10] = 0x0d // loc2
  allocResp[11] = 0x0e // loc3
  allocResp[12] = 0x0f // loc4

  let bmsgs =
    Registers.bMSGS_MESS_RECEIVED |
    Registers.bMSGS_MESS_TRANSMITTED |
    Registers.bMSGS_NET_CHANGED

  const noop = () => undefined
  const harness = Object.assign(Object.create(OS8104A.prototype), new EventEmitter(), {
    logger: { silly: noop, debug: noop, info: noop, warn: noop, error: noop },
    transceiverLocked: true,
    awaitAlloc: true,
    awaitGetSource: false,
    awaitDealloc: false,
    allocSourceResult: { byte0: -1, byte1: -1 },
    readSingleReg(addr: number): number {
      if (addr === Registers.REG_bMSGS) return bmsgs
      return 0
    },
    readReg(addr: number, bytes = 1): Buffer {
      if (addr === Registers.REG_mRCMB) return Buffer.from(rxFrame)
      if (addr === Registers.REG_mXCMB) return Buffer.from(allocResp)
      return Buffer.alloc(bytes)
    },
    writeReg(addr: number, value: number[] = []): number | null {
      writes.push([addr, [...value]])
      return null
    },
  }) as OS8104A

  const received: MostRxMessage[] = []
  const allocs: AllocResult[] = []
  let sentCount = 0
  harness.on(Os8104Events.MostMessageRx, (m: MostRxMessage) => received.push(m))
  harness.on(Os8104Events.AllocResult, (r: AllocResult) => allocs.push(r))
  harness.on(Os8104Events.MessageSent, () => {
    sentCount++
  })

  // Single interruptHandler() invocation with simultaneous RX | TX | NET_CHANGED
  harness.interruptHandler()

  assert.strictEqual(received.length, 1, 'MESS_RECEIVED handler must fire')
  assert.strictEqual(received[0].fBlockID, 0xca)
  assert.strictEqual(received[0].fktID, 0x20b)
  assert.strictEqual(allocs.length, 1, 'AllocResult must fire on MESS_TRANSMITTED')
  assert.strictEqual(allocs[0].answer1, 'ALLOC_GRANT')
  assert.deepStrictEqual(
    [allocs[0].loc1, allocs[0].loc2, allocs[0].loc3, allocs[0].loc4],
    [0x0c, 0x0d, 0x0e, 0x0f],
  )
  assert.strictEqual(sentCount, 1, 'MessageSent handler must fire')
  assert.deepStrictEqual(
    writes,
    [
      [
        Registers.REG_bMSGC,
        [
          Registers.bMSGC_RECEIVE_BUFF_EN |
            Registers.bMSGC_RESET_MESSAGE_RX_INT |
            Registers.bMSGC_RESET_MESSAGE_TX_INT |
            Registers.bMSGC_RESET_NET_CONF_CHANGE,
        ],
      ],
    ],
    'must issue exactly one combined REG_bMSGC reset write',
  )

  // Also test plain simultaneous MESS_RECEIVED | MESS_TRANSMITTED without awaitAlloc
  writes.length = 0
  bmsgs = Registers.bMSGS_MESS_RECEIVED | Registers.bMSGS_MESS_TRANSMITTED
  harness.interruptHandler()
  assert.strictEqual(received.length, 2)
  assert.strictEqual(sentCount, 2)
  assert.deepStrictEqual(writes, [
    [
      Registers.REG_bMSGC,
      [
        Registers.bMSGC_RECEIVE_BUFF_EN |
          Registers.bMSGC_RESET_MESSAGE_RX_INT |
          Registers.bMSGC_RESET_MESSAGE_TX_INT,
      ],
    ],
  ])
  console.log('ok simultaneous bMSGS (MESS_RECEIVED | MESS_TRANSMITTED | NET_CHANGED in 1 pass, bPCTC=0)')
}

async function testTelemetryAndKomoGuard() {
  // 1. Guard against advertising FBlock 0xD7 (KOMO)
  assert.throws(
    () => assertNoKomoFBlock([0xca, 0x01, 0xd7, 0x01]),
    /0xD7 \(KOMO\)/,
  )
  const osGuard = new FakeOs()
  assert.throws(
    () =>
      startF033Emulator(osGuard as unknown as OS8104A, quietLog(), {
        allowTx: true,
        route: [0x49, 0x59, 0x69, 0x79],
        srcDelay: 0x01,
        fblockIds: [0xd7, 0x01],
        profile: 'audi-f033',
      }),
    /0xD7 \(KOMO\)/,
  )
  const rxGuard = new RxAssembler(osGuard as unknown as OS8104A, quietLog())
  const txGuard = new TxQueue(osGuard as unknown as OS8104A, true, quietLog())
  assert.throws(
    () => attachFBlockIdsResponder(rxGuard, txGuard, [0xca, 0x01, 0xd7, 0x02]),
    /0xD7 \(KOMO\)/,
  )

  // 2. Opt-in JSON-lines telemetry over both 127.0.0.1 TCP and Unix domain socket
  const sockPath = path.join('/tmp', `pimost-f033-selftest-${process.pid}.sock`)
  const telemetry = new TelemetryServer({ port: 0, sockPath })
  await telemetry.start()
  const port = telemetry.tcpPort()
  assert.ok(port && port > 0, 'expected ephemeral TCP port on 127.0.0.1')

  const os = new FakeOs()
  const emu = startF033Emulator(os as unknown as OS8104A, quietLog(), {
    allowTx: true,
    route: [0x49, 0x59, 0x69, 0x79],
    srcDelay: 0x01,
    fblockIds: F033_FBLOCK_IDS,
    profile: 'audi-f033',
    telemetry,
  })

  const tcpLines: Record<string, unknown>[] = []
  const unixLines: Record<string, unknown>[] = []
  const connectLines = (
    connect: () => net.Socket,
    sink: Record<string, unknown>[],
  ): Promise<net.Socket> =>
    new Promise((resolve, reject) => {
      const client = connect()
      let buf = ''
      client.on('data', chunk => {
        buf += chunk.toString('utf8')
        let nl: number
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (line) sink.push(JSON.parse(line))
        }
      })
      client.once('error', reject)
      client.once('connect', () => resolve(client))
    })

  const tcpClient = await connectLines(
    () => net.createConnection({ host: '127.0.0.1', port: port! }),
    tcpLines,
  )
  const unixClient = await connectLines(
    () => net.createConnection(sockPath),
    unixLines,
  )
  await sleep(15)

  os.emit(Os8104Events.Locked)
  os.rxMsg(0x0100, 0xca, 0x01, 0x101, 0x2, [0x01])
  await sleep(40)
  os.rxMsg(0x0100, 0xca, 0x01, 0x20b, 0x0, [0x01])
  await sleep(30)
  os.rxMsg(0x0100, 0xca, 0x01, 0x102, 0x2, [0x01])
  await sleep(40)

  for (const lines of [tcpLines, unixLines]) {
    assert.strictEqual(lines[0]?.event, 'snapshot')
    assert.ok(
      lines.some(
        l => l.event === 'state' && l.reason === 'locked' && l.locked === true && l.nodePosition === 3,
      ),
      'missing locked telemetry state',
    )
    assert.ok(
      lines.some(
        l =>
          l.event === 'state' &&
          l.reason === 'allocated' &&
          JSON.stringify(l.allocatedChannels) === JSON.stringify([8, 9, 10, 11]),
      ),
      'missing allocatedChannels telemetry state',
    )
    assert.ok(
      lines.some(l => l.event === 'ca-event' && l.fkt === '20b' && l.kind === 'tv-source-state'),
      'missing 0xCA TV event telemetry',
    )
    assert.ok(
      lines.some(
        l => l.event === 'state' && l.reason === 'deallocated' && l.allocatedChannels === null,
      ),
      'missing deallocated telemetry state',
    )
  }

  tcpClient.destroy()
  unixClient.destroy()
  await emu.release()
  await telemetry.close()
  console.log('ok telemetry socket (127.0.0.1 TCP + Unix sock) & FBlock 0xD7 KOMO guard')
}

;(async () => {
  await testReassembly()
  await testTxGate()
  await testEmulator()
  await testEmulatorDryRun()
  await testAmpSinkEmulator()
  await testSimultaneousInterrupts()
  await testTelemetryAndKomoGuard()
  console.log('ALL PASS')
  process.exit(0)
})().catch(e => {
  console.error('FAIL', e)
  process.exit(1)
})
