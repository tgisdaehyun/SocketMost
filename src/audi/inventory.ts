// (2) Ring inventory: ask every node position for its FBlock list
// (NetBlock.FBlockIDs.Get to physical address 0x0400+pos). Read-only on the
// application level, but it transmits, so --allow-tx is required.
//
//   npx ts-node src/audi/inventory.ts --allow-tx [--node 0x0110] [--group 0x22]
//        [--netblock-inst 0x01] [--timeout 400] [--retries 2] [--log-dir logs] [--out inventory.json]
//
// The same request (FBlock 01, inst 01, Fkt 000, Get, to 0x0400+pos) is what the
// MOST25 HUR head-unit firmware sends at 0x0800661E.
import fs from 'fs'
import {
  NdjsonLog,
  RxAssembler,
  TxQueue,
  flag,
  nodeOptionsFromArgs,
  num,
  openDriver,
  parseArgs,
  waitForLock,
} from './common'
import { bytesHex, fblockName, hex2, hex4 } from './names'

type NodeEntry = {
  position: number
  physical: string
  logicalReplyFrom?: string
  fblocks?: { fb: string; inst: string; name: string }[]
  raw?: string
  error?: string
}

async function main(): Promise<void> {
  const args = parseArgs()
  if (!flag(args, 'allow-tx')) {
    console.error('inventory transmits NetBlock.FBlockIDs.Get; add --allow-tx to run')
    process.exit(2)
  }
  const opts = nodeOptionsFromArgs(args)
  const log = new NdjsonLog('inventory', (args['log-dir'] as string) || 'logs')
  const os = openDriver(opts)
  const rx = new RxAssembler(os, log)
  const tx = new TxQueue(os, true, log)
  const inst = num(args, 'netblock-inst', 0x01)
  const timeout = num(args, 'timeout', 400)
  const retries = num(args, 'retries', 2)

  if (!(await waitForLock(os, num(args, 'lock-timeout', 10000)))) {
    log.write({ event: 'no-lock' })
    process.exit(1)
  }
  const own = os.getNodePosition()
  const max = os.getMaxPosition()
  log.write({ event: 'locked', ownPosition: own, maxPosition: max })

  const nodes: NodeEntry[] = []
  for (let pos = 0; pos < max; pos++) {
    const target = 0x0400 + pos
    const entry: NodeEntry = { position: pos, physical: hex4(target) }
    if (pos === own) {
      entry.error = 'self'
      nodes.push(entry)
      continue
    }
    let reply = null
    for (let i = 0; i <= retries && !reply; i++) {
      const wait = rx.waitFor({ fBlockID: 0x01, fktID: 0x000 }, timeout)
      await tx.send({ target, fBlockID: 0x01, instanceID: inst, fktID: 0x000, opType: 0x1, data: [] })
      reply = await wait
    }
    if (!reply) entry.error = 'timeout'
    else if (reply.opType === 0xf) entry.error = `error ${bytesHex(reply.data)}`
    else {
      entry.logicalReplyFrom = hex4(reply.src)
      entry.raw = bytesHex(reply.data)
      entry.fblocks = []
      for (let i = 0; i + 1 < reply.data.length; i += 2)
        entry.fblocks.push({
          fb: hex2(reply.data[i]),
          inst: hex2(reply.data[i + 1]),
          name: fblockName(reply.data[i]),
        })
    }
    log.write({ event: 'node', ...entry })
    nodes.push(entry)
  }

  const out = (args.out as string) || 'inventory.json'
  fs.writeFileSync(out, JSON.stringify({ ownPosition: own, maxPosition: max, nodes }, null, 2))
  console.error(`[inventory] wrote ${out}`)
  for (const n of nodes)
    console.error(
      `pos ${n.position} ${n.physical} ${n.logicalReplyFrom ?? ''} ` +
        (n.fblocks?.map(f => `${f.fb}/${f.inst} ${f.name}`).join(', ') ?? n.error),
    )
  log.close()
  process.exit(0)
}

main().catch(e => {
  console.error(e)
  process.exit(1)
})
