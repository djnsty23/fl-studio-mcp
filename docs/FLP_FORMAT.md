# FL Studio `.flp` Binary Format Notes (Measured on FL Studio 24.2 / 25 / 26)

All binary invariants below were measured directly against FL Studio factory templates under `<FL_ROOT>/Data/Templates/`.

## 1. Wrapper Header (`event 212`) Collision & Open-Window Fix

Measured on FL Studio 26.2.3:
- Copying raw `.fst` bytes verbatim into multiple FX slots leaves `w16 & 1 = 1` (window OPEN) and collides `(w0, w4)` slot coordinates, which hangs headless `FL64.exe /R` renders.
- `lib/template-builder.mjs` patches `(w0 = insertIdx, w4 = slotIdx, w16 &= ~1)` on every FX slot, clears `w16 & 1` on every channel, and runs a round-trip binary audit on every build.

## 2. Mixer Strip Framing (`event 204`, `236`, `98`, `235`, `225`)

Verified on `Minimal/Delay and reverb/Delay and reverb.flp`, `Utility/Drum mix/Drum mix.flp`, and `Other/Patch bank/Patch bank.flp` (30 strips):

Each mixer strip `k` (`0` = Master, `1..N` = Inserts, `N+1` = Current utility strip) appears in order, preceded by `event 103 = N + 2` (total strip count: `20` in `Delay and reverb.flp`, `22` in `Empty with 4 sends.flp`, `30` in `Patch bank.flp`):
1. Optional `event 204` (UTF-16 string): name of strip `k` (omitted if unnamed or Master).
2. `event 236` (12 bytes): strip `k` header with `u32@4` flags (`0x0c` = Master/Current active, `0x4c` = Insert active, `0x8c` = Right-docked Send active; zeroing `u32@4` mutes/disables the strip).
3. 10 FX slots (`slot = 0..9`): optional plugin events (`201`, `212`, `155`, `128`, `41`, `213`) **before** terminator `event 98 = slot`.
4. Optional `event 235` (variable byte array, omitted on Master and Current): outgoing routing mask where `d[dst] = 1` enables audio/sidechain cable `k -> dst`. Factory templates trim length to `max(enabledDst) + 1`.
5. Strip flags: `165=3, 166=1, 49=0, 154=0xffffffff, 147=(0 for Master else 0xffffffff), 42=(dock)`.
6. After the Current strip: a single `event 225` table of 12-byte rows.

## 3. Mixer Parameters & Route/Send/Sidechain Gain (`event 225`)

Each 12-byte row:
- Bytes `0..3`: `u32 = 0`
- Byte `4`: `id` (parameter ID when `w=31`, or **destination insert index `dst`** when `w=32`)
- Byte `5`: `w` (`0` = master volume header, `31` = strip/slot param, `32` = send/route level)
- Bytes `6..7`: `u16 cd`
  - FL 24.2.99+ templates (`Delay and reverb.flp`, `Empty with 4 sends.flp`, `Patch bank.flp`): `cd = ((448 + strip) << 6) | slot` (`0x7000` base). Safe for `strip` `0..63`.
  - Current/Selected utility strip: `cd = 0xed40 | slot` (`448 + 501`).
  - Older FL 24.1 templates (`EDM-House.flp`, `Drum & Bass.flp`, `Cheese's recording setup.flp`): `cd = 0x2000 | (strip << 6) | slot`.
- Bytes `8..11`: `i32 value`
  - `w=31, id=0`: FX slot enable (`1` = active, `0` = bypassed/muted)
  - `w=31, id=1`: FX slot wet/dry mix (`0..12800`)
  - `w=31, id=192`: strip fader (`fader.json` curve: `0` = -inf, `12800` = 0 dB unity, `16000` = +5.59 dB)
  - `w=31, id=193`: pan (`-6400..+6400`)
  - `w=31, id=194`: stereo separation (`-64..+64`, inverted polarity: `+1` width = `-64`)
  - `w=31, id=208/209/210`: 3-band EQ low/mid/high gain (hundredths of dB)
  - `w=31, id=216/217/218`: 3-band EQ freqs (defaults `5777, 33145, 55825`)
  - `w=31, id=224/225/226`: 3-band EQ Q (default `17500`)
  - `w=32, id=dst`: **route send level** from `src = strip` to `dst`:
    - `0` = **-inf dB (sidechain-only when `235[dst] = 1`!)**
    - `12800` = **0.0 dB unity** (factory default if row is omitted)
    - Otherwise exact `fader.json` curve (`Drum mix.flp`: Snare `I2 -> Verb I6 = 8006`, Cymbals `I4 -> Verb I6 = 13824`).

## 4. Automation Clips (`type=5` channel + `event 234` + `event 227` + `event 233`)

Verified on `Utility/SFX transitions/SFX transitions.flp` and `Advanced/Electronic/Drum & Bass.flp`:

- **Channel**: `event 21 = 5` (Automation Clip type), `event 203` = name, `event 234` = curve payload.
- **`event 234` curve payload**:
  - Header (21 bytes): `[u32=1, u32=0, u32=0x0400, u32=0x0300, u8=0, u32=pointCount]`
  - Points (`24` bytes each): `[f64 deltaBeats, f64 value (0..1), f32 tension (-1..1), u8=0, u8=0, u8=0, u8 mode]`
    - `deltaBeats` is **relative** to the previous point (`pt0 = 0`, `pt1 = 12`, `pt2 = 4` spans `0..16` beats).
    - `mode` byte at offset `+23`: `0` = single curve, `1` = double curve, `2` = hold.
  - Footer (112 bytes): constant across `SFX transitions.flp` and `Drum & Bass.flp` except unique `u32` ID at footer offset `+92`.
- **`event 227` internal controller link (20 bytes)**:
  - `[u16 srcOut, u16 srcLoc, u32=0, u16 param, u16 target, u32 mode=8, i32 formula=469]`
  - Automation Clip source: `srcOut = 0`, `srcLoc = channelIdx`.
  - Channel target: `target = channelIdx`, `param = 0x0000` (vol), `0x0004` (pitch), `0x8000 | p` (plugin param `p`).
  - Mixer FX target: `target = 0x7000 | (insert << 6) | slot` (confirmed in `SFX transitions`: `0x7040` = Insert 1 Slot 0 `Love Philter`, `0x7046` = Insert 1 Slot 6 `Love Philter`), `param = 0x8000 | p`.
  - Wait: `0x2009` in `EDM-House.flp` / `Drum & Bass.flp` uses FL 24.1 `0x2000` mixer offset.
- **`event 233` playlist clip (80 bytes)**:
  - Pattern clip: `u16@4 = 20480`, `u16@6 = 20480 + patId`.
  - Automation clip: `u16@4 = 20480`, `u16@6 = autoChannelIdx` (raw index, verified on all 9 clips in `SFX transitions.flp`).

## 5. Fractional BPM (`event 156`)

FL Studio encodes project tempo as an unsigned 32-bit integer equal to `Math.round(bpm * 1000)` (for example, `122.500 BPM` encodes as `122500`). Setting exact fractional BPM aligns imported stems at `1.000x` native playback speed with zero time-stretch artifacts.
