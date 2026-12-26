# 2022 SsangYong Musso (D22DTR) — Field Validation & UDS Discovery Task List

Actionable printable field checklist for the next in-vehicle session to (1) discover active UDS/OBD-II ECUs and read DTCs, and (2) capture the isolated CAN maneuvers needed to promote [ssangyong_musso_2022_d22dtr_draft.dbc](ssangyong_musso_2022_d22dtr_draft.dbc) from `candidate` to `confirmed`.

- **ODD tracker (source of truth):** [odd/tasks/musso-d22dtr-field-validation.md](../odd/tasks/musso-d22dtr-field-validation.md)

- **Companion report:** [2026-12-25-musso-d22dtr-can-re-report.md](2026-12-25-musso-d22dtr-can-re-report.md)
- **Draft DBC:** [ssangyong_musso_2022_d22dtr_draft.dbc](ssangyong_musso_2022_d22dtr_draft.dbc)
- **Hardware reference:** [2026-12-19-prototipo-1-wifi.md](2026-12-19-prototipo-1-wifi.md) and [wican-esp32c3-stock-pinout.md](wican-esp32c3-stock-pinout.md)
- **Target vehicle:** `ssangyong_musso_2022_d22dtr` (`KPAX62EESMP139113`, 11-bit 500 kbps CAN on pins `6/14`)

> **Safety & DB Guardrails**
> - Do **not** delete or modify duplicate sessions `#24`, `#26`, or `#28`.
> - Keep DTC operations **read-only** (`19 02/04/06`). Do **not** send `14` (clear DTCs) unless explicitly intended.
> - Do **not** import the draft `.dbc` into the live DB or overwrite `ssangyong_musso_2022_d22dtr` until post-capture validation is approved.
> - Perform all stationary maneuvers in a safe parked area with **foot on brake** before shifting gears.

---

## 0. Pre-Session Hardware & Firmware Checklist

- [ ] **Check `R2` (`120 Ω`) on the `SN65HVD230` module:** Measure resistance between `CANH` and `CANL` while disconnected from the vehicle. If it reads `~120 Ω`, remove/disable `R2` before leaving the adapter attached in `normal` mode (the vehicle bus is already terminated).
- [ ] **Verify `wican-fw` (non-PRO `v4.21`) settings at `http://192.168.80.1`:**
  - `protocol`: `"elm327"` (for Phase A active UDS/OBD; switch to SLCAN listen-only `L\r` only for Phase B passive capture)
  - `can_datarate`: `"500K"`
  - `can_mode`: `"normal"` (required for active UDS/OBD ACKs & TX in Phase A)
  - `ecu_protocol`: `"6"` (11-bit / 500 kbps; `wican-fw` does not implement `ATSP0`)
  - `sleep_status`: `"disable"` (required without an external 12 V ADC divider)
  - `autopid_polling`: `"disable"`
- [ ] **Transport preference:** Prefer **Wi-Fi/TCP** over **BLE** if available for Phase B to avoid the `~18–22%` uniform BLE SLCAN frame drop observed in Session `#27`.
- [ ] **Expected quirk:** `ATRV` reading `~2.7–3.3 V` is normal without an external voltage divider. Use OBD `0142` (or `0x500..0x516 B3`) for real system voltage.
- [ ] **Clock/notes ready:** Start a voice memo, stopwatch, or phone notes app to record the exact **start UTC/local time** and **elapsed seconds** of each maneuver below.

---

## 1. Phase A — Active UDS / OBD-II ECU Discovery & Diagnostics

Run with **`can_mode: "normal"`**, **`protocol: "elm327"`**, **`ecu_protocol: "6"`**, ignition ON (engine idling preferred for live PIDs and stable voltage). Keep this as its **own separate session**.

- [ ] **A1. Verify ECM (`7E0/7E8`):** Confirm Delphi DCM6.2AP responds (`10 03` + `3E 80` keepalive if needed).
- [ ] **A2. Full 11-bit ECU discovery:** Run `standard_can_11bit` and `full_11bit_700_7ff` discovery scans to confirm which ECUs respond on pins `6/14` (especially `TCM` candidate `7E1/7E9`, plus ABS/ESP, BCM, SAS, Cluster, SRS, AWD/4WD, EPB).
- [ ] **A3. Read identification sheets (`F180..F19E`):** Save hardware/software/VIN/calibration IDs for every responding ECU (to also help identify the 7 NM nodes `0x500..0x516`).
- [ ] **A4. Read DTCs (read-only):** Query `19 02` (status mask), `19 04` (snapshot/freeze frame), and `19 06` (extended data) on every responding ECU. Do **not** run `14`.
- [ ] **A5. Baseline OBD-II snapshot:** Record `010C` (RPM), `010D` (speed), `0105` (coolant), `010F` (intake), `015C` (oil), `0142` (battery V), `0149` (pedal), `0104` (load), `0110` (MAF), `0123` (rail pressure), `012C` (EGR), `0170_ACT`/`0171`, `0178`/`017A`/`017C` (DPF).
- [ ] **A6. Optional `22 xxxx` DID sweep:** Sweep ECM (`7E0`) and TCM (`7E1`, if present) to discover proprietary PIDs not broadcast on passive CAN (DPF soot/regen, differential pressure, ATF temp, current gear, injector corrections).

---

## 2. Phase B — Passive CAN Maneuver Capture (`L\r` listen-only, ~3–5 min)

Switch to **passive SLCAN listen-only (`L\r`)** and start a fresh, clean recording. Pause `2–3 s` in neutral state between maneuvers so transitions are unmistakable in the log.

### B1. Stationary Maneuvers (Engine Idling, Safe Parking Spot)

| Step | Action | Hold | Target Signals Resolved | Notes / Timestamp (`s`) |
|---|---|---:|---|---|
| [ ] **1** | Baseline idle, wheel straight, foot **off** brake, lights off, doors closed, `P` | `5 s` | Baseline reference | `___ s` |
| [ ] **2** | Press brake pedal firmly, then release | `5 s ON / 5 s OFF` | `0x200 B1[0]`, `0x320 B4[2]`, `0x409 B0` | `___ s` |
| [ ] **3** | Steering: center → **90° LEFT** → center → **90° RIGHT** → center → quick L↔R sweep | `3 s` each | `0x220` sign polarity, `0x220 B2` rate scale, **`FL/RL` vs `FR/RR`** | `___ s` |
| [ ] **4** | **LEFT** blinker → OFF → **RIGHT** blinker → OFF → **HAZARDS** → OFF | `5 s / 2 s / 5 s / 2 s / 5 s` | `0x511 B2` Side A vs B, `0x412 B0[5]` | `___ s` |
| [ ] **5** | Foot on brake: `P → R → N → D → N → P` | `5 s` each | `0x208 B1`, `0x320 B4[4]`, `0x3D2 B0[3]`, `0x511` | `___ s` |
| [ ] **6** | Engage EPB / handbrake → release → engage | `5 s` each | `0x208 B1[4]`, `0x3D2 B0`, `0x511` | `___ s` |
| [ ] **7** | Lights: OFF → parking/DRL → low beam → high beam → fogs → OFF | `3 s` each | `0x511 B1/B4/B5`, static IDs (`0x331`/`0x370`) | `___ s` |
| [ ] **8** | Driver door OPEN → CLOSE; seatbelt UNBUCKLE → BUCKLE | `3 s` each | `0x511 B1/B4/B5`, `0x3D2`, `0x526`/`0x609` | `___ s` |
| [ ] **9** | A/C OFF → ON (max fan 5 s) → OFF; optional 4H/4L toggle if safe | `5 s` each | `0x320 B5`, `0x408 B0/B2/B6`, `0x335`/`0x34A`/`0x222` | `___ s` |
| [ ] **10** | Gentle rev in `N`: idle → ~1500 → ~2500 → release | `3 s` each | `0x210 B2`, `0x3D1 B01`, `0x308 B12`, `0x212 B01` cap, `0x214`/`0x312` | `___ s` |

### B2. Road Test / Speed & Load Calibration (Safe Road + Co-Pilot or GPS Log)

Start a **GPS speed track** (1 Hz+ app on phone) synchronized with the capture start time — or record a short OBD `010D` session right before/after.

| Step | Action | Hold | Target Signals Resolved | Notes / Timestamp (`s`) |
|---|---|---:|---|---|
| [ ] **11** | Steady cruise at **30 km/h** (dash & GPS) | `5 s` | Speed factor (`0.06944` vs `0.070` vs `0.0703125`), `0x233` tooth count | `___ s` |
| [ ] **12** | Steady cruise at **50 km/h** (dash & GPS) | `5 s` | Same across `0x200`/`0x208`/`0x320`/`0x330`/`0x408`/`0x409` | `___ s` |
| [ ] **13** | Steady cruise at **80 km/h** (dash & GPS) | `5 s` | Linear check at higher speed + 5th/6th gear ratio | `___ s` |
| [ ] **14** | Gentle straight-line acceleration (`0 → 25 → 50 → 75%` pedal) + full lift-off coast (DFCO) | `~15 s` | `0x214`/`0x312` torque scale, `0x308 B0[4:3]`, `0x608 B23`, `0x411 B2[7:3]`, `0x214 B7` / `0x308 B7` | `___ s` |
| [ ] **15** | One clean **LEFT** turn at 15–25 km/h (separate from Step 3) | `~5 s` | Independent moving confirmation of **`FL/RL` vs `FR/RR`** | `___ s` |
| [ ] **16** | *(Optional, cold start < 60 °C)* Log warmup past `64 °C` and `80 °C` | until `82 °C` | Re-confirm `0x320 B6[0]`, `0x525`, `0x320 B4[0]` | `___ s` |

---

## 3. Phase C — Optional Quick OBD-II Paired Ground Truth

If you want exact `Nm` / `g/s` / `%` calibration for the remaining engine-domain unknowns (`0x214 B7`, `0x308 B7`, `0x608 B23`, `0x411 B2[7:3]`, `0x408 B2`), run a short **active OBD-II capture** (separate session, `can_mode=normal`) polling:
- [ ] `0104` (load %), `0149` (pedal %), `010C` (RPM), `010D` (km/h), `0110` (MAF g/s), `0123` (rail bar), `012C` (EGR %), `0170_ACT` (boost kPa), `0171`, `0105` (coolant °C), `015C` (oil °C), `010F` (intake °C), `0142` (V)
- [ ] Execute the same gentle `N` rev (`idle → 1500 → 2500 → release`) and one `30 → 50 km/h` pull.

---

## 4. Phase D — Post-Capture Analysis & DBC Promotion (At Desk)

- [ ] **D1.** Export new session(s) from `/app/data/obd_studio.db` in **read-only** mode (`?mode=ro`). Leave `#24`, `#26`, `#28` intact.
- [ ] **D2.** Check BLE/Wi-Fi drop rate via rolling counters (`0x300`, `0x200`, `0x220`, `0x500..0x516`).
- [ ] **D3.** Match timestamps from Phase B against raw frames and resolve:
  - `SideA` / `SideB` → `FL/FR/RL/RR` (`0x200`, `0x208`, `0x233`)
  - Steering polarity & exact `0x220 B2` rate scaling (`deg/s/bit`)
  - Turn signal side (`0x511 B2`) + `0x412 B0[5]`
  - Exact speed factor across `0x200`, `0x208`, `0x320`, `0x330`, `0x408`, `0x409` and `0x233` ticks/rev
  - Gear/EPB/lights/door/AC flags (`0x208 B1`, `0x320 B4/B5`, `0x3D2 B0`, `0x511 B1/B4/B5`, static IDs)
  - Engine/thermal unknowns (`0x214 B7`, `0x308 B7`, `0x608 B23`, `0x411 B2[7:3]`, `0x408 B0/B2/B6`, `0x412 B0[0]:B1`)
- [ ] **D4.** Update [ssangyong_musso_2022_d22dtr_draft.dbc](ssangyong_musso_2022_d22dtr_draft.dbc) (or promote to `ssangyong_musso_2022_d22dtr.dbc`) renaming verified signals and finalizing factors/offsets/`VAL_` tables.
- [ ] **D5.** Re-verify with `dbc_importer.parse_dbc()` (`0` warnings) + `protocol_engine.decode_signal()` across Session `#27`, `#25`, and the new capture.
- [ ] **D6.** Run offline re-decode dry-run on `#27` (verify RPM, speed, steering, brake, coolant, blinkers, voltages match expectations).
- [ ] **D7.** **Ask explicit approval** before importing the final `.dbc` into `ssangyong_musso_2022_d22dtr` (`POST /api/vehicles/ssangyong_musso_2022_d22dtr/import-dbc` or `import_dbc` MCP tool) and updating discovered UDS modules (`vehicle_modules`).

---

## 5. Signal Resolution Matrix (Quick Lookup)

| Open Item / ID | Current Status | Resolved By Step |
|---|---|---|
| `0x200`/`0x208`/`0x233` (`FL/RL` vs `FR/RR`) | `confirmed-relation` (`SideA/B`) | **B1-3**, **B2-15** |
| `0x200 B1[0]` & `0x320 B4[2]` (brake switch) | `candidate` | **B1-2** |
| `0x200`/`0x208`/`0x320`/`0x330`/`0x408`/`0x409` speed factor | `candidate` (`~0.06944–0.07031`) | **B2-11..13** |
| `0x220` steering polarity & `B2` rate scale | `candidate` | **B1-3** |
| `0x208 B1[4]`, `0x320 B4[4]`, `0x3D2 B0[1,3]` (Park/EPB/Gear) | `unknown` / `candidate` | **B1-5**, **B1-6** |
| `0x511 B2` (Side A vs B) & `0x412 B0[5]` | `candidate` | **B1-4** |
| `0x511 B1/B4/B5` (lights/doors/belt) | `unknown` | **B1-7**, **B1-8** |
| `0x210 B2`, `0x3D1 B01`, `0x214`/`0x312` torque factor | `candidate` | **B1-10**, **B2-14**, **C** |
| `0x214 B7`, `0x308 B7`, `0x608 B23`, `0x411 B2[7:3]` | `unknown` | **B1-10**, **B2-14**, **C** |
| `0x408 B0/B2/B6`, `0x320 B5`, `0x412 B0[0]:B1` | `unknown` | **B1-9**, **B2-16**, **C** |
| `0x320 B6[0]`, `0x525`, `0x320 B4[0]` (`64 °C` / `80 °C`) | `candidate` | **B2-16** |
| Static IDs (`0x222`, `0x331`, `0x335`, `0x34A`, `0x370`, `0x526`, `0x609`) | `unknown` | **B1-7..9** |
| Physical ECU names for `0x500..0x516` + DTCs | `candidate` / missing | **A2**, **A3**, **A4** |
