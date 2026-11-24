// (3) Read-only capability queries to the AudioAmplifier FBlock (0x22), i.e.
// the amplifier inside the C7 56 Radio (RU). Only Get (op 1) requests are
// sent. Answers open questions from the static analysis:
//   U5  FBlockType 0xCFD (RU_BASIC 0x22 / RU_STD 0x23 in MMI3G CAmpLC)
//   U28 SinkInfo/StreamDataInfo for sinks 1..9 (MMI ROM: 4,2,2,2,12,14,14,6,8 bytes)
//
//   npx ts-node src/audi/amp-query.ts --allow-tx (--inventory inventory.json | --target 0x0400+pos --inst 0x01)
//        [--fblock 0x22] [--sinks 9] [--extra "0x450:01,0x202"] [--timeout 500] [--out amp-query.json]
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
  parseByteList,
  waitForLock,
} from './common'
import { bytesHex, fktName, hex2, hex4, opName } from './names'

type Query = { fkt: number; data: number[] }
type Result = Query & { name: string; op?: string; reply?: string; ascii?: string; error?: string }

function findInInventory(file: string, fblock: number): { target: number; inst: number } {
  const inv = JSON.parse(fs.readFileSync(file, 'utf8'))
  for (const n of inv.nodes ?? []) {
    for (const f of n.fblocks ?? []) {
      if (parseInt(f.fb, 16) === fblock)
        return { target: parseInt(n.physical, 16), inst: parseInt(f.inst, 16) }
    }
  }
  throw new Error(`FBlock ${hex2(fblock)} not found in ${file}`)
}

function printable(b: Buffer): string {
  return Array.from(b, c => (c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : '.')).join('')
}

async function main(): Promise<void> {
  const args = parseArgs()
  if (!flag(args, 'allow-tx')) {
    console.error('amp-query transmits Get requests; add --allow-tx to run')
    process.exit(2)
  }
  const fblock = num(args, 'fblock', 0x22)
  const loc = args.inventory
    ? findInInventory(String(args.inventory), fblock)
    : { target: num(args, 'target', -1), inst: num(args, 'inst', 0x01) }
  if (loc.target < 0) throw new Error('need --inventory or --target')

  const queries: Query[] = [
    { fkt: 0x000, data: [] }, // FktIDs: implemented functions
    { fkt: 0xcfd, data: [] }, // FBlockType (MMI3G uses it for amp type)
    { fkt: 0x116, data: [] }, // StreamDataInfo: source/sink numbers
  ]
  const sinks = num(args, 'sinks', 9)
  for (let s = 1; s <= sinks; s++) {
    queries.push({ fkt: 0x110, data: [s] }) // SinkInfo
    queries.push({ fkt: 0x114, data: [s] }) // SinkName
  }
  if (typeof args.extra === 'string')
    for (const item of args.extra.split(',').filter(Boolean)) {
      const [f, d] = item.split(':')
      queries.push({ fkt: parseInt(f, 16), data: parseByteList(d) })
    }

  const opts = nodeOptionsFromArgs(args)
  const log = new NdjsonLog('amp-query', (args['log-dir'] as string) || 'logs')
  const os = openDriver(opts)
  const rx = new RxAssembler(os, log)
  const tx = new TxQueue(os, true, log)
  if (!(await waitForLock(os, num(args, 'lock-timeout', 10000)))) {
    log.write({ event: 'no-lock' })
    process.exit(1)
  }
  const timeout = num(args, 'timeout', 500)
  const results: Result[] = []
  for (const q of queries) {
    const r: Result = { ...q, name: fktName(q.fkt) }
    const wait = rx.waitFor({ fBlockID: fblock, fktID: q.fkt }, timeout)
    await tx.send({ target: loc.target, fBlockID: fblock, instanceID: loc.inst, fktID: q.fkt, opType: 0x1, data: q.data })
    const rep = await wait
    if (!rep) r.error = 'timeout'
    else {
      r.op = opName(rep.opType)
      r.reply = bytesHex(rep.data)
      r.ascii = printable(rep.data)
      if (rep.opType === 0xf) r.error = 'error reply'
    }
    log.write({ event: 'result', ...r })
    results.push(r)
  }
  const out = (args.out as string) || 'amp-query.json'
  fs.writeFileSync(
    out,
    JSON.stringify({ target: hex4(loc.target), fblock: hex2(fblock), inst: hex2(loc.inst), results }, null, 2),
  )
  console.error(`[amp-query] wrote ${out}`)
  log.close()
  process.exit(0)
}

main().catch(e => {
  console.error(e)
  process.exit(1)
})
