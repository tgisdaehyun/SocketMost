// (5) Emulate the Audi MOST25 External Amplifier Sink (FBlock 0x22/01) on
// OS8104A, optionally co-hosted alongside FBlock 0xCA/01 (F033 DigitalTV source).
//
// Based on the 2026-12-20 MMI3GApplication + MOST25F033 + OS8104A discrete 5.1
// extraction design:
//   - Reports FBlockType 0x0CFD = 0x31 (Bose 6000) or 0x30 (B&O)
//   - Reports Sink 1 (4B Stereo PCM) and Sink 5 (12B Discrete 5.1 AE51)
//   - On Connect (0x111): unmutes OS8104A I2S out (0x82 bSDC1 <- 0xD3, /MT=1,
//     /TCE=1 64*Fs Philips I2S) and programs Upper-Half MRT (0x44..0x7F):
//       SX0 (0x47,0x4F / 0x67,0x6F) <- c0..c3  (PiMost HAT PCM_DIN BCM 20!)
//       SX2 (0x45,0x4D / 0x65,0x6D) <- c4..c7  (C / LFE when SinkNr=0x05)
//       SX3 (0x44,0x4C / 0x64,0x6C) <- c8..c11 (RL / RR when SinkNr=0x05)
//     with lower 16-bit padding slots filled with 0xF8 (zero-fill).
//   - On DisConnect (0x112): clears all SX0/SX2/SX3 MRT slots to 0xF8.
//   - Handles Mute (0x114), Volume (0x400), Bass/Treble/Balance/Fader (0x200..0x202).
//
//   npx ts-node src/audi/amp-sink-emu.ts [--allow-tx] [--with-f033]
//        [--amp-type bose|bando|0x31] [--node 0x0101] [--group 0x02]
//        [--profile audi-f033|default] [--log-dir logs]
import type { OS8104A } from '../driver/OS8104A'
import { Registers } from '../driver/Registers'
import { Os8104Events } from '../modules/Messages'
import {
  NdjsonLog,
  Reply,
  RxAssembler,
  TxQueue,
  attachFBlockIdsResponder,
  flag,
  nodeOptionsFromArgs,
  num,
  openDriver,
  parseArgs,
  parseByteList,
  shutdownOnSignal,
  waitForLock,
} from './common'
import { startF033Emulator } from './f033-emu'
import { bytesHex, hex2, hex4 } from './names'

const FB_AMP = 0x22
const INST_AMP = 0x01

const MRT_ZERO_FILL = 0xf8
const SDC1_I2S_UNMUTE = 0xd3
const SDC1_I2S_MUTE = 0xd2

// Hardware-verified on PiMost V3 HAT (2026-12-21 optical loopback):
//   - Pi PCM_DIN (BCM 20, ALSA hw:PiMost,1) is wired to OS8104A SX1 (Pin 36) at 32*Fs (bSDC2=0x40):
//     Upper-Half MRT locations [0x46, 0x56, 0x66, 0x76].
//   - Custom 5.1 F033 3xI2S tap uses 64*Fs (bSDC2=0x64) on SX0, SX2, SX3.
const SX1_32FS_PIMOST = [0x46, 0x56, 0x66, 0x76] as const
const SX0_DATA = [0x47, 0x4f, 0x67, 0x6f] as const
const SX0_PAD = [0x57, 0x5f, 0x77, 0x7f] as const
const SX2_DATA = [0x45, 0x4d, 0x65, 0x6d] as const
const SX2_PAD = [0x55, 0x5d, 0x75, 0x7d] as const
const SX3_DATA = [0x44, 0x4c, 0x64, 0x6c] as const
const SX3_PAD = [0x54, 0x5c, 0x74, 0x7c] as const

const ALL_MRT_SLOTS = Array.from({ length: 64 }, (_, i) => 0x40 + i)

export type SinkOutMode = 'pimost-sx1' | 'discrete-64fs'

export type AmpSinkConfig = {
  allowTx: boolean
  fblockType: number // 0x31 Bose 6000, 0x30 B&O
  sinkMode?: SinkOutMode // default 'pimost-sx1' (32*Fs -> SX1 BCM 20); 'discrete-64fs' -> SX0/SX2/SX3
  fblockIds?: number[] // omit when attachFBlockIdsResponder is already registered by F033
}

export function attachAmpSinkHandlers(
  os: OS8104A,
  rx: RxAssembler,
  tx: TxQueue,
  log: NdjsonLog,
  cfg: AmpSinkConfig,
) {
  const { allowTx, fblockType } = cfg
  if (cfg.fblockIds && cfg.fblockIds.length > 0) {
    attachFBlockIdsResponder(rx, tx, cfg.fblockIds, r =>
      log.write({ event: 'fblockids-request', from: hex4(r.src), inst: hex2(r.instanceID) }),
    )
  }

  let activeSink: number | null = null
  let activeChannels: number[] = []
  let muted = false
  let volume = 0x10
  const tone = new Map<number, number[]>()

  const sinkMode: SinkOutMode = cfg.sinkMode ?? 'pimost-sx1'

  const clearMrt = () => {
    if (!allowTx) return
    for (const addr of ALL_MRT_SLOTS) {
      os.writeReg(addr, [MRT_ZERO_FILL])
    }
  }

  const routeSinkChannels = (sinkNr: number, channels: number[]) => {
    if (!allowTx) return
    clearMrt()
    if (sinkMode === 'pimost-sx1') {
      os.writeReg(Registers.REG_bSDC2, [Registers.bSDC2_SCK_32F])
      for (let i = 0; i < 4 && i < channels.length; i++) {
        os.writeReg(SX1_32FS_PIMOST[i], [channels[i]])
      }
    } else {
      os.writeReg(Registers.REG_bSDC2, [0x64])
      for (let i = 0; i < 4 && i < channels.length; i++) {
        os.writeReg(SX0_DATA[i], [channels[i]])
      }
      if (sinkNr === 0x05 && channels.length >= 12) {
        for (let i = 0; i < 4; i++) {
          os.writeReg(SX2_DATA[i], [channels[4 + i]])
          os.writeReg(SX3_DATA[i], [channels[8 + i]])
        }
      }
    }
    os.writeReg(Registers.REG_bSDC3, [0x00])
    os.writeReg(Registers.REG_bSDC1, [muted ? SDC1_I2S_MUTE : SDC1_I2S_UNMUTE])
  }

  const reply = (to: number, fktID: number, data: number[], opType = 0xc) =>
    tx.send({
      target: to,
      fBlockID: FB_AMP,
      instanceID: INST_AMP,
      fktID,
      opType,
      data,
    })

  rx.onReply((r: Reply) => {
    if (r.fBlockID !== FB_AMP) return
    if (r.opType === 0xc || r.opType === 0xf) return
    if (r.instanceID !== INST_AMP && r.instanceID !== 0x00) return

    const d = [...r.data]
    void (async () => {
      switch (r.fktID) {
        case 0x000: // FktIDs.Get -> compact bitmap/list header for core 0x22 functions
          await reply(r.src, 0x000, [0x00, 0x11, 0x01, 0x11, 0x11, 0x12, 0x11, 0x42, 0x00, 0x40, 0x0c, 0xfd])
          return
        case 0xcfd: // FBlockType -> 0x31 (Bose) or 0x30 (B&O)
          await reply(r.src, 0xcfd, [fblockType])
          return
        case 0x116: // StreamDataInfo: 0 sources, 2 sinks (Sink 1 = 4B, Sink 5 = 12B)
          await reply(r.src, 0x116, [0x00, 0x02, 0x01, 0x05])
          return
        case 0x110: {
          // SinkInfo(sinkNr): [sinkNr, resolution=0x02(16-bit), blockWidth, contentType, channels]
          const sinkNr = d[0] ?? 0x01
          if (sinkNr === 0x01) {
            await reply(r.src, 0x110, [0x01, 0x02, 0x04, 0x00, 0x02])
          } else if (sinkNr === 0x05) {
            // 12B discrete 5.1 ("AE51": 6 channels * 16-bit = 12 bytes/frame)
            await reply(r.src, 0x110, [0x05, 0x02, 0x0c, 0x41, 0x45, 0x35, 0x31, 0x06])
          } else {
            await reply(r.src, 0x110, [0x0a, sinkNr], 0xf) // Error: invalid sink
          }
          return
        }
        case 0x111: {
          // Connect(sinkNr, sinkDelay, c0..cN)
          const sinkNr = d[0] ?? 0x01
          const sinkDelay = d[1] ?? 0x00
          const channels = d.slice(2)
          activeSink = sinkNr
          activeChannels = channels
          routeSinkChannels(sinkNr, channels)
          log.write({
            event: 'amp-connect',
            sinkNr,
            sinkDelay,
            channels: bytesHex(channels),
          })
          // Reply fits in 12 bytes for Sink 1 (6B); for Sink 5 (14B) send Status header or segmented
          if (2 + channels.length <= 12) {
            await reply(r.src, 0x111, [sinkNr, sinkDelay, ...channels])
          } else {
            await tx.send({
              target: r.src,
              fBlockID: FB_AMP,
              instanceID: INST_AMP,
              fktID: 0x111,
              opType: 0xc,
              telId: 1,
              data: [0x00, sinkNr, sinkDelay, ...channels.slice(0, 9)],
            })
            await tx.send({
              target: r.src,
              fBlockID: FB_AMP,
              instanceID: INST_AMP,
              fktID: 0x111,
              opType: 0xc,
              telId: 3,
              data: [0x01, ...channels.slice(9)],
            })
          }
          return
        }
        case 0x112: {
          // DisConnect(sinkNr)
          const sinkNr = d[0] ?? activeSink ?? 0x01
          clearMrt()
          activeSink = null
          activeChannels = []
          log.write({ event: 'amp-disconnect', sinkNr })
          await reply(r.src, 0x112, [sinkNr])
          return
        }
        case 0x114: {
          // Mute / SinkName depending on opType (Get with [sinkNr] vs Set/StartResult mute)
          if (r.opType === 0x1 && d.length === 1 && (d[0] === 1 || d[0] === 5)) {
            const label = d[0] === 5 ? [0x05, 0x41, 0x45, 0x35, 0x31] : [0x01, 0x50, 0x43, 0x4d, 0x32]
            await reply(r.src, 0x114, label)
            return
          }
          muted = (d[0] ?? 0) !== 0
          if (allowTx) {
            os.writeReg(Registers.REG_bSDC1, [muted ? SDC1_I2S_MUTE : SDC1_I2S_UNMUTE])
          }
          log.write({ event: 'amp-mute', muted, raw: bytesHex(d) })
          await reply(r.src, 0x114, d.length ? d : [muted ? 1 : 0])
          return
        }
        case 0x400: {
          // Volume
          if (d.length > 0 && r.opType !== 0x1) volume = d[0]
          log.write({ event: 'amp-volume', volume, op: r.opType })
          await reply(r.src, 0x400, d.length && r.opType !== 0x1 ? d : [volume])
          return
        }
        case 0x200:
        case 0x201:
        case 0x202: {
          if (d.length > 0 && r.opType !== 0x1) tone.set(r.fktID, d)
          const cur = tone.get(r.fktID) ?? [0x00]
          log.write({ event: 'amp-tone', fkt: r.fktID.toString(16), val: bytesHex(cur) })
          await reply(r.src, r.fktID, cur)
          return
        }
        default:
          log.write({
            event: 'amp-unhandled',
            fkt: r.fktID.toString(16),
            op: r.opType.toString(16),
            data: bytesHex(d),
          })
      }
    })()
  })

  os.on(Os8104Events.Unlocked, () => {
    activeSink = null
    activeChannels = []
  })

  return {
    activeSink: () => activeSink,
    activeChannels: () => [...activeChannels],
    clearMrt,
  }
}

async function main(): Promise<void> {
  const args = parseArgs()
  const allowTx = flag(args, 'allow-tx')
  const withF033 = flag(args, 'with-f033')
  const ampTypeArg = String(args['amp-type'] ?? 'bose').toLowerCase()
  const sinkMode: SinkOutMode =
    args['sink-mode'] === 'discrete-64fs' ? 'discrete-64fs' : 'pimost-sx1'
  const fblockType =
    ampTypeArg === 'bando' || ampTypeArg === 'bo'
      ? 0x30
      : ampTypeArg === 'bose'
        ? 0x31
        : num(args, 'amp-type', 0x31)

  const opts = nodeOptionsFromArgs(args, {
    nodeAddress: withF033 ? 0x0101 : 0x0122,
    groupAddress: 0x02,
    profile: 'audi-f033',
  })
  if (opts.master) throw new Error('amp-sink-emu is a timing slave; do not pass --master')

  const defaultIds = withF033 ? [0xca, 0x01, 0x22, 0x01] : [0x22, 0x01]
  const fblockIds =
    args['fblock-ids'] !== undefined ? parseByteList(args['fblock-ids']) : defaultIds

  const log = new NdjsonLog('amp-sink-emu', (args['log-dir'] as string) || 'logs')
  log.write({
    event: 'start',
    opts,
    allowTx,
    withF033,
    fblockType: hex2(fblockType),
    fblockIds: bytesHex(fblockIds),
  })

  const os = openDriver(opts)
  let f033Release: (() => Promise<void>) | null = null

  if (withF033) {
    const f033 = startF033Emulator(os, log, {
      allowTx,
      route: [0x49, 0x59, 0x69, 0x79],
      srcDelay: 0x01,
      fblockIds,
      profile: opts.profile,
    })
    f033Release = f033.release
    attachAmpSinkHandlers(os, f033.rx, f033.tx, log, { allowTx, fblockType, sinkMode })
  } else {
    const rx = new RxAssembler(os, log)
    const tx = new TxQueue(os, allowTx, log)
    attachAmpSinkHandlers(os, rx, tx, log, { allowTx, fblockType, sinkMode, fblockIds })
  }

  const locked = await waitForLock(os, num(args, 'lock-timeout', 15000))
  log.write({
    event: locked ? 'locked' : 'no-lock',
    nodePosition: locked ? os.getNodePosition() : null,
    maxPosition: locked ? os.getMaxPosition() : null,
  })

  await shutdownOnSignal(async () => {
    if (f033Release) await f033Release()
    log.write({ event: 'stop' })
    log.close()
  })
}

if (require.main === module)
  main().catch(e => {
    console.error(e)
    process.exit(1)
  })
