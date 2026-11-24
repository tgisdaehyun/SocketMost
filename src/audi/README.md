# Audi MMI 3G (MOST25) tools for PiMost

Hardware: RPi4 + PiMost (OS8104A over SPI, I2S). Static basis: MMI3G firmware
analysis, Audi MOST25 TV-tuner converter ROM (F033), OS8104/OS81050 datasheets,
MOST Book 2nd ed. Nothing here has run against a real ring yet.

**Every transmission needs `--allow-tx`.** Without it the tools only listen and
log what they would have sent (`tx-blocked`). Logs are NDJSON under `logs/`.

| Script | What it does | Transmits |
|---|---|---|
| `npm run audi:listen` | Joins the ring, logs control messages addressed to this node (the OS8104A filters by address; not promiscuous). Optional NetBlock answer `--fblock-ids`. | only with `--allow-tx --fblock-ids …` |
| `npm run audi:inventory -- --allow-tx` | NetBlock.FBlockIDs.Get to 0x0400+pos for every position → `inventory.json` | Get requests |
| `npm run audi:amp-query -- --allow-tx --inventory inventory.json` | Get-only queries to FBlock 0x22: FktIDs, FBlockType 0xCFD, StreamDataInfo, SinkInfo/SinkName 1..9 → `amp-query.json` | Get requests |
| `npm run audi:f033 -- --allow-tx` | Emulates the TV-tuner converter (FBlock 0xCA/01, node 0x0101, group 0x02, `audi-f033` register profile). Answers D23/20B/C05 with the ROM templates; on Allocate (0x101) requests 4 channels from the timing master, routes the Pi I2S source into **the granted channels** and reports them; DeAllocate (0x102) releases. | replies + Resource Allocate |

Notes
- Bench first: `loopback_test.js`, then `npm run audi:listen -- --master` (no ring).
- Remove the real F033 converter before `audi:f033` (same node address).
- `--route pimost` (default, SR1 refs 49/59/69/79 as SocketMost uses for the PiMost
  I2S input) or `--route f033` (SR0 40/48/60/68 as the converter ROM).
- Audi rings run at 44.1 kHz; the PiMost overlay was written for 48 kHz JLR rings.
  The OS8104A is I2S clock master, so the Pi follows, but check it.
- Self test without hardware: `npm run test:audi`.
