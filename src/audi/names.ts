// Human-readable names for MOST25 identifiers seen on the Audi MMI 3G ring.
// Sources: MOST Book 2nd ed. (Franzis 2011) §4.3.5, MMI3G static analysis
// (CAmpLC FBlock 0x22 function map, CTVHI01Manager FBlock 0xCA/0x42).
// Names are labels for logs only; nothing here changes behaviour.

export const FBLOCK_NAMES: Record<number, string> = {
  0x00: 'INIC/Local',
  0x01: 'NetBlock',
  0x02: 'NetworkMaster',
  0x03: 'ConnectionMaster',
  0x04: 'PowerMaster',
  0x05: 'Vehicle',
  0x06: 'Diagnosis',
  0x22: 'AudioAmplifier',
  0x24: 'AuxIn',
  0x31: 'AudioDiskPlayer',
  0x34: 'DVDChanger',
  0x40: 'AmFmTuner',
  0x42: 'TVTuner',
  0x43: 'DABTuner',
  0x44: 'SDARSTuner',
  0xca: 'Audi DigitalTV (F033 slot)',
  0xf0: 'Audi WavePlayer',
  0xf7: 'Audi ResourcePrioManager',
  0xf8: 'Audi SpeechIO',
}

export const FKT_NAMES: Record<number, string> = {
  0x000: 'FktIDs/FBlockIDs',
  0x001: 'Notification',
  0x002: 'NotificationCheck',
  0x100: 'SourceInfo',
  0x101: 'Allocate',
  0x102: 'DeAllocate',
  0x103: 'SourceActivity',
  0x104: 'SourceName',
  0x108: 'AllocateExt',
  0x110: 'SinkInfo',
  0x111: 'Connect',
  0x112: 'DisConnect',
  0x113: 'Mute',
  0x114: 'SinkName',
  0x116: 'StreamDataInfo',
  0x200: 'BuildConnection',
  0x201: 'RemoveConnection',
  0x202: 'Bass',
  0x203: 'Treble',
  0x400: 'ConnectionTable',
  0x401: 'AvailableChannels',
  0x450: 'InputGainOffset',
  0x467: 'MixerLevel',
  0xa00: 'Configuration',
  0xcfd: 'FBlockType',
  0xd10: 'Volume',
}

// MOST 2.x operation types (MOST 3.0 renames some; see MOST Book §4.2).
export const OP_NAMES: Record<number, string> = {
  0x0: 'Set/Start',
  0x1: 'Get',
  0x2: 'SetGet/StartResult',
  0x3: 'Increment',
  0x4: 'Decrement',
  0x5: 'GetInterface',
  0x6: 'StartResultAck',
  0x7: 'AbortAck',
  0x8: 'StartAck',
  0x9: 'ErrorAck',
  0xa: 'ProcessingAck',
  0xb: 'Processing',
  0xc: 'Status/Result',
  0xd: 'ResultAck',
  0xe: 'Interface',
  0xf: 'Error',
}

export function fblockName(id: number): string {
  return FBLOCK_NAMES[id] ?? `FBlock_${hex2(id)}`
}

export function fktName(id: number): string {
  return FKT_NAMES[id] ?? `Fkt_${id.toString(16).padStart(3, '0')}`
}

export function opName(op: number): string {
  return OP_NAMES[op] ?? `Op_${op.toString(16)}`
}

export function hex2(v: number): string {
  return v.toString(16).padStart(2, '0')
}

export function hex4(v: number): string {
  return v.toString(16).padStart(4, '0')
}

export function bytesHex(b: ArrayLike<number>): string {
  return Array.from(b, x => hex2(x)).join(' ')
}
