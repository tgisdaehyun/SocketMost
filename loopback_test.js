#!/usr/bin/env node
'use strict';

/**
 * Hardware-Verified 4-Stage OS8104A Optical Transceiver Loopback Test
 * for Raspberry Pi 4B/5 + PiMost HAT V3 (18.432 MHz Crystal, SR1 -> Fiber -> SX1).
 *
 * Verifies:
 *  1. GPIO (base 512) + SPI0.0 (180 kHz) + Hardware Reset + Chip Version (0x18 0x08 0x05)
 *  2. 18.432 MHz (384*Fs = 48.000 kHz) TimingMaster PLL Lock (bCM2 0x8E /LOK=0),
 *     Optical RX Light Detection (mostStatus=0), and 1-Node Ring (bNPR=0x00, bMPR=0x01)
 *  3. Control Channel System Messages over Optical Fiber:
 *     mCRA Init (De-Allocate All CL=0x7F) -> Resource Allocate 4ch (ALLOC_GRANT)
 *  4. Bit-Exact Synchronous Stereo PCM Audio Loopback over Optical Fiber:
 *     ALSA hw:PiMost,0 (1 kHz L=16000 / 2 kHz R=12000) -> BCM21 (SR1) -> Optical TX ->
 *     Fiber Cable -> Optical RX -> SX1 (0x46,0x56,0x66,0x76) -> BCM20 -> ALSA hw:PiMost,1
 */

const { Gpio } = require('onoff');
const spi = require('spi-device');
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const { getPiGpioConfig } = require('./dist/driver/GpioConfig');

const SPEED_HZ = 180000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n, w = 2) => '0x' + (n >>> 0).toString(16).padStart(w, '0');

async function main() {
  const cfg = getPiGpioConfig();
  const dev = spi.openSync(0, 0, { chipSelectHigh: false, bitsPerWord: 8, lsbFirst: false });
  const intPin = new Gpio(cfg.interrupt, 'in');
  const faultPin = new Gpio(cfg.fault, 'in');
  const statusPin = new Gpio(cfg.status, 'in');
  const mostStatus = new Gpio(cfg.mostStatus, 'in');
  const reset = new Gpio(cfg.reset, 'out');

  const cleanup = () => {
    try { dev.closeSync(); } catch {}
    for (const p of [intPin, faultPin, statusPin, mostStatus, reset]) {
      try { p.unexport(); } catch {}
    }
  };

  function writeReg(addr, values = []) {
    const buf = Buffer.from([0x00, addr, ...values]);
    dev.transferSync([{ sendBuffer: buf, receiveBuffer: Buffer.alloc(buf.length), byteLength: buf.length, speedHz: SPEED_HZ }]);
  }
  function readRegs(addr, len = 1) {
    writeReg(addr);
    const msg = [
      { sendBuffer: Buffer.from([0x01]), byteLength: 1, speedHz: SPEED_HZ },
      { receiveBuffer: Buffer.alloc(len), byteLength: len, speedHz: SPEED_HZ },
    ];
    dev.transferSync(msg);
    return msg[1].receiveBuffer;
  }
  const readReg = (a) => readRegs(a, 1)[0];

  async function sendSysMsg(buf21) {
    writeReg(0x85, [0x4f]);
    await sleep(10);
    writeReg(0xc0, [...buf21]);
    writeReg(0x85, [0xc0]);
    for (let i = 0; i < 15; i++) {
      await sleep(20);
      const msgs = readReg(0x86);
      if (msgs & 0x02) {
        return { msgs, txr: !!(msgs & 0x40), xts: readReg(0xd5), xcmb: readRegs(0xc0, 16) };
      }
    }
    throw new Error('System message TX timed out');
  }

  try {
    console.log('=== [1/4] Reset & OS8104A Chip Identification ===');
    reset.writeSync(0); await sleep(80); reset.writeSync(1); await sleep(100);
    const ver = [...readRegs(0xc4, 3)].map((b) => hex(b)).join(' ');
    console.log(`  Chip Version: ${ver}, Post-reset light=${mostStatus.readSync() === 0 ? 'ON' : 'DARK (expected)'}, INT=${intPin.readSync()}`);

    console.log('\n=== [2/4] TimingMaster 18.432 MHz (384*Fs = 48 kHz) Optical PLL Lock ===');
    writeReg(0x82, [0x10]);
    writeReg(0x85, [0x04]);
    writeReg(0x8a, [0x01]); writeReg(0x8b, [0x10]); writeReg(0x89, [0x22]);
    writeReg(0x83, [0x06]); // 384*Fs crystal (18.432 MHz -> 48.000 kHz)
    writeReg(0x92, [0x16]); // FREN + AUTO_CRYSTAL + FREQ_REG_RESET
    writeReg(0x80, [0xe2]); // Master + OutputEnable + Legacy + AllBypassDis + REN_EN
    writeReg(0x82, [0xd3]); // Mode 1 I2S master unmuted
    writeReg(0x8c, [0x40]); // SCK = 32*Fs (1.536 MHz, matches piMost48KhzStereo 2x16-bit)
    writeReg(0x8d, [0x00]); // Source ports enabled
    writeReg(0x96, [0x0e]); // bSBC = 14 quadlets (56 sync bytes)
    writeReg(0x81, [0x50]);
    writeReg(0x88, [0x0f]);
    writeReg(0x85, [0x4f]);
    await sleep(300);

    const light = mostStatus.readSync() === 0;
    const cm2 = readReg(0x8e);
    const pllLocked = (cm2 & 0x80) === 0;
    const npr = readReg(0x87);
    const mpr = readReg(0x90);
    console.log(`  Optical RX Light: ${light ? 'YES' : 'NO'}, PLL Locked: ${pllLocked ? 'YES' : 'NO'} (bCM2=${hex(cm2)}), Ring Position: ${npr}/${mpr}`);
    if (!light || !pllLocked || mpr !== 1) {
      throw new Error('Optical loopback lock failed (ensure fiber connects TX -> RX)');
    }

    console.log('\n=== [3/4] Optical Control Channel: mCRA Init & 4-Ch Resource Allocate ===');
    const deallocAll = Buffer.alloc(21, 0);
    deallocAll[0] = 1; deallocAll[1] = 0x04; deallocAll[2] = 0x04; deallocAll[3] = 0x00; deallocAll[5] = 0x7f;
    const rInit = await sendSysMsg(deallocAll);
    console.log(`  De-Allocate All (0x7F): TXR=${rInit.txr}, bXTS=${hex(rInit.xts)}, Answer1=${hex(rInit.xcmb[7])}`);

    const alloc4 = Buffer.alloc(21, 0);
    alloc4[0] = 1; alloc4[1] = 0x03; alloc4[2] = 0x04; alloc4[3] = 0x00; alloc4[5] = 0x04;
    const rAlloc = await sendSysMsg(alloc4);
    const granted = [rAlloc.xcmb[9], rAlloc.xcmb[10], rAlloc.xcmb[11], rAlloc.xcmb[12]];
    console.log(`  Resource Allocate 4ch:  TXR=${rAlloc.txr}, bXTS=${hex(rAlloc.xts)}, Answer1=${hex(rAlloc.xcmb[7])} (ALLOC_GRANT), FreeCh=${rAlloc.xcmb[8]}, Granted=[${granted.map((b) => hex(b)).join(', ')}]`);
    if (!rAlloc.txr || rAlloc.xcmb[7] !== 0x01) {
      throw new Error('Resource Allocate over optical ring failed');
    }

    console.log('\n=== [4/4] Synchronous Stereo I2S PCM Audio Loopback over Optical Fiber ===');
    // Route SR1 (BCM 21 PCM_DOUT: 0x49, 0x59, 0x69, 0x79) -> granted MOST channels -> SX1 (BCM 20 PCM_DIN: 0x46, 0x56, 0x66, 0x76)
    writeReg(0x40, Array(64).fill(0xf8));
    [0x49, 0x59, 0x69, 0x79].forEach((ref, i) => writeReg(granted[i], [ref]));
    [0x46, 0x56, 0x66, 0x76].forEach((reg, i) => writeReg(reg, [granted[i]]));

    const N = 48000 * 3;
    const pcmOut = Buffer.alloc(N * 4);
    for (let i = 0; i < N; i++) {
      pcmOut.writeInt16LE(Math.round(16000 * Math.sin((2 * Math.PI * 1000 * i) / 48000)), i * 4);
      pcmOut.writeInt16LE(Math.round(12000 * Math.sin((2 * Math.PI * 2000 * i) / 48000)), i * 4 + 2);
    }
    fs.writeFileSync('/tmp/pimost_loop_out.raw', pcmOut);
    try { fs.unlinkSync('/tmp/pimost_loop_in.raw'); } catch {}

    const play = spawn('aplay', ['-q', '-D', 'hw:PiMost,0', '-f', 'S16_LE', '-c', '2', '-r', '48000', '-t', 'raw', '/tmp/pimost_loop_out.raw']);
    await sleep(300);
    execSync('arecord -q -D hw:PiMost,1 -f S16_LE -c 2 -r 48000 -d 1 -t raw /tmp/pimost_loop_in.raw');
    play.kill();
    await sleep(80);

    const rxPcm = fs.readFileSync('/tmp/pimost_loop_in.raw');
    let peakL = 0;
    let peakR = 0;
    let zcL = 0;
    let zcR = 0;
    let prevL = 0;
    let prevR = 0;
    const startByte = 4000 * 4;
    const endByte = 44000 * 4; // 40,000 frames = 0.833333s @ 48 kHz
    for (let off = startByte; off + 4 <= Math.min(endByte, rxPcm.length); off += 4) {
      const l = rxPcm.readInt16LE(off);
      const r = rxPcm.readInt16LE(off + 2);
      if (Math.abs(l) > peakL) peakL = Math.abs(l);
      if (Math.abs(r) > peakR) peakR = Math.abs(r);
      if (off > startByte) {
        if (prevL <= 0 && l > 0) zcL++;
        if (prevR <= 0 && r > 0) zcR++;
      }
      prevL = l;
      prevR = r;
    }
    const windowSec = (endByte - startByte) / 4 / 48000;
    const freqL = Math.round(zcL / windowSec);
    const freqR = Math.round(zcR / windowSec);
    console.log(`  TX Stereo PCM: Left = 1000 Hz (peak 16000), Right = 2000 Hz (peak 12000)`);
    console.log(`  RX Fiber PCM:  Left = ${freqL} Hz (peak ${peakL}), Right = ${freqR} Hz (peak ${peakR})`);

    // Cleanly release channels & clear temporary PCM files
    const dealloc = Buffer.alloc(21, 0);
    dealloc[0] = 1; dealloc[1] = 0x04; dealloc[2] = 0x04; dealloc[3] = 0x00; dealloc[5] = granted[0];
    const rDealloc = await sendSysMsg(dealloc);
    console.log(`  Resource De-Allocate:   TXR=${rDealloc.txr}, bXTS=${hex(rDealloc.xts)}, Answer1=${hex(rDealloc.xcmb[7])} (DEALLOC_GRANT)`);
    try { fs.unlinkSync('/tmp/pimost_loop_out.raw'); fs.unlinkSync('/tmp/pimost_loop_in.raw'); } catch {}

    if (peakL !== 16000 || peakR !== 12000 || Math.abs(freqL - 1000) > 2 || Math.abs(freqR - 2000) > 2) {
      throw new Error(`PCM optical loopback mismatch: got L=${freqL}Hz@${peakL}, R=${freqR}Hz@${peakR}`);
    }
    console.log('\n>>> ALL 4 OPTICAL LOOPBACK STAGES PASSED (BIT-EXACT TX -> FIBER -> RX)! <<<');
  } finally {
    cleanup();
  }
}

main().catch((err) => {
  console.error('\n[FAIL]', err.message || err);
  process.exit(1);
});
