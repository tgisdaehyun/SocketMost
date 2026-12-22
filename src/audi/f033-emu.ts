// (4) Emulate the Audi MOST25 TV-tuner converter ("F033", FBlock 0xCA/01).
// MMI 3G adopts FBlock 0xCA/01 as its "DigitalTV" tuner (CTVHI01Manager
// 0x08563a64) and registers the TV audio source as CA/01/SrcNr 1, 4 bytes.
// Audio from the Raspberry Pi I2S output is routed into the granted MOST
// channels when the MMI sends Allocate (0x101) and released on DeAllocate (0x102).
//
// Fix over the original firmware: the original writes RE[0..3] and reports the
// channel list 00 01 02 03 regardless of what the timing master granted; here
// both the routing and the reported list use the granted channels (OS8104
// datasheet §13.5.2.4: P0..P7, P0 = connection label).
//
//   npx ts-node src/audi/f033-emu.ts [--allow-tx] [--node 0x0101] [--group 0x02]
//        [--profile audi-f033|default] [--route pimost|f033|"49 59 69 79"]
//        [--src-delay 0x01] [--fblock-ids "CA 01 06 57"] [--log-dir logs]
//        [--telemetry-port 17020] [--telemetry-sock /run/pimost-f033.sock]
//
// Remove the real converter from the ring first (same node address 0x0101).
// Without --allow-tx this is a dry run: requests are logged, replies are logged
// as tx-blocked and nothing is allocated.
import type { OS8104A } from '../driver/OS8104A'
import { Registers } from '../driver/Registers'
import { AllocResult, DeallocResult, Os8104Events } from '../modules/Messages'
import {
  NdjsonLog,
  Reply,
  RxAssembler,
  TelemetryServer,
  TxQueue,
  assertNoKomoFBlock,
  attachFBlockIdsResponder,
  describeCaKind,
  flag,
  nodeOptionsFromArgs,
  num,
  openDriver,
  parseArgs,
  parseByteList,
  shutdownOnSignal,
  telemetryOptionsFromArgs,
  waitForLock,
} from './common'
import {
  F033_20B,
  F033_ALLOCATE_RESULT,
  F033_C05,
  F033_D23,
  F033_DEALLOCATE_RESULT,
  F033_FBLOCK_IDS,
  Tpl,
} from './f033-templates'
import { bytesHex, hex2, hex4 } from './names'

const FB = 0xca
const INST = 0x01

// Source-port address references written into the granted RE locations.
// pimost: what SocketMost uses for the PiMost I2S input (SR1, bytes 1/3/5/7).
// f033:   what the converter ROM uses (SR0 bytes 0,1,4,5 at 64Fs).
const ROUTES: Record<string, number[]> = {
  pimost: [0x49, 0x59, 0x69, 0x79],
  f033: [0x40, 0x48, 0x60, 0x68],
}

function waitEvent<T>(os: OS8104A, ev: string, ms: number): Promise<T | null> {
  return new Promise(resolve => {
    const t = setTimeout(() => {
      os.removeListener(ev, on)
      resolve(null)
    }, ms)
    const on = (v: T) => {
      clearTimeout(t)
      resolve(v)
    }
    os.once(ev, on)
  })
}

export type F033Config = {
  allowTx: boolean
  route: number[]
  srcDelay: number
  fblockIds: number[]
  profile: 'default' | 'audi-f033'
  telemetry?: TelemetryServer
}

// Core of the emulator, independent of argument parsing so it can be driven by
// a fake driver in tests (testing/audi-selftest.ts).
export function startF033Emulator(os: OS8104A, log: NdjsonLog, cfg: F033Config) {
  const { allowTx, route, srcDelay, fblockIds, telemetry } = cfg
  assertNoKomoFBlock(fblockIds)
  const opts = { profile: cfg.profile }
  const rx = new RxAssembler(os, log)
  const tx = new TxQueue(os, allowTx, log)
  attachFBlockIdsResponder(rx, tx, fblockIds, r =>
    log.write({ event: 'fblockids-request', from: hex4(r.src), inst: hex2(r.instanceID) }),
  )

  let granted: number[] | null = null
  let busy = false

  const sendBatch = async (to: number, tpls: Tpl[]) => {
    for (const t of tpls)
      await tx.send({ target: to, fBlockID: FB, instanceID: INST, fktID: t.fkt, opType: t.op, data: t.data, telId: t.tel })
  }

  const allocate = async (r: Reply) => {
    const srcNr = r.data[0] ?? 0x01
    if (!granted && allowTx) {
      let res: AllocResult | null = null
      for (let attempt = 0; attempt < 4; attempt++) {
        res = await tx.exclusive(() => {
          const wait = waitEvent<AllocResult>(os, Os8104Events.AllocResult, 700)
          os.allocate() // Resource Allocate, 4 channels, to timing master 0x0400
          return wait
        })
        if (res?.answer1 !== 'ALLOC_BUSY') break
        await new Promise(x => setTimeout(x, 50))
      }
      log.write({ event: 'resource-allocate', res })
      if (!res || res.answer1 !== 'ALLOC_GRANT') {
        log.write({ event: 'allocate-failed', srcNr })
        telemetry?.broadcast({ event: 'allocate-failed', srcNr })
        return
      }
      granted = [res.loc1, res.loc2, res.loc3, res.loc4]
      granted.forEach((loc, i) => os.writeReg(loc, [route[i]]))
      if (opts.profile === 'default') {
        os.writeReg(Registers.REG_bSDC3, [0x00])
        os.writeReg(Registers.REG_bSDC1, [
          os.readSingleReg(Registers.REG_bSDC1) | Registers.bSDC1_UNMUTE_SOURCE,
        ])
      }
      log.write({ event: 'routed', channels: bytesHex(granted), refs: bytesHex(route) })
      telemetry?.updateState(
        { allocatedChannels: [...granted] },
        'allocated',
        { channelsHex: bytesHex(granted), refsHex: bytesHex(route), srcNr },
      )
    }
    const channels = granted ?? F033_ALLOCATE_RESULT.slice(2)
    await tx.send({
      target: r.src,
      fBlockID: FB,
      instanceID: INST,
      fktID: 0x101,
      opType: 0xc,
      data: [srcNr, srcDelay, ...channels],
    })
  }

  const deallocate = async (r: Reply) => {
    if (granted && allowTx) {
      const res = await tx.exclusive(() => {
        const wait = waitEvent<DeallocResult>(os, Os8104Events.DeallocResult, 700)
        os.deallocate() // uses the connection label stored by the allocate result
        return wait
      })
      log.write({ event: 'resource-deallocate', res })
      // On DEALLOC_GRANT the driver restores RE[loc] = loc (network pass-through).
      granted = null
      telemetry?.updateState({ allocatedChannels: null }, 'deallocated')
    }
    await tx.send({
      target: r.src,
      fBlockID: FB,
      instanceID: INST,
      fktID: 0x102,
      opType: 0xc,
      data: r.data.length ? [r.data[0]] : F033_DEALLOCATE_RESULT,
    })
  }

  rx.onReply(r => {
    if (r.fBlockID !== FB) return
    telemetry?.broadcast({
      event: 'ca-event',
      kind: describeCaKind(r.fktID),
      src: hex4(r.src),
      inst: hex2(r.instanceID),
      fkt: r.fktID.toString(16).padStart(3, '0'),
      op: r.opType.toString(16),
      data: bytesHex(r.data),
    })
    // Like the original (0x08002D0C) ignore Status/Result (C) and Error (F).
    if (r.opType === 0xc || r.opType === 0xf) return
    if (r.instanceID !== INST && r.instanceID !== 0x00) {
      log.write({ event: 'other-instance', inst: hex2(r.instanceID) })
      return
    }
    const job = async () => {
      switch (r.fktID) {
        case 0xd23:
          return sendBatch(r.src, F033_D23)
        case 0x20b:
          if (r.data[0] === 0 || r.data[0] === 1) return sendBatch(r.src, F033_20B(r.data[0]))
          log.write({ event: 'unhandled-20b', data: bytesHex(r.data) })
          return
        case 0xc05:
          return sendBatch(r.src, F033_C05)
        case 0x101:
          return allocate(r)
        case 0x102:
          return deallocate(r)
        default:
          log.write({
            event: 'unhandled',
            fkt: r.fktID.toString(16),
            op: r.opType.toString(16),
            data: bytesHex(r.data),
          })
      }
    }
    // Serialise request handling so allocate/deallocate never interleave.
    const run = async () => {
      while (busy) await new Promise(x => setTimeout(x, 5))
      busy = true
      try {
        await job()
      } finally {
        busy = false
      }
    }
    void run()
  })

  os.on(Os8104Events.Locked, () => {
    telemetry?.updateState(
      {
        locked: true,
        nodePosition: os.getNodePosition(),
        maxPosition: os.getMaxPosition(),
      },
      'locked',
    )
  })

  os.on(Os8104Events.Unlocked, () => {
    log.write({ event: 'unlocked', hadChannels: granted ? bytesHex(granted) : null })
    granted = null
    telemetry?.updateState(
      {
        locked: false,
        nodePosition: null,
        maxPosition: null,
        allocatedChannels: null,
      },
      'unlocked',
    )
  })

  const release = async () => {
    if (granted && allowTx) {
      await tx.exclusive(() => {
        const wait = waitEvent(os, Os8104Events.DeallocResult, 700)
        os.deallocate()
        return wait
      })
      granted = null
      telemetry?.updateState({ allocatedChannels: null }, 'released')
    }
  }
  return { rx, tx, release, granted: () => granted, telemetry }
}

async function main(): Promise<void> {
  const args = parseArgs()
  const allowTx = flag(args, 'allow-tx')
  const opts = nodeOptionsFromArgs(args, {
    nodeAddress: 0x0101,
    groupAddress: 0x02,
    profile: 'audi-f033',
  })
  if (opts.master) throw new Error('the converter is a timing slave; do not use --master')
  const routeArg = (args.route as string) || 'pimost'
  const route = ROUTES[routeArg] ?? parseByteList(routeArg)
  if (route.length !== 4) throw new Error('--route needs 4 address references')
  const srcDelay = num(args, 'src-delay', F033_ALLOCATE_RESULT[1])
  const fblockIds =
    args['fblock-ids'] !== undefined ? parseByteList(args['fblock-ids']) : F033_FBLOCK_IDS
  assertNoKomoFBlock(fblockIds)

  const telemetryOpts = telemetryOptionsFromArgs(args)
  let telemetry: TelemetryServer | undefined
  if (telemetryOpts.port !== undefined || telemetryOpts.sockPath !== undefined) {
    telemetry = new TelemetryServer(telemetryOpts)
    await telemetry.start()
  }

  const log = new NdjsonLog('f033-emu', (args['log-dir'] as string) || 'logs')
  log.write({
    event: 'start',
    opts,
    allowTx,
    route: bytesHex(route),
    srcDelay,
    fblockIds: bytesHex(fblockIds),
    telemetryPort: telemetry?.tcpPort() ?? null,
    telemetrySock: telemetryOpts.sockPath ?? null,
  })
  const os = openDriver(opts)
  const emu = startF033Emulator(os, log, {
    allowTx,
    route,
    srcDelay,
    fblockIds,
    profile: opts.profile,
    telemetry,
  })

  const locked = await waitForLock(os, num(args, 'lock-timeout', 15000))
  const nodePosition = locked ? os.getNodePosition() : null
  const maxPosition = locked ? os.getMaxPosition() : null
  log.write({
    event: locked ? 'locked' : 'no-lock',
    nodePosition,
    maxPosition,
  })
  if (locked) {
    telemetry?.updateState({ locked: true, nodePosition, maxPosition }, 'locked')
  }

  await shutdownOnSignal(async () => {
    await emu.release()
    await telemetry?.close()
    log.write({ event: 'stop' })
    log.close()
  })
}

if (require.main === module)
  main().catch(e => {
    console.error(e)
    process.exit(1)
  })
