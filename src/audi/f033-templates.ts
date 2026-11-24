// Response templates of the Audi MOST25 TV-tuner converter (STM32F030 +
// OS8104A, dump MOST25F033C8T6.bin), decoded from ROM 0x08003C54..0x08003FB4.
// Source table: ~/work/most25f033-6-analysis/most-response-templates.csv.
// All are sent from FBlock 0xCA inst 0x01 to the requesting node. `tel` is the
// TelID; segmented C06 payloads already start with their segment counter.
// These are ROM templates, not a bus capture.

export type Tpl = { fkt: number; op: number; tel: number; data: number[] }

const h = (s: string): number[] => (s ? s.split(' ').map(x => parseInt(x, 16)) : [])

// NetBlock.FBlockIDs.Status payload advertised by the converter (0x08003C54).
export const F033_FBLOCK_IDS = h('CA 01 06 57')

const C06_BLOCK: Tpl[] = [
  { fkt: 0xc06, op: 0xc, tel: 1, data: h('00 00 00 AA 02 00 00 00 00 50 00 41') },
  { fkt: 0xc06, op: 0xc, tel: 2, data: h('01 00 4C 00 00 00 00 50 00 41 00 4C') },
  { fkt: 0xc06, op: 0xc, tel: 2, data: h('02 00 00 0C 00 25 01 01 01 00 00 00') },
  { fkt: 0xc06, op: 0xc, tel: 2, data: h('03 00 00 00 00 00 00 99 99 99 99 00') },
  { fkt: 0xc06, op: 0xc, tel: 2, data: h('04 59 16 90 E8 89 C6 98 91 8F 93 51') },
  { fkt: 0xc06, op: 0xc, tel: 3, data: h('05 65 00 20 00 20 00 20 00 00 00') },
]

export const F033_D23: Tpl[] = [
  { fkt: 0xd23, op: 0xc, tel: 0, data: h('22') },
  ...C06_BLOCK,
  { fkt: 0x001, op: 0x1, tel: 0, data: h('00 00 AA 02 00 00 00 00 50 00') },
  { fkt: 0xd22, op: 0xc, tel: 0, data: h('22') },
  { fkt: 0xc02, op: 0xc, tel: 0, data: h('01') },
  { fkt: 0xc07, op: 0xc, tel: 0, data: h('00 01') },
  { fkt: 0xc08, op: 0xc, tel: 0, data: h('00') },
  { fkt: 0xc0a, op: 0xc, tel: 0, data: h('00') },
  { fkt: 0xc03, op: 0xc, tel: 0, data: h('22') },
  { fkt: 0xc03, op: 0xc, tel: 0, data: h('22') },
  { fkt: 0xd36, op: 0xc, tel: 0, data: [] },
  { fkt: 0x001, op: 0x1, tel: 0, data: [] },
  { fkt: 0x001, op: 0x2, tel: 0, data: [] },
]

export const F033_20B = (value: 0 | 1): Tpl[] => [
  { fkt: 0x20b, op: 0xb, tel: 0, data: [] },
  { fkt: 0x20b, op: 0xc, tel: 0, data: [value] },
  { fkt: 0x20a, op: 0xc, tel: 0, data: [value] },
]

export const F033_C05: Tpl[] = [
  { fkt: 0xc05, op: 0xb, tel: 0, data: [] },
  ...C06_BLOCK,
  { fkt: 0xc05, op: 0xc, tel: 0, data: h('01') },
]

// 101 Allocate result as sent by the converter: SrcNr 01, SrcDelay 01, channel
// list 00 01 02 03 (fixed in ROM). The emulator replaces the channel list with
// the channels actually granted by the timing master.
export const F033_ALLOCATE_RESULT = h('01 01 00 01 02 03')
export const F033_DEALLOCATE_RESULT = h('01')
