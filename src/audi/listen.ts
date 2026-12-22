// (1) Join the ring and log every control message the OS8104A hands us.
// The OS8104A filters by its own logical/group/broadcast address, so this sees
// messages addressed to this node only (not a promiscuous sniffer).
//
//   npx ts-node src/audi/listen.ts [--node 0x0110] [--group 0x22] [--profile default|audi-f033]
//        [--log-dir logs] [--lock-timeout 10000] [--master]
//        [--allow-tx --fblock-ids "none"|"<hex bytes>"]
//        [--telemetry-port 17020] [--telemetry-sock /run/pimost-f033.sock]
//
// Without --allow-tx nothing is transmitted, including NetBlock answers; the
// NetworkMaster may then keep re-querying this node (logged).
import {
  NdjsonLog,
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
import { bytesHex, hex2, hex4 } from './names'

async function main(): Promise<void> {
  const args = parseArgs()
  const opts = nodeOptionsFromArgs(args)
  const allowTx = flag(args, 'allow-tx')
  const ids =
    args['fblock-ids'] !== undefined ? parseByteList(args['fblock-ids']) : undefined
  if (ids !== undefined) {
    assertNoKomoFBlock(ids)
  }

  const telemetryOpts = telemetryOptionsFromArgs(args)
  let telemetry: TelemetryServer | undefined
  if (telemetryOpts.port !== undefined || telemetryOpts.sockPath !== undefined) {
    telemetry = new TelemetryServer(telemetryOpts)
    await telemetry.start()
  }

  const log = new NdjsonLog('listen', (args['log-dir'] as string) || 'logs')
  log.write({
    event: 'start',
    opts,
    allowTx,
    telemetryPort: telemetry?.tcpPort() ?? null,
    telemetrySock: telemetryOpts.sockPath ?? null,
  })

  const os = openDriver(opts)
  const rx = new RxAssembler(os, log)
  const tx = new TxQueue(os, allowTx, log)
  if (allowTx && ids !== undefined) {
    attachFBlockIdsResponder(rx, tx, ids, r =>
      log.write({ event: 'fblockids-request', from: hex4(r.src) }),
    )
  }

  if (telemetry) {
    rx.onReply(r => {
      if (r.fBlockID !== 0xca) return
      telemetry?.broadcast({
        event: 'ca-event',
        kind: describeCaKind(r.fktID),
        src: hex4(r.src),
        inst: hex2(r.instanceID),
        fkt: r.fktID.toString(16).padStart(3, '0'),
        op: r.opType.toString(16),
        data: bytesHex(r.data),
      })
    })
  }

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { Os8104Events } = require('../modules/Messages') as typeof import('../modules/Messages')
  let initialLogged = false
  os.on(Os8104Events.Locked, () => {
    initialLogged = true
    const nodePosition = os.getNodePosition()
    const maxPosition = os.getMaxPosition()
    log.write({
      event: 'locked',
      nodePosition,
      maxPosition,
    })
    telemetry?.updateState({ locked: true, nodePosition, maxPosition }, 'locked')
  })
  os.on(Os8104Events.Unlocked, () => {
    log.write({ event: 'unlocked' })
    telemetry?.updateState(
      { locked: false, nodePosition: null, maxPosition: null, allocatedChannels: null },
      'unlocked',
    )
  })

  const locked = await waitForLock(os, num(args, 'lock-timeout', 10000))
  if (!locked && !initialLogged) {
    log.write({
      event: 'waiting-for-ring',
      nodePosition: null,
      maxPosition: null,
    })
  }

  await shutdownOnSignal(async () => {
    await telemetry?.close()
    log.write({ event: 'stop' })
    log.close()
  })
}

main().catch(e => {
  console.error(e)
  process.exit(1)
})
