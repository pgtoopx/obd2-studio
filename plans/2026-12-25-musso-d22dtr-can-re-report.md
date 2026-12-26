# 2022 SsangYong Musso (D22DTR) — Passive CAN Bus Reverse-Engineering Report

- **Date:** 2026-12-25
- **Vehicle:** 2022 SsangYong Musso 2.2 e-XDi D22DTR (`KPAX62EESMP139113`, Delphi DCM6.2AP, 11-bit 500 kbps CAN)
- **Primary capture:** Session `#27` (`BLE SLCAN` listen-only `L\r`, `554,715 / 554,715` valid frames, `564.5 s`, `2026-12-24T23:15:22.468Z` -> `2026-12-24T23:24:46.968Z`, `~982.7 fps` captured)
- **Cross-validation capture:** Session `#25` (`45,907` valid SLCAN frames, `63.5 s`, `2026-12-24T16:36:30.330Z` -> `2026-12-24T16:37:33.863Z`, `~722.6 fps` captured; identical 35 CAN IDs)
- **Non-simultaneous OBD-II reference:** Sessions `#16`, `#17`, `#18`, `#19` (same VIN; `4,001` telemetry samples)
- **Duplicate sessions untouched:** `#24`, `#26`, `#28` (not modified or deleted)
- **Database / profile impact:** None (strictly read-only extraction)
- **Draft DBC artifact:** [ssangyong_musso_2022_d22dtr_draft.dbc](file:///home/ubuntu/proyectos/obd2-studio/plans/ssangyong_musso_2022_d22dtr_draft.dbc)

## Confidence Rubric

| Label | Meaning |
|---|---|
| `confirmed` | Structural or checksum/counter/parity rule verified near-100% across both `#27` and `#25` |
| `confirmed-relation` | Exact algebraic or logical relation between two CAN fields inside `#27`/`#25` (physical unit/side may still need testing) |
| `candidate` | Strong physical interpretation supported by correlations, driving physics, and/or non-simultaneous OBD `#16-#19` ranges; requires paired/maneuver validation |
| `unknown` | Dynamic or static field observed, physical meaning or exact scaling not yet proven |

## 1. Bus Rate & BLE Capture Loss Recovery

Rolling counters reveal the true nominal bus transmit rates and confirm uniform `~18-22%` BLE SLCAN frame drop in Session `#27`:

| ID | Counter Field | Mod | Observed Hz (`#27`) | Recovered True Hz | Period (ms) | Capture Rate |
|---|---|---:|---:|---:|---:|---:|
| `0x300` | `B0[5:0]` | 64 | 80.91 | 99.97 | 10.00 | 80.9% |
| `0x220` | `B4[3:0]` | 16 | 81.66 | 99.81 | 10.02 | 81.8% |
| `0x200` | `B1[5:2]` | 16 | 41.36 | 49.88 | 20.05 | 82.9% |
| `0x500` | `B7` | 254 | 1.62 | 2.00 | 500.62 | 81.3% |
| `0x506` | `B7` | 254 | 1.65 | 2.00 | 500.09 | 82.5% |
| `0x507` | `B7` | 254 | 1.64 | 2.00 | 499.16 | 81.7% |
| `0x509` | `B7` | 254 | 1.63 | 2.00 | 500.09 | 81.3% |
| `0x513` | `B7` | 254 | 1.55 | 2.00 | 500.13 | 77.6% |
| `0x514` | `B7` | 254 | 1.55 | 2.00 | 500.16 | 77.6% |
| `0x516` | `B7` | 254 | 1.65 | 2.01 | 498.69 | 82.2% |

All 35 IDs exist in both `#27` and `#25` with `DLC=8`. Nominal groups are **100 Hz** (6 IDs), **50 Hz** (9 IDs), **10 Hz** (13 IDs), and **2 Hz** (7 IDs).

## 2. Verified Integrity Mechanisms (Counters, Parity, Checksums)

| ID | Mechanism | Rule | Session `#27` | Session `#25` | Status |
|---|---|---|---|---|---|
| `0x220` | 4-bit checksum + 4-bit alive counter | `B4[7:4] == XOR(all nibbles of B0..B3, B4[3:0])` | `46,099 / 46,099` (`100.0000%`) | `3,836 / 3,836` (`100.0000%`) | `confirmed` |
| `0x200` | Even parity + 4-bit alive counter | `B1[6] == popcount(B1[5:0]) & 1`; `B1[7]=B1[1]=0` | `23,345 / 23,345` (`100.0000%`) | `2,077 / 2,077` (`100.0000%`) | `confirmed` |
| `0x300` | 6-bit alive counter + MSB mirrors | `B1[7] == B3[7] == B4[7] == B0[0]` (`B0` mod 64) | `45,674 / 45,674` (`100.0000%`) | `3,548 / 3,548` (`100.0000%`) | `confirmed` |
| `0x233` | 4x wheel pulse counters | `B0..B3` wrap `0xFE -> 0x00` (mod 255; `0xFF` never seen) | 432–445 wraps/wheel | consistent | `confirmed` |
| `0x500..0x516` | 8-bit NM/alive counters | `B7` wraps `0xFD -> 0x00` (mod 254; `0xFE`/`0xFF` never seen) | all 7 IDs | all 7 IDs | `confirmed` |

No CRC-8, XOR, or additive byte checksum was found on `0x214`, `0x308`, or `0x312` — their `B7` / `B6..B7` fields are smooth physical signals (`r ~ 0.001` step/range ratio).

## 3. Complete Inventory of All 35 CAN IDs

| CAN ID | Hz | `#27` n | `#27` Sample (`first` -> `last`) | Key Findings (`#27` vs `#25`) | Confidence |
|---|---:|---:|---|---|---|
| `0x200` | 50 | 23,345 | `00 48 00 00 00 00 00 00` -> `00 28 02 61 02 60 02 5F` | `B1[0]` brake switch, `B1[5:2]` counter, `B1[6]` parity; `B23`/`B45` front wheels, `B67 == (200_B23+208_B67)/2` | `confirmed` (integrity) / `candidate` (signals) |
| `0x208` | 50 | 23,302 | `00 20 4F FF 00 00 00 00` -> `00 20 4F FF 02 5C 02 5E` | `B1`=`0x20` (`0x20->0x30` in `#25` parked at `t=41.62s`); `B45` Side-B rear, `B67` Side-A rear; `B2=0x4F, B3=0xFF` const | `candidate` |
| `0x210` | 50 | 23,471 | `00 30 00 00 00 00 7D 00` -> `00 30 1E 00 00 00 7D 00` | `B2` accelerator pedal `0..212` (`209` uniq; `0..37` in `#25`); `B6=0x7D` (`0x7D/0x7E` in `#25`) | `candidate` |
| `0x212` | 50 | 24,030 | `03 07 20 00 20 00 64 B0` -> `04 56 20 00 28 4A 68 4A` | `B01` BE RPM clamped at `1127->1110` (matches `0x308` below 1050); `B45&0FFF` (`0..3579`), `B67&0FFF` (`1200..2851`) torque mirrors | `candidate` |
| `0x214` | 100 | 47,087 | `08 8E 07 D0 07 D0 F4 5B` -> `08 D7 08 C2 07 D0 F4 3C` | `B01` indicated torque (`2000..3051`), `B23` driver-req (`2000..3886`), `B45=0x07D0` const (`2000`), `B7` (`35..113`) coupled to `0x308 B7` | `candidate` / `unknown` (`B7`) |
| `0x220` | 100 | 46,099 | `80 2F 00 0F 0A 00 00 00` -> `80 1F 00 0F 5C 00 00 00` | `B01` steering angle (`26979..38508`, center `32768`), `B2` rate (`0..120`, ~4 deg/s/bit), `B3=0x0F`, `B4` chk+ctr | `confirmed` (integrity) / `candidate` (signals) |
| `0x222` | 100 | 47,177 | `00 00 00 00 00 00 00 00` | All zeros in both `#27` and `#25` | `unknown` |
| `0x233` | 50 | 22,763 | `00 00 00 00 00 00 00 00` -> `32 A4 4D 3F 00 00 00 00` | 4x wheel pulse counters mod 255 (`B0=A_f, B1=B_f, B2=A_r, B3=B_r`); `B4..7=0` | `confirmed-relation` |
| `0x300` | 100 | 45,674 | `03 83 FF 80 87 D0 FF FF` -> `35 83 FF 80 87 D0 FF FF` | `B0[5:0]` alive ctr `0..63`; `B1[7]=B3[7]=B4[7]=B0[0]`; `B45&7FFF=0x07D0` (`2000`) | `confirmed` |
| `0x308` | 100 | 47,060 | `80 03 06 02 00 FF 08 86` -> `00 06 E2 02 00 FF 08 48` | `B12` BE RPM `613..2708` (`840..1298` `#25`); `B0[4:3]=11` (`0x18/0x98`) DFCO; `B0[7]` inverse of `320_B2_hi==2`; `B7` = `2*214_B7-47.5` | `candidate` / `confirmed-relation` (`B0[7]`) |
| `0x312` | 100 | 46,652 | `07 D8 0A 61 0A FD 07 D8` -> `08 61 09 F1 0D F3 07 57` | `B01` net torque (`1827..2838`), `B23` (`2249..2861`), `B45` max-torque envelope (`2810..3680`), `B67` (`1774..2974`) | `candidate` / `unknown` |
| `0x320` | 50 | 23,207 | `00 00 44 B0 00 94 25 00` -> `02 5F 28 49 00 90 24 00` | `B01` delayed 4-wheel avg (~80 ms); `B2_hi` (`2/4/6`); `B23&0FFF` (`1200..3579`); `B4` flags (bit2=brake, bit0=`>=80C`, bit4=ped0); `B5` (`0x8A..0x94`); `B6[0]` (`<64C`) | `candidate` |
| `0x330` | 50 | 23,208 | `00 00 00 00 00 00 00 00` -> `00 00 00 00 00 10 BA 00` | `B56` BE high-res speed (`0..6537`, `~7.04 * 0x200`, ~`0.01 km/h/bit`) | `candidate` |
| `0x331` | 50 | 23,033 | `00 00 00 00 10 00 00 00` | Static identical in `#27` & `#25` | `unknown` |
| `0x335` | 10 | 4,558 | `00 00 00 00 00 00 00 00` | Static zeros in `#27` & `#25` | `unknown` |
| `0x34A` | 10 | 4,561 | `00 00 00 00 00 00 00 00` | Static zeros in `#27` & `#25` | `unknown` |
| `0x370` | 10 | 4,587 | `00 A5 02 09 00 00 00 00` | Static identical in `#27` & `#25` | `unknown` |
| `0x3D1` | 10 | 4,524 | `00 39 00 08 00 00 00 00` -> `1F 6A 00 09 00 00 00 00` | `B01` BE (`0..55548`, `r=+0.998` vs `0x210 B2`); `B3` `0x08->0x09` at `t=334.3s` (`0x08` const in `#25`) | `candidate` |
| `0x3D2` | 50 | 22,998 | `39 00 2F 16 D6 01 00 00` -> `3B 00 2F 16 D6 01 00 00` | `B0`: `0x39->0x3B` at `t=520.53s` (`#27`), `0x31->0x39` at `t=46.79s` (`#25`); `B2..5` static | `unknown` |
| `0x408` | 10 | 4,657 | `4A 00 84 00 00 2D 49 00` -> `48 00 7E 01 C8 2D 4C 00` | `B0` (`69..74`), `B2` (`0x84->0x7E`, `0x88` in `#25`, `r=-0.964` coolant), `B34` speed (`0..692`, `0.754 * 0x200`), `B5=0x2D`, `B6` (`73..76`, `r=+0.947` coolant) | `candidate` / `unknown` |
| `0x409` | 10 | 4,696 | `70 10 00 00 00 00 00 00` -> `50 10 2A 00 00 00 00 00` | `B0` (`0x30/0x31/0x50/0x70`), `B1=0x10`, `B2` integer vehicle speed `0..64 km/h` (`0..31` in `#25`) | `candidate` |
| `0x411` | 10 | 4,691 | `00 76 02 80 26 26 2C 00` -> `00 76 62 7F 26 26 2C 00` | `B1` (`0x75/0x76`), `B2[7:3]` (`0..20`, `r=+0.814` vs `0x608 B23`), `B3` (`0x7F/0x80`), `B4..6=26 26 2C` | `candidate` / `unknown` |
| `0x412` | 10 | 4,635 | `00 F8 05 39 55 07 00 00` -> `01 05 06 07 55 10 00 00` | `B0[5]` turn-signal echo; `B0[0]:B1` (`248..261` `#27`, `226..229` `#25`); `B2:B3` `HH:MM` (`05:45` -> `05:57` -> `06:07`); `B4` (`0x54`->`0x55`); `B5` 2nd min timer (`55..56` -> `07..16`) | `candidate` / `unknown` |
| `0x500` | 2 | 916 | `01 10 00 8F 00 00 00 A5` -> `01 10 00 91 00 00 00 16` | NM node `01 10 00`; `B3` `14.3..14.6 V` (`14.0..14.2` `#25`); `B7` mod 254 | `confirmed` (ctr) / `candidate` (V) |
| `0x506` | 2 | 929 | `01 10 03 91 00 00 00 A6` -> `01 10 03 91 00 00 00 16` | NM node `01 10 03`; `B3` `14.3..14.7 V` (`r=+0.926` vs `0x500`, `+0.046 V`); `B7` mod 254 | `confirmed` (ctr) / `candidate` (V) |
| `0x507` | 2 | 923 | `01 70 00 8E 00 00 00 A5` -> `01 70 00 90 00 00 00 19` | NM node `01 70 00`; `B3` `14.0..14.6 V` (`r=+0.762`, `-0.096 V`); `B7` mod 254 | `confirmed` (ctr) / `candidate` (V) |
| `0x509` | 2 | 917 | `01 20 01 8A 00 00 00 A5` -> `01 20 01 8E 00 00 00 17` | NM node `01 20 01`; `B3` `13.8..14.4 V` (`r=+0.822`, `-0.307 V`); `B7` mod 254 | `confirmed` (ctr) / `candidate` (V) |
| `0x511` | 10 | 4,566 | `00 04 00 00 04 70 00 00` -> `00 44 00 00 04 70 00 00` | `B2` turn signals (`0x10/0x50` Side A, `0x20/0xA0` Side B, ~1.25 Hz); `B1/B4/B5` lighting/body state transitions at `#25` park | `candidate` |
| `0x513` | 2 | 875 | `01 20 00 8D 00 00 00 A5` -> `01 20 00 8F 00 00 00 16` | NM node `01 20 00`; `B3` `14.0..14.4 V` (`r=+0.920`, `-0.223 V`); `B7` mod 254 | `confirmed` (ctr) / `candidate` (V) |
| `0x514` | 2 | 874 | `02 00 01 8F FE 0A 00 A6` -> `02 00 01 8F FE 0A 00 16` | NM node `02 00 01`, `B4=0xFE, B5=0x07/08/0A` (`0x0A` `#25`); `B3` `14.1..14.5 V` (`r=+0.873`, `-0.155 V`); `B7` mod 254 | `confirmed` (ctr) / `candidate` (V) |
| `0x516` | 2 | 930 | `01 70 01 8D 00 00 00 A4` -> `01 70 01 8F 00 00 00 19` | NM node `01 70 01`; `B3` `14.0..14.5 V` (`r=+0.797`, `-0.178 V`); `B7` mod 254 | `confirmed` (ctr) / `candidate` (V) |
| `0x525` | 10 | 4,591 | `22 00 14 00 00 00 01 0C` -> `4A 00 04 00 00 00 01 00` | Switches at `t=266.72-266.77s` (coolant=`64C`): `22 00 14 ... 0A..0F` -> `4A 00 04 ... 00` (100% `4A 00 04 ... 00` in `#25`) | `candidate` / `unknown` |
| `0x526` | 10 | 4,408 | `FF 00 00 00 00 00 00 00` | Static identical in `#27` & `#25` | `unknown` |
| `0x608` | 10 | 4,411 | `4F 48 00 D0 08 90 00 00` -> `7A 40 04 A4 08 E2 00 03` | `B0-40` coolant `39->82C` (`81C` `#25`); `B1` (`0x40..0x49`); `B23` (`0..4604` flow/load); `B45 == 0x214_B01` (`r=+0.9972`); `B7` (`0/2/3`) | `candidate` / `confirmed-relation` (`B45`) |
| `0x609` | 10 | 4,360 | `DA 12 00 04 20 00 00 00` | Static identical in `#27` & `#25` | `unknown` |

## 4. Key Physical Evidence & Cross-Checks

### 4.1 Wheel-Speed Geometry & Pulse-Counter Bijection (`0x200`, `0x208`, `0x233`)

Ackermann geometry during the two largest full-lock turns in Session `#27` uniquely separates **Front vs Rear** and **Side A vs Side B** — and matches `0x233` 1:1 across both turn directions:

| Turn Window (`#27`) | `0x220` Steering Raw | `0x200 B23` (A_f) | `0x200 B45` (B_f) | `0x208 B67` (A_r) | `0x208 B45` (B_r) | `0x233` Ticks `(B0, B1, B2, B3)` | Order (fast -> slow) |
|---|---:|---:|---:|---:|---:|---|---|
| `t=429.0..430.4s` | `< -5000` | `106.3` | **`135.7`** | `84.4` | `119.3` | `(131, 166, 104, 146)` | `B_f > B_r > A_f > A_r` (`[1,3,0,2]`) |
| `t=356.0..357.2s` | `> +4000` | **`249.4`** | `205.7` | `233.6` | `186.5` | `(247, 205, 232, 184)` | `A_f > A_r > B_f > B_r` (`[0,2,1,3]`) |

- `0x200 B67` equals `(0x200_B23 + 0x208_B67) / 2` (`mean=-0.003`, `MAE=0.375`).
- `0x320 B01` tracks the 4-wheel average with `~80 ms` lag (`MAE=1.954` at `lag=0.08s` vs `3.615` at `lag=0.00s`).
- Left vs Right polarity of `Side A` / `Side B` depends on steering sign convention (ISO 8855 CCW+ means `Side A = Right`, CW+ means `Side A = Left`) and is deliberately left unlabeled as `SideA`/`SideB` until a single-direction turn test.

### 4.2 Speed Scaling vs OBD `#16-#19` 6AT Gear-Ratio Clusters

Cross-checking `RPM / speed` clusters against ground-truth OBD sessions `#16-#19` (`010C / 010D`):

| Gear | OBD `#16-#19` (`RPM/(km/h)`) | `#27` `0x308_B12 / 0x409_B2` | `#27` `0x308_B12 / 0x200_B67` raw | Scaled if `0.06944` (`1/14.4`) | Scaled if `0.0625` (`1/16`) |
|---|---|---|---|---|---|
| 6th | `18-20` | `18-20` | ~`1.3` | ~`19` | ~`21` |
| 5th | `24` | `22-24` | `1.55-1.60` | `22.3-23.0` | `24.8-25.6` |
| 4th | `30-32` | `30-32` | `2.15` | `31.0` | `34.4` |
| 3rd | `40-42` | `42-44` | `2.90` | `41.8` | `46.4` |
| 2nd | `68-72` | `72-74` | `5.05` | `72.7` | `80.8` |

Exact inter-signal steady-state ratios:
- `0x409_B2 / 0x200_B67` = `0.06897` median (`1 / 14.50`; `floor(320_B01 * 0.0699)` matches `88.4%` of steady samples)
- `0x330_B56 / 0x200_B67` = `7.03903` median (`0x330 / 0x409 = 101.97`, candidate `0.01 km/h/bit` -> `0x200` ~ `0.07031 km/h/bit = 9/128` or `0.06944 = 1/14.4`)
- `0x408_B34 / 0x200_B67` = `0.75388` median (`3/4` ratio -> `~0.0926-0.09375 km/h/bit`)
- `0.0625 km/h/bit` is disfavored by `~10-12%` across 2nd/3rd/4th gears. Exact factor (`0.06944` vs `0.070` vs `0.0703125`) remains `candidate` until paired `010D`/GPS logging.

### 4.3 Brake, DFCO, Turn Signals, Thermal Thresholds & Timers

- **Brake switch (`0x200 B1[0]` & `0x320 B4[2]`):** Moving mean `d(200_B67)/dt` is `-55.2` raw/s when `B1[0]=1` vs `+16.7` when `B1[0]=0` (`#27`), and `-41.7` vs `0.0` (`#25`). `0x320 B4[2]` agrees `98.7-100.0%` with `0x200 B1[0]` and `100.0%` with `0x210 B2 == 0`.
- **Deceleration Fuel Cut (`0x308 B0[4:3]`):** Both bits set (`0x18`, `0x98`) only at `RPM = 1422..2589` with `0x214 B01 = 2000..2008` (near-zero indicated torque) and `0x3D1 B01 = 4..14`.
- **Turn signals (`0x511 B2` + `0x412 B0[5]`):**
  - Side A: `0x511 B2 = 0x10/0x50` (`#27` `t=71.3..75.2s`, `330.6..335.1s`, etc.; ~0.4 s ON/OFF).
  - Side B: `0x511 B2 = 0x20/0xA0` (`#25` `t=4.0..13.3s` while pulling over to park).
  - `0x412 B0[5]` (`0x20`) echoes active turn blinks in both `#27` and `#25`.
- **Thermal thresholds (`0x608 B0 - 40`):**
  - `64C` (`t=266.7s` in `#27`): `0x320 B6[0]` switches `1 -> 0` and `0x525` switches `22 00 14 ... 0A..0F` -> `4A 00 04 ... 00` (all of `#25` at `81C` stays in the warm state).
  - `80C` (`t=515.3s` in `#27`): `0x320 B4[0]` switches `0 -> 1` (stays `1` for 100% of `#25` at `81C`).
- **Dual 1-minute timers (`0x412`):** `B2:B3` advances `05:45` (`#25`) -> `05:57..06:07` (`#27`), rolling `59 -> 00` every `60.0 s`. `B5` advances `55` (`#25`) -> `07..16` (`#27`), also `+1` every `60.0 s` (`+12.1 s` offset from `B3`). Both incremented by exactly `12` minutes between `#25` and `#27`.
- **NM / Alive voltages (`0x500..0x516`):** All 7 IDs correlate `r = +0.762..+0.926` with `0x500 B3`, ranging `13.8..14.7 V` (`#27`) and `13.7..14.2 V` (`#25`), matching OBD `0142` (`13.96..14.27 V`).
- **Parked shutdown sequence in `#25`:** `t=40.49s` brake on -> `t=40.86s` `320_B4=0x15` -> `t=41.62s` `208_B1=0x30` -> `t=46.79s` `3D2_B0: 0x31->0x39` -> `t=55.70..58.40s` `511: 44 04 70 -> 40 04 50 -> 40 00 00 -> 00 00 02/03` (RPM remains `960`).

### 4.4 Session `#27` Timeline Summary (564.5 s, every 60 s)

| `t(s)` | `320_B01` | `409_B2` | `210_B2` | `308_B12` (RPM) | `214_B01` | `214_B23` | `312_B01` | `312_B45` | `608_B0-40` (C) | `608_B23` | `214_B7` | `308_B7` |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 0 | 0 | 0 | 0 | 773 | 2191 | 2000 | 2009 | 2813 | 39 | 208 | 91 | 134 |
| 60 | 21 | 1 | 0 | 795 | 2168 | 2000 | 1989 | 2815 | 43 | 170 | 89 | 131 |
| 120 | 378 | 26 | 0 | 982 | 2139 | 2000 | 1968 | 2824 | 52 | 180 | 85 | 122 |
| 180 | 689 | 48 | 49 | 1489 | 2439 | 2515 | 2294 | 3515 | 59 | 888 | 67 | 86 |
| 240 | 388 | 27 | 0 | 1129 | 2314 | 2000 | 2157 | 3044 | 62 | 728 | 77 | 107 |
| 300 | 683 | 47 | 51 | 1996 | 2512 | 2504 | 2387 | 3606 | 67 | 1642 | 62 | 77 |
| 360 | 360 | 25 | 63 | 1845 | 2518 | 2676 | 2397 | 3590 | 71 | 1350 | 58 | 69 |
| 420 | 0 | 0 | 0 | 794 | 2184 | 2000 | 2046 | 2858 | 74 | 210 | 68 | 89 |
| 480 | 84 | 6 | 56 | 1419 | 2540 | 2600 | 2448 | 3440 | 78 | 1211 | 46 | 44 |
| 540 | 394 | 27 | 64 | 2007 | 2684 | 2705 | 2544 | 3561 | 81 | 2148 | 69 | 92 |

## 5. Recommended Next Validation Capture (Minimal Test Script)

To promote `candidate` signals to `confirmed` and resolve every remaining `unknown`, run one short (~3 min) **CAN capture with timestamps** executing isolated physical maneuvers (or simultaneous OBD `010C`, `010D`, `0105`, `0149`, `0104`, `0110`, `0123`, `0142` / GPS):

1. **Stationary, key ON / engine idling (30 s):**
   - Hold brake pedal 5 s, release 5 s -> confirms `0x200 B1[0]`, `0x320 B4[2]`, `0x409 B0`.
   - Sweep steering: center -> +90 deg LEFT -> center -> +90 deg RIGHT -> center -> resolves `0x220` sign polarity, exact `0x220 B2` rate scaling, and **`FL/RL` vs `FR/RR`** for `0x200`/`0x208`/`0x233`.
   - Left blinker 5 s, off 2 s, Right blinker 5 s, hazards 5 s -> resolves `0x511 B2` Side A vs Side B and `0x412 B0[5]`.
   - Shift `P -> R -> N -> D -> N -> P` (5 s each, foot on brake) + EPB/handbrake toggle -> resolves `0x208 B1`, `0x320 B4[4]`, `0x3D2 B0[3]`, `0x511 B1/B4/B5`.
   - Lights OFF -> DRL/parking -> low beam -> high beam + doors open/close -> resolves `0x511 B1/B4/B5` and `0x331`/`0x370`/`0x526`/`0x609`.
2. **Steady cruise (GPS or simultaneous `010D`):**
   - Hold 30, 50, and 80 km/h for 5 s each -> pins down exact speed factor (`0.06944` vs `0.070` vs `0.0703125`) across `0x200`/`0x208`/`0x320`/`0x330`/`0x408`/`0x409` and tire-tooth count on `0x233`.
   - Gentle 0 -> 25 -> 50 -> 100% throttle ramp (or parked rev in N) -> pins down `0x210 B2`, `0x3D1 B01`, `0x214`/`0x312` torque scale, `0x608 B23`, `0x411 B2[7:3]`, and `0x214 B7` / `0x308 B7`.
3. **Optional USB/Wi-Fi SLCAN capture** (if available) to eliminate the ~18-22% BLE drop rate when inspecting `0x220 B2` instantaneous derivatives and `0x233` pulse ticks.

## 6. Known Open Questions

- `0x214 B7` & `0x308 B7` (`308_B7 = 2.000 * 214_B7 - 47.5`, `r=+1.000`): drops sharply during accel, recovers over seconds; best negative lag correlation is at `0s` (`r=-0.398` vs `0x210 B2`, `r=-0.622` vs `0x608 B0`). Candidate: EGR valve / boost-vacuum / intake temp / injector or rail-related quantity.
- `0x608 B23` (`0..4604`): high on both DFCO (`~669` at 1761 RPM) and hard accel (`~2362` at 1704 RPM), low at idle (`~181`). Strongly linked to `0x411 B2[7:3]` (`r=+0.814`). Candidate: MAF, exhaust/turbo flow, or instantaneous fuel/load metric.
- `0x408 B2` (`0x84->0x82->0x80->0x7E`, `0x88` in `#25`) & `0x408 B0/B6` & `0x320 B5` (`0x8A..0x94` step 2) & `0x412 B0[0]:B1` (`226..261`).
- Static IDs `0x222`, `0x331`, `0x335`, `0x34A`, `0x370`, `0x526`, `0x609`: invariant across both captures (6.6 h apart).
- Mapping `NM_Node_500/506/507/509/513/514/516` to physical ECU names (ECM, TCM, ABS/ESP, BCM, SAS, Cluster, AWD/4WD/Airbag/EPB).
