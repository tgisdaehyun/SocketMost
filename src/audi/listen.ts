// (1) Join the ring and log every control message the OS8104A hands us.
// The OS8104A filters by its own logical/group/broadcast address, so this sees
// messages addressed to this node only (not a promiscuous sniffer).
//
//   npx ts-node src/audi/listen.ts [--node 0x0110] [--group 0x22] [--profile default|audi-f033]
//        [--log-dir logs] [--lock-timeout 10000] [--master]
//        [--allow-tx --fblock-ids "none"|"<hex bytes>"]
//
// Without --allow-tx nothing is transmitted, including NetBlock answers; the
// NetworkMaster may then keep re-querying this node (logged).
import {
  NdjsonLog,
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
import { hex4 } from './names'

async function main(): Promise<void> {
  const args = parseArgs()
  const opts = nodeOptionsFromArgs(args)
  const allowTx = flag(args, 'allow-tx')
  const log = new NdjsonLog('listen', (args['log-dir'] as string) || 'logs')
  log.write({ event: 'start', opts, allowTx })

  const os = openDriver(opts)
  const rx = new RxAssembler(os, log)
  const tx = new TxQueue(os, allowTx, log)
  if (allowTx && args['fblock-ids'] !== undefined) {
    const ids = parseByteList(args['fblock-ids'])
    attachFBlockIdsResponder(rx, tx, ids, r =>
      log.write({ event: 'fblockids-request', from: hex4(r.src) }),
    )
  }

  const { Os8104Events } = require('../modules/Messages') as typeof import('../modules/Messages')
  let initialLogged = false
  os.on(Os8104Events.Locked, () => {
    initialLogged = true
    log.write({
      event: 'locked',
      nodePosition: os.getNodePosition(),
      maxPosition: os.getMaxPosition(),
    })
  })
  os.on(Os8104Events.Unlocked, () => {
    log.write({ event: 'unlocked' })
  })

  const locked = await waitForLock(os, num(args, 'lock-timeout', 10000))
  if (!locked && !initialLogged) {
    log.write({
      event: 'waiting-for-ring',
      nodePosition: null,
      maxPosition: null,
    })
  }

  await shutdownOnSignal(() => {
    log.write({ event: 'stop' })
    log.close()
  })
}

main().catch(e => {
  console.error(e)
  process.exit(1)
})
