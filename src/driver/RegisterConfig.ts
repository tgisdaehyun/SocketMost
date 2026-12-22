import { Registers as reg } from './Registers'
import { type Config, Mode } from '../modules/Messages'

export type RegisterProfile = 'default' | 'audi-f033'

// Ordered list of register writes. A Map was used before, but re-setting an
// existing key keeps its first position, so the final bMSGC/bXSR writes were
// silently moved to the front (interrupt flags were never cleared after bIE).
export type RegisterWrite = [reg, number]

export function getRegisterConfig(
  { nodeAddressLow, nodeAddressHigh, groupAddress }: Config,
  mode: Mode,
  status: number,
  master: boolean = false,
  profile: RegisterProfile = 'default',
): RegisterWrite[] {
  console.log(
    `addressLow: 0x${nodeAddressLow.toString(
      16,
    )} addressHigh: 0x${nodeAddressHigh.toString(
      16,
    )} groupAddress: 0x${groupAddress.toString(16)} profile: ${profile}`,
  )

  if (profile === 'audi-f033' && !master) {
    return getAudiF033Config({ nodeAddressLow, nodeAddressHigh, groupAddress }, status)
  }

  const config: RegisterWrite[] = []

  // Testing for 44.1khz, this is untested and just configured as per datasheet, if running at 44.1khz then the crystal is not compatible, so the chip has to be started up in legacy mode
  // and the locking source needs to be set to the RX network.
  const lockingSource: reg.bCM1_PLL_INPUT_CRYSTAL | reg.bCM1_PLL_INPUT_MOST =
    mode === 1 ? reg.bCM1_PLL_INPUT_CRYSTAL : reg.bCM1_PLL_INPUT_MOST
  const crystalDivider:
    | reg.bCM1_CRYSTAL_DIVIDER_384F
    | reg.bCM1_CRYSTAL_DIVIDER_256F =
    mode === 1 ? reg.bCM1_CRYSTAL_DIVIDER_384F : reg.bCM1_CRYSTAL_DIVIDER_256F
  const bypass: reg.bXCR_ENHANCED_BYPASS | reg.bXCR_LEGACY_BYPASS =
    mode === 1 ? reg.bXCR_ENHANCED_BYPASS : reg.bXCR_LEGACY_BYPASS
  const output = master ? reg.bXCR_OUTPUT_ENABLE : (status ? 0 : reg.bXCR_OUTPUT_ENABLE)

  // Clear power on int
  config.push([reg.REG_bMSGC, reg.bMSGC_RESET_ERR_INT])

  // Node / group address
  config.push([reg.REG_bNAH, nodeAddressHigh])
  config.push([reg.REG_bNAL, nodeAddressLow])
  config.push([reg.REG_bGA, groupAddress])

  // Clock Manager
  config.push([reg.REG_bCM1, reg.bCM1_PLL_ENABLE | lockingSource | crystalDivider])

  if (mode === 0) {
    config.push([
      reg.REG_bSDC3,
      reg.bSDC3_MUTE_SOURCE_PORTS | reg.bSDC3_SOURCE_PORT_DIS,
    ])
    config.push([
      reg.REG_bCM3,
      (master ? reg.bCM3_FREN_EN : reg.bCM3_FREN_DIS) |
        (master ? reg.bCM3_AUTO_CRYSTAL_EN : reg.bCM3_AUTO_CRYSTAL_DIS) |
        reg.bCM3_DIS_AUTO_SWITCH_CLOCK |
        reg.bCM3_FREQ_REG_RESET,
    ])
  }

  // Transmitter control
  const transceiverMode = master ? reg.bXCR_MASTER : reg.bXCR_SLAVE
  config.push([
    reg.REG_bXCR,
    transceiverMode |
      bypass |
      reg.bXCR_ALL_BYPASS_DIS |
      reg.bXCR_REN_DIS |
      output,
  ])

  // Source Data control
  config.push([
    reg.REG_bSDC1,
    reg.bSDC1_ACTIVE_EDGE_EN |
      reg.bSDC1_DELAY_FIRST_BIT_EN |
      reg.bSDC1_POLARITY_FSY_FALLING |
      reg.bSDC1_NO_CYCLES_DEF |
      reg.bSDC1_SCK_OUTPUT |
      reg.bSDC1_TRANSPARENT_DIS |
      reg.bSDC1_UNMUTE_SOURCE |
      reg.bSDC1_SPDIF_DIS,
  ])

  // set sck rate
  config.push([reg.REG_bSDC2, reg.bSDC2_SCK_32F])

  // Transceiver Status
  config.push([reg.REG_bXSR, reg.bXSR_CODING_ERR_MASK | reg.bXSR_SPDIF_ERR_MASK])

  // Keep async packet RX/TX interrupts disabled so 180 kHz SPI bandwidth is
  // 100% reserved for Control + synchronous audio channel management.
  config.push([reg.REG_bPCTC, 0x00])

  // Interrupt Enable
  config.push([
    reg.REG_bIE,
    reg.bIE_RX_INT_EN | reg.bIE_ERR_INT_EN | reg.bIE_TX_INT_EN,
  ])

  // reset interrupts AFTER enabling them (same order as the Audi MOST25F033 STM firmware)
  config.push([
    reg.REG_bMSGC,
    reg.bMSGC_RESET_MESSAGE_RX_INT |
      reg.bMSGC_RESET_MESSAGE_TX_INT |
      reg.bMSGC_RESET_ERR_INT |
      reg.bMSGC_RESET_NET_CONF_CHANGE,
  ])

  return config
}

// Register sequence decoded from the Audi MOST25 TV-tuner converter STM32 ROM
// (MOST25F033, 0x08003BA4, 14 writes). Only node/group address come from config.
// Slave, legacy bypass, PLL locked to MOST RX. For comparison on a real Audi ring,
// not a default.
function getAudiF033Config(
  { nodeAddressLow, nodeAddressHigh, groupAddress }: Config,
  status = 0,
): RegisterWrite[] {
  // Gate TX emitter (0x40) on incoming RX light (status === 0) so downstream
  // vehicle nodes can sleep when MMI turns light off, and wake immediately when light arrives.
  const xcr = status ? 0x22 : 0x62
  return [
    [reg.REG_bCM4, 0xc3],
    [reg.REG_bSDC1, 0x10],
    [reg.REG_bMSGC, 0x04],
    [reg.REG_bNAH, nodeAddressHigh],
    [reg.REG_bNAL, nodeAddressLow],
    [reg.REG_bGA, groupAddress],
    [reg.REG_bCM1, 0x74],
    [reg.REG_bXCR, xcr],
    [reg.REG_bSDC1, 0xd0],
    [reg.REG_bSDC2, 0x64],
    [reg.REG_bXSR, 0x50],
    [reg.REG_bPCTC, 0x00],
    [reg.REG_bIE, 0x0f],
    [reg.REG_bMSGC, 0x0f],
    [reg.REG_bSDC3, 0x00],
  ]
}
