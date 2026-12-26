# Feature: 2022 SsangYong Musso (D22DTR) — Phase 0 Field Validation & DBC Promotion

Objective: Execute in-vehicle Phase A (active UDS/OBD discovery + read-only DTCs + safe `31 03`/`2F 00` probes) and Phase B (Wi-Fi/TCP passive CAN maneuver captures) to promote `plans/ssangyong_musso_2022_d22dtr_draft.dbc` from `candidate` to `confirmed`.
Branch: `main` (field-evidence feature pending in-vehicle capture) | Delivery: `single-pr` (approval required before live DB import or cleanup) | Runners: `can_diff.py` / `Diff CAN A/B`, `dbc_importer.parse_dbc()`, `protocol_engine.decode_signal()`, `python3 -m unittest discover -s tests`

## Specs

- **S1 (Pre-Session Hardware & Firmware Guardrails):** Measure off-car `CANH`–`CANL` resistance on the blue `SN65HVD230`; if `~120 Ω`, desolder `R2` and leave pads open (never jumper/bridge; keep `R1` intact; re-verify `OL`). Configure `wican-fw` non-PRO (`http://192.168.80.1`) with `protocol: "elm327"`, `can_datarate: "500K"`, `can_mode: "normal"`, `ecu_protocol: "6"`, `sleep_status: "disable"`, `autopid_polling: "disable"`. Expect `ATRV` `~2.7–3.3 V` without a 12 V divider (use `0142` or `0x500..0x516 B3` for real voltage).
- **S2 (Phase A — Active UDS/OBD Discovery, Read-Only):** Run as a separate session in `can_mode: "normal"`: verify ECM `7E0/7E8`, run `standard_can_11bit` and `full_11bit_700_7ff` discovery, read `F180..F19E` identification sheets, read DTCs (`19 02/04/06` — never `14`), capture baseline OBD-II snapshot, optional `22 xxxx` DID sweep, and non-destructive capability probes (`31 03` / `2F 00` — never `31 01` or `2F .. 03`).
- **S3 (Phase B — Passive CAN Maneuver Capture):** Switch cleanly to passive SLCAN listen-only (`L\r`, separate session; prefer Wi-Fi/TCP over BLE to eliminate the `~18–22%` drop rate seen in session `#27`). Execute the isolated stationary maneuvers (`B1` steps 1–10) and steady-speed / single-turn road tests (`B2` steps 11–16) with UTC/elapsed-second timestamps.
- **S4 (Phase D — Offline Diff, Verification & DBC Promotion):** Export new session(s) read-only (`?mode=ro`), verify drop rate via rolling counters, run `can_diff.py` / `Diff CAN A/B` against `#25`, `#27`, and the new capture to resolve `SideA/SideB` (`FL/FR/RL/RR`), steering polarity, turn-signal side, exact speed scaling, gear/EPB/lights/door/AC flags, and engine/thermal unknowns. Update the `.dbc` and confirm `dbc_importer.parse_dbc()` returns `0` warnings plus dry-run decode matches expectations.
- **S5 (Safety & Live DB Non-Destructive Guardrails):** Do not delete or modify duplicate sessions `#24`, `#26`, or `#28` (preventive reliability item #12) and do not overwrite the live `ssangyong_musso_2022_d22dtr` DB profile without explicit user approval.

## Tasks

- [ ] **T1** (`S1`, field/hardware, `pending`, `Risk: item 5 (physical CAN termination)`): Verify/remove `R2` (`120 Ω`, leave open, confirm `OL`), confirm `wican-fw` settings at `http://192.168.80.1`, and prepare stopwatch/GPS clock.
- [ ] **T2** (`S2`, field/in-car, `pending`, `Risk: none (read-only & NRC probes)`): Execute Phase A (`A1–A6` + safe `31 03`/`2F 00` probes) and record the resulting SQLite session ID and responding ECU list.
- [ ] **T3** (`S3`, field/in-car, `pending`, `Risk: none (listen-only L\\r)`): Execute Phase B (`B1` steps 1–10, `B2` steps 11–16) with timestamps, preferring Wi-Fi/TCP over BLE.
- [ ] **T4** (`S3`, `S4`, field/optional, `pending`, `Risk: none`): Optional Phase C paired OBD-II ground-truth capture (`0104`, `0149`, `010C`, `010D`, `0110`, `0123`, `012C`, `0170_ACT`, `0171`, `0105`, `015C`, `010F`, `0142`).
- [ ] **T5** (`S4`, inline, `pending`, `Risk: none`): Run `can_diff.py` / `Diff CAN A/B` on `#25`, `#27`, and the new capture; update `.dbc` and verify `dbc_importer.parse_dbc()` (`0` warnings) + offline re-decode dry-run.
- [ ] **T6** (`S4`, `S5`, gated on user approval, `pending`, `Risk: item 1 (live DB profile import & optional session cleanup)`): After explicit user approval, import validated `.dbc` into `ssangyong_musso_2022_d22dtr`, update `vehicle_modules`, and decide fate of duplicate sessions `#24`, `#26`, `#28`.

## Log

- **L1 (2026-12-25):** User requested aligning the `plans/` files with Gentle AI ODD: `"revisa esos planes y que sigan lo de odd de gentle-ai."` Companion artifacts retained in `plans/`: [`2026-12-25-musso-d22dtr-can-re-report.md`](../../plans/2026-12-25-musso-d22dtr-can-re-report.md), printable field sheet [`2026-12-25-musso-d22dtr-validation-tasks.md`](../../plans/2026-12-25-musso-d22dtr-validation-tasks.md), and draft DBC [`ssangyong_musso_2022_d22dtr_draft.dbc`](../../plans/ssangyong_musso_2022_d22dtr_draft.dbc).
- **L2 (2026-12-26):** Verified draft DBC via `dbc_importer.parse_dbc()`: `ok=True`, `35` messages, `107` signals, `0` warnings. Hardware `R2` termination typo in `plans/2026-12-19-prototipo-1-wifi.md` already corrected in `de3ef5d`. Waiting on in-vehicle execution of `T1–T3`.
