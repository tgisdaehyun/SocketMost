// Shared helpers for the Audi MMI 3G MOST25 tools (listen / inventory /
// amp-query / f033-emu). Hardware access goes through the existing OS8104A
// driver. Every transmission is gated by --allow-tx: without it a tool only
// receives and logs.
import '../log'
import fs from 'fs'
import net from 'net'
import path from 'path'
import type { OS8104A } from '../driver/OS8104A'
import { type RegisterProfile } from '../driver/RegisterConfig'
import { MostRxMessage, Os8104Events } from '../modules/Messages'
import { bytesHex, fblockName, fktName, hex2, hex4, opName } from './names'

export type Args = Record<string, string | boolean>

export function parseArgs(argv = process.argv.slice(2)): Args {
  const out: Args = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const eq = a.indexOf('=')
    if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1)
    else if (i + 1 < argv.length && !argv[i + 1].startsWith('--'))
      out[a.slice(2)] = argv[++i]
    else out[a.slice(2)] = true
  }
  return out
}

export function num(args: Args, key: string, def: number): number {
  const v = args[key]
  if (v === undefined || v === true) return def
  const n = Number(v)
  if (!Number.isFinite(n)) throw new Error(`--${key} is not a number: ${v}`)
  return n
}

export function flag(args: Args, key: string): boolean {
  return args[key] === true || args[key] === 'true' || args[key] === '1'
}

// ---------------------------------------------------------------- logging
export class NdjsonLog {
  private stream: fs.WriteStream | null
  private t0 = Date.now()

  constructor(tool: string, dir?: string) {
    if (dir) {
      fs.mkdirSync(dir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const file = path.join(dir, `${tool}-${stamp}.ndjson`)
      this.stream = fs.createWriteStream(file, { flags: 'a' })
      console.error(`[${tool}] logging to ${file}`)
    } else {
      this.stream = null
    }
  }

  write(rec: Record<string, unknown>): void {
    const line = JSON.stringify({ t: (Date.now() - this.t0) / 1000, ...rec })
    console.log(line)
    this.stream?.write(line + '\n')
  }

  close(): void {
    this.stream?.end()
  }
}

export function describeRx(m: MostRxMessage): Record<string, unknown> {
  return {
    dir: 'rx',
    type: m.type,
    src: hex4((m.sourceAddrHigh << 8) | m.sourceAddrLow),
    fb: hex2(m.fBlockID),
    inst: hex2(m.instanceID),
    fkt: m.fktID.toString(16).padStart(3, '0'),
    op: m.opType.toString(16),
    tel: m.telID,
    len: m.telLen,
    data: bytesHex(m.data.subarray(0, m.telLen)),
    name: `${fblockName(m.fBlockID)}.${fktName(m.fktID)}.${opName(m.opType)}`,
  }
}

// ---------------------------------------------------------------- driver
export type NodeOptions = {
  nodeAddress: number
  groupAddress: number
  master: boolean
  profile: RegisterProfile
}

export function nodeOptionsFromArgs(
  args: Args,
  defaults: Partial<NodeOptions> = {},
): NodeOptions {
  const profile = (args.profile as RegisterProfile) ?? defaults.profile ?? 'default'
  if (profile !== 'default' && profile !== 'audi-f033')
    throw new Error(`unknown --profile ${profile}`)
  return {
    nodeAddress: num(args, 'node', defaults.nodeAddress ?? 0x0110),
    groupAddress: num(args, 'group', defaults.groupAddress ?? 0x22),
    master: flag(args, 'master') || (defaults.master ?? false),
    profile,
  }
}

export function openDriver(o: NodeOptions): OS8104A {
  // Loaded lazily so the protocol helpers can be tested without SPI/GPIO.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { OS8104A: Driver } = require('../driver/OS8104A') as typeof import('../driver/OS8104A')
  // freq argument is unused by the driver; 44 documents the Audi ring rate.
  return new Driver(o.nodeAddress, o.groupAddress, 44, o.master, o.profile)
}

export function waitForLock(os: OS8104A, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      os.removeListener(Os8104Events.Locked, onLock)
      resolve(false)
    }, timeoutMs)
    const onLock = () => {
      clearTimeout(timer)
      resolve(true)
    }
    os.once(Os8104Events.Locked, onLock)
  })
}

// ---------------------------------------------------------------- transmit
export type TxMessage = {
  target: number
  fBlockID: number
  instanceID: number
  fktID: number
  opType: number
  data: number[]
  telId?: number // 0 single; 1 first, 2 continue, 3 last (payload already carries the counter byte)
}

// Serialises control-message transmission: the OS8104A has a single transmit
// buffer, so the next message waits for the TX interrupt (or a timeout).
export class TxQueue {
  private q: (
    | { msg: TxMessage; done: (ok: boolean) => void }
    | { fn: () => Promise<unknown>; done: (v: unknown) => void }
  )[] = []
  private busy = false

  constructor(
    private os: OS8104A,
    private allowTx: boolean,
    private log: NdjsonLog,
    private gapMs = 5,
  ) {}

  send(msg: TxMessage): Promise<boolean> {
    if (msg.data.length > 12)
      throw new Error('single MOST25 telegram carries at most 12 data bytes')
    return new Promise(done => {
      this.q.push({ msg, done })
      void this.pump()
    })
  }

  // Runs fn with the transmit buffer reserved (e.g. Resource Allocate, which
  // writes mXCMB directly through the driver).
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>(done => {
      this.q.push({ fn, done: (v: unknown) => done(v as T) })
      void this.pump()
    })
  }

  private async pump(): Promise<void> {
    if (this.busy) return
    this.busy = true
    while (this.q.length) {
      const item = this.q.shift()!
      if ('fn' in item) {
        item.done(await item.fn())
        continue
      }
      const { msg, done } = item
      this.log.write({
        dir: this.allowTx ? 'tx' : 'tx-blocked',
        dst: hex4(msg.target),
        fb: hex2(msg.fBlockID),
        inst: hex2(msg.instanceID),
        fkt: msg.fktID.toString(16).padStart(3, '0'),
        op: msg.opType.toString(16),
        tel: msg.telId ?? 0,
        data: bytesHex(msg.data),
        name: `${fblockName(msg.fBlockID)}.${fktName(msg.fktID)}.${opName(msg.opType)}`,
      })
      if (!this.allowTx) {
        done(false)
        continue
      }
      const sent = new Promise<void>(res => {
        const t = setTimeout(res, 150)
        this.os.once(Os8104Events.MessageSent, () => {
          clearTimeout(t)
          res()
        })
      })
      this.os.sendControlMessage(
        {
          targetAddressHigh: (msg.target >> 8) & 0xff,
          targetAddressLow: msg.target & 0xff,
          fBlockID: msg.fBlockID,
          instanceID: msg.instanceID,
          fktID: msg.fktID,
          opType: msg.opType,
          data: msg.data,
        },
        msg.telId ?? 0,
      )
      await sent
      await new Promise(r => setTimeout(r, this.gapMs))
      done(true)
    }
    this.busy = false
  }
}

// ---------------------------------------------------------------- receive
export type Reply = {
  src: number
  fBlockID: number
  instanceID: number
  fktID: number
  opType: number
  data: Buffer
}

// Reassembles segmented control messages (telID 1/2/3, first data byte is the
// segment counter) and hands complete replies to listeners.
export class RxAssembler {
  private partial = new Map<string, Buffer[]>()
  private listeners: ((r: Reply, raw: MostRxMessage) => void)[] = []

  constructor(os: OS8104A, log: NdjsonLog) {
    os.on(Os8104Events.MostMessageRx, (m: MostRxMessage) => {
      log.write(describeRx(m))
      const src = (m.sourceAddrHigh << 8) | m.sourceAddrLow
      const body = m.data.subarray(0, m.telLen)
      const key = `${src}:${m.fBlockID}:${m.instanceID}:${m.fktID}:${m.opType}`
      let complete: Buffer | null = null
      if (m.telID === 0) complete = Buffer.from(body)
      else if (m.telID === 1) this.partial.set(key, [body.subarray(1)])
      else if (m.telID === 2) this.partial.get(key)?.push(body.subarray(1))
      else if (m.telID === 3) {
        const parts = this.partial.get(key)
        if (parts) {
          parts.push(body.subarray(1))
          complete = Buffer.concat(parts)
        }
        this.partial.delete(key)
      }
      if (!complete) return
      const r: Reply = {
        src,
        fBlockID: m.fBlockID,
        instanceID: m.instanceID,
        fktID: m.fktID,
        opType: m.opType,
        data: complete,
      }
      for (const l of [...this.listeners]) l(r, m)
    })
  }

  onReply(l: (r: Reply, raw: MostRxMessage) => void): () => void {
    this.listeners.push(l)
    return () => {
      this.listeners = this.listeners.filter(x => x !== l)
    }
  }

  // Waits for a Status/Result/Error reply to a request.
  waitFor(
    match: { src?: number; fBlockID: number; fktID: number; instanceID?: number },
    timeoutMs: number,
  ): Promise<Reply | null> {
    return new Promise(resolve => {
      const off = this.onReply(r => {
        if (r.fBlockID !== match.fBlockID || r.fktID !== match.fktID) return
        if (match.src !== undefined && r.src !== match.src) return
        if (match.instanceID !== undefined && r.instanceID !== match.instanceID) return
        if (![0xc, 0xd, 0xf, 0x9].includes(r.opType)) return
        clearTimeout(t)
        off()
        resolve(r)
      })
      const t = setTimeout(() => {
        off()
        resolve(null)
      }, timeoutMs)
    })
  }
}

export const FBLOCK_KOMO = 0xd7

// Guard against ever advertising FBlock 0xD7 (KOMO / Instrument Cluster) on an
// Audi ring, where colliding with J285 Kombi disrupts cluster MOST traffic.
export function assertNoKomoFBlock(payload: number[]): void {
  for (let i = 0; i < payload.length; i += 2) {
    if (payload[i] === FBLOCK_KOMO) {
      throw new Error(
        'Refusing to advertise FBlock 0xD7 (KOMO): reserved for instrument cluster',
      )
    }
  }
}

// NetBlock.FBlockIDs responder: a node that joins the ring is queried by the
// NetworkMaster; answering keeps the master from retrying.
// `payload` is the FBlockID/InstID byte list to report (e.g. CA 01 06 57).
export function attachFBlockIdsResponder(
  rx: RxAssembler,
  tx: TxQueue,
  payload: number[],
  onRequest?: (r: Reply) => void,
): void {
  assertNoKomoFBlock(payload)
  rx.onReply(r => {
    if (r.fBlockID !== 0x01 || r.fktID !== 0x000 || r.opType !== 0x1) return
    onRequest?.(r)
    void tx.send({
      target: r.src,
      fBlockID: 0x01,
      instanceID: r.instanceID,
      fktID: 0x000,
      opType: 0xc,
      data: payload,
    })
  })
}

// ---------------------------------------------------------------- telemetry
export type TelemetryOptions = {
  port?: number
  sockPath?: string
}

export type TelemetryState = {
  locked: boolean
  nodePosition: number | null
  maxPosition: number | null
  allocatedChannels: number[] | null
}

export function telemetryOptionsFromArgs(args: Args): TelemetryOptions {
  const out: TelemetryOptions = {}
  if (args['telemetry-port'] !== undefined) {
    const p = num(args, 'telemetry-port', -1)
    if (!Number.isInteger(p) || p < 0 || p > 65535) {
      throw new Error(`invalid --telemetry-port: ${args['telemetry-port']}`)
    }
    out.port = p
  }
  if (typeof args['telemetry-sock'] === 'string' && args['telemetry-sock'].length > 0) {
    out.sockPath = args['telemetry-sock']
  }
  return out
}

export function describeCaKind(fktID: number): string {
  switch (fktID) {
    case 0x101:
      return 'audio-allocate'
    case 0x102:
      return 'audio-deallocate'
    case 0x20b:
      return 'tv-source-state'
    case 0xc05:
      return 'tv-status'
    case 0xd23:
      return 'tv-capabilities'
    default:
      return 'tv-key-or-control'
  }
}

// Opt-in local JSON-lines status/telemetry server (127.0.0.1 TCP and/or Unix socket).
export class TelemetryServer {
  private tcpServer: net.Server | null = null
  private unixServer: net.Server | null = null
  private clients = new Set<net.Socket>()
  private state: TelemetryState

  constructor(
    private opts: TelemetryOptions,
    initial: Partial<TelemetryState> = {},
  ) {
    this.state = {
      locked: initial.locked ?? false,
      nodePosition: initial.nodePosition ?? null,
      maxPosition: initial.maxPosition ?? null,
      allocatedChannels: initial.allocatedChannels ?? null,
    }
  }

  private onClient = (sock: net.Socket): void => {
    this.clients.add(sock)
    sock.on('error', () => {
      this.clients.delete(sock)
    })
    sock.on('close', () => {
      this.clients.delete(sock)
    })
    sock.write(
      JSON.stringify({
        ts: Date.now(),
        event: 'snapshot',
        ...this.state,
      }) + '\n',
    )
  }

  async start(): Promise<void> {
    if (this.opts.port !== undefined) {
      const srv = net.createServer(this.onClient)
      await new Promise<void>((resolve, reject) => {
        srv.once('error', reject)
        srv.listen(this.opts.port, '127.0.0.1', () => {
          srv.removeListener('error', reject)
          resolve()
        })
      })
      this.tcpServer = srv
    }
    if (this.opts.sockPath) {
      try {
        fs.unlinkSync(this.opts.sockPath)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      }
      const srv = net.createServer(this.onClient)
      await new Promise<void>((resolve, reject) => {
        srv.once('error', reject)
        srv.listen(this.opts.sockPath!, () => {
          srv.removeListener('error', reject)
          resolve()
        })
      })
      this.unixServer = srv
    }
  }

  tcpPort(): number | null {
    const addr = this.tcpServer?.address()
    return addr && typeof addr === 'object' ? addr.port : null
  }

  getState(): TelemetryState {
    return {
      ...this.state,
      allocatedChannels: this.state.allocatedChannels
        ? [...this.state.allocatedChannels]
        : null,
    }
  }

  updateState(
    patch: Partial<TelemetryState>,
    reason: string,
    extra: Record<string, unknown> = {},
  ): void {
    this.state = {
      ...this.state,
      ...patch,
      allocatedChannels:
        patch.allocatedChannels !== undefined
          ? patch.allocatedChannels
            ? [...patch.allocatedChannels]
            : null
          : this.state.allocatedChannels,
    }
    this.broadcast({ event: 'state', reason, ...extra })
  }

  broadcast(rec: Record<string, unknown>): void {
    if (this.clients.size === 0) return
    const line =
      JSON.stringify({
        ts: Date.now(),
        ...this.state,
        ...rec,
      }) + '\n'
    for (const c of [...this.clients]) {
      try {
        c.write(line)
      } catch {
        this.clients.delete(c)
      }
    }
  }

  async close(): Promise<void> {
    for (const c of [...this.clients]) {
      c.destroy()
    }
    this.clients.clear()
    if (this.tcpServer) {
      const srv = this.tcpServer
      this.tcpServer = null
      await new Promise<void>(resolve => srv.close(() => resolve()))
    }
    if (this.unixServer) {
      const srv = this.unixServer
      this.unixServer = null
      await new Promise<void>(resolve => srv.close(() => resolve()))
      if (this.opts.sockPath) {
        try {
          fs.unlinkSync(this.opts.sockPath)
        } catch {
          // ignore cleanup race
        }
      }
    }
  }
}

export function parseByteList(s: string | boolean | undefined): number[] {
  if (s === undefined || s === true || s === '' || s === 'none') return []
  return String(s)
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(x => {
      const n = parseInt(x, 16)
      if (!Number.isFinite(n) || n < 0 || n > 0xff) throw new Error(`bad byte ${x}`)
      return n
    })
}

export async function shutdownOnSignal(cleanup: () => Promise<void> | void): Promise<void> {
  let done = false
  const handler = async () => {
    if (done) return
    done = true
    await cleanup()
    process.exit(0)
  }
  process.on('SIGINT', handler)
  process.on('SIGTERM', handler)
}
