# OBD2 Studio — Project Status & Traceability Index

Single-page operational snapshot of everything built, enabled in production, and still pending across `obd2-studio`. Built from repository `odd/tasks/*.md` logs, git history (`17a6afe`), live endpoints, and GitHub Actions run `51862916282`.

## Quick Snapshot

| Surface | Live State | Reference |
|---|---|---|
| **Git `main`** | `17a6afe` (`v1.0.45`, `versionCode 55`) | `origin/main` |
| **Frontend (PWA)** | `https://obd2.cognifycl.online` — **`obd2-studio-v44`** (Cloudflare Pages `obd2-studio`) | `wrangler.jsonc`, `deploy-pages` CI job |
| **Backend API & MCP** | `https://obd2-api.cognifycl.online` — commit `17a6afe` (`127.0.0.1:8085` on `nexus`) | `deploy-web` CI job, `compose.obd2-studio.yml` |
| **Android APK** | Built & published to rolling `latest` GitHub Release | `Build & Publish Android APK` CI job |
| **CI Pipeline** | Run `51862916282` — **4/4 jobs green** (`test`, `deploy-pages`, `deploy-web`, `build-apk`) | `.github/workflows/build-android-apk.yml` |
| **Test Suite** | Python `91/91` OK (`28.479s` at `1b827f8`; `6/6` targeted OK at `17a6afe`), Node `53/53` OK, all JS `node -c` OK | `tests/` |

> **Deployment split note:** Frontend (`obd2.cognifycl.online`) and backend (`obd2-api.cognifycl.online`) are deployed independently. `docs/app-meta.json` stamps `frontendMode: "split"` with `defaultCloudUrl: "https://obd2-api.cognifycl.online"`. Cloudflare Pages secrets (`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`) are configured via least-privilege token `obd2-studio-pages-deploy` (`Pages Read` + `Pages Write`).

---

## Completed Work & Traceability Matrix

### Core Platform & Diagnostics

| Feature / Milestone | Status | Trace |
|---|---|---|
| Vehicle Database, Inheritance & VIN Auto-Fill | `done` | [`odd/tasks/vehicle-database-integration.md`](tasks/vehicle-database-integration.md) |
| AI MCP Server, Raw Log Analyzer & OpenAPI Docs | `done` | [`odd/tasks/ai-mcp-api.md`](tasks/ai-mcp-api.md) |
| Smart Adapter Fingerprinting & Full Bus Protocols (`J1850`, `J1939`, `MS-CAN`, `SW-CAN`, `ISO 9141-2`) | `done` | [`odd/tasks/etapa1-protocolos-adaptador.md`](tasks/etapa1-protocolos-adaptador.md) |
| Lawicel SLCAN Transport & Passive Bus Sniffer (`ATMA`/`STM`/SLCAN) | `done` | [`odd/tasks/etapa2-slcan-sniffer.md`](tasks/etapa2-slcan-sniffer.md) |
| Offline Re-decoder & Vector `.dbc` Importer (Python/JS/HTTP/MCP) | `done` | [`odd/tasks/etapa3-dbc-redecoder.md`](tasks/etapa3-dbc-redecoder.md) |
| Field CAN Recording & Isolated Manual Sessions | `done` | [`odd/tasks/field-can-recording.md`](tasks/field-can-recording.md), `2b7a280` |
| Cross-Layer Session Execution Logging (`app_logs`) | `done` | [`odd/tasks/session-execution-logging.md`](tasks/session-execution-logging.md) |
| Musso Issue #1 Decoding, Timeouts, Reconnect & PID Additions | `done` | [`odd/tasks/musso-issue-1-fixes.md`](tasks/musso-issue-1-fixes.md) |
| DPF Active Regeneration Detection (EGT + Backpressure) | `done` | [`odd/tasks/dpf-regen-detection.md`](tasks/dpf-regen-detection.md) |
| Freeze Frame Side-by-Side Comparison | `done` | [`odd/tasks/freeze-frame-comparison.md`](tasks/freeze-frame-comparison.md) |
| Preventive Reliability Plan (BLE `0xFEE1` 60 B cap, `ATSP6..9` fallback, VIN/status checks, structured native errors, idempotent sync) | `done` *(excludes item #12 live DB cleanup)* | [`odd/tasks/preventive-reliability.md`](tasks/preventive-reliability.md), `be4f8f4`, `472913e`, `2ba3050` |

### UI, Mobile & Delivery

| Feature / Milestone | Status | Trace |
|---|---|---|
| Connection Hub Redesign (Mobile & Desktop) | `done` | [`odd/tasks/connection-ui-redesign.md`](tasks/connection-ui-redesign.md) |
| OBD Terminal Enhancements (History, Autocomplete, Inline Decode, Mutating Guard) | `done` | [`odd/tasks/obd-terminal-enhancements.md`](tasks/obd-terminal-enhancements.md) |
| PWA Web Share Sheet | `done` | [`odd/tasks/pwa-share-sheet.md`](tasks/pwa-share-sheet.md) |
| Modularity & UX Improvements | `done` | [`odd/tasks/modularity-and-ux-improvements.md`](tasks/modularity-and-ux-improvements.md) |
| Frontend/Backend Separation, Landing Page (`docs/index.html`) & User Guide (`docs/guide.html`, `GUIDE.md`) | `done` | [`odd/tasks/frontend-separation-landing-docs.md`](tasks/frontend-separation-landing-docs.md) |
| Responsive Compact Redesign (`v30`) | `done` *(tracker still showed T5 `in progress`; subsequent `v31..v44` shipped on `main`)* | [`odd/tasks/responsive-compact-redesign.md`](tasks/responsive-compact-redesign.md) |
| Comprehensive UI Audit & Polish | `done` | [`odd/tasks/ui-comprehensive-audit.md`](tasks/ui-comprehensive-audit.md) |
| Native Android Passive CAN Sniffing (BLE & Wi-Fi TCP) + Chunk Upload Retry | `done` | `4573139`, `1354f3f`, `8c19758`, `6479ab7` |
| Automated Cloudflare Pages CI (`wrangler.jsonc`, `deploy-pages`, `AGENTS.md` split fix) | `done` | `45ac193`, CI run `51862579409` |

### Phase 1 & Phase 2 — Passive-to-Code & Safe UDS Bidirectional

| Slice | Status | Commit |
|---|---|---|
| Phase 1: `can_diff.py` (window A/B diff, rolling counters, checksums) & `dbc_exporter.py` (round-trip `.dbc`, Python/JS codecs) | `done` | `f01a1f7` |
| Phase 2: `uds_bidirectional.py` (`10 03` + `3E 80`, `0x2F`/`0x31`/`0x2E`/`0x27`, `NRC 0x78`, interlocks rejecting invalid `ATRV`, non-destructive probe `31 03`/`2F 00`, `check_wican_status`) | `done` | `aa28458` |
| Bridge, HTTP API (`/api/can/diff`, `/export-dbc`, `/generate-codec`, `/api/uds/*`, `/api/adapters/wican-status`) & MCP tools | `done` | `caa4497` |
| PWA UI: `Exportar .DBC`, `Codec .py`, UDS Bidirectional panel + `Devolver Todo (2F 00)`, `sw.js` `v43` | `done` | `2a53cff` |
| Independent verification hardening (B1–B5: disconnect cleanup, per-thread keepalive `Event`, strict MCP `confirm is True`, HTTP/MCP validation, SSRF/redirect guard + `pprint.pformat` + JS `xor8`/`rolling_counter_mod`) | `done` *(recheck PASS)* | `1b827f8` |
| Hardware doc correction (`R2` 120 Ω removal — never jumper/bridge `CANH`–`CANL`) | `done` | `de3ef5d` |
| Phase 2 completion: `canDiffPanel` UI, `Codec .mjs` button, `Estado WiCAN` badge/check, `CM_ BO_` export, `sw.js` `v44` | `done` | `17a6afe` |

Tracker: [`odd/tasks/passive-codegen-uds-bidirectional.md`](tasks/passive-codegen-uds-bidirectional.md)

---

## Enabled Capabilities (By Layer)

| Layer | Enabled Features |
|---|---|
| **SQLite & Catalog (`db.py`)** | Multi-vehicle profiles with inheritance, `vehicle_modules`, `signals`, `vehicle_functions` (`safety_level`), `connections`, `diagnostic_sessions`, `raw_bus_logs` (`direction='rx_passive' \| 'tx_rx' \| 'tx_control'`), `telemetry_samples`, JSONL import/export, offline VIN/WMI catalog (`vin_lookup.py`, `vehicle_catalog.py`). |
| **Protocols & Transports (`protocol_frames.py`, `protocol_engine.py`, `transports.js`)** | ELM327/STN/SLCAN framing, ISO-TP reassembly + FlowControl (`0x30`), UDS NRC decoder, `ATSP6..9` fallback when `ATSP0` fails, Web BLE (`0xFEE1` 60 B cap), Web Serial, Wi-Fi TCP bridge, Capacitor native BLE/TCP plugins, `DemoTransport` & offline Replay. |
| **Passive CAN & Codegen (`raw_analyzer.py`, `can_diff.py`, `dbc_importer.py`, `dbc_exporter.py`)** | Live passive sniffing (`L\r`, `ATMA`, `STM`), offline re-decoding (`force_redecode`), window A/B bit/byte/u16-BE diffing with rolling-counter & checksum masking, `.dbc` import & lossless export (`CM_ BO_`, `CM_ SG_`, `VAL_`), Python & JS decoder/encoder generation (`xor_nibble_high`, `even_parity_bit`, `xor8`, `rolling_counter_mod`). |
| **Safe UDS Bidirectional (`uds_bidirectional.py`, `obd_bridge.py`)** | Extended session (`10 03`) with per-thread `3E 80` keepalive, bounded `NRC 0x78` retry, `0x2F` IO control with active tracking + auto `2F 00` on close/disconnect, `0x31` routine control, `0x2E` write DID with pre-read `0x22` backup & restore, `0x27` seed/key builders, real-telemetry interlocks (`RPM`, `speed`, `brake`, `0142`/CAN voltage rejecting invalid `ATRV`), non-destructive NRC probe (`31 03` / `2F 00`), local-only `wican-fw` `/check_status` check. |
| **REST API & MCP (`server.py`, `mcp_server.py`)** | Full REST API + stdio/HTTP `/mcp` server including `diff_can_windows`, `export_dbc`, `generate_can_codec`, `uds_control_status`, `uds_probe_capabilities`, `uds_io_control`, `uds_routine_control`, `uds_write_did` (strict `confirm=true` boolean required for mutating calls). |
| **PWA & Android (`docs/`, `mobile/`)** | Offline-first PWA (`v44`) with Landing, Guide, Live Monitor, Thermal/DPF, Freeze Frame diff, Multi-ECU Scanner, DID Sweep, UDS Bidirectional Controls, Raw Bus Inspector + Diff CAN A/B, DBC Import/Export + `.py`/`.mjs` Codec export, Terminal, Recordings & App Logs, Web Share Sheet, Capacitor Android APK. |

---

## Known Hardware / Operational Quirks

- **`SN65HVD230` `R2` (`120 Ω`):** Verify off-car resistance between `CANH` and `CANL`; if `~120 Ω`, desolder `R2` and leave pads **open** (never jumper/bridge — that shorts `CANH`–`CANL` to `0 Ω`). Leave `R1` untouched. See [`plans/2026-12-19-prototipo-1-wifi.md`](../plans/2026-12-19-prototipo-1-wifi.md).
- **`wican-fw` non-PRO (`ESP32-C3`):** Use `protocol: "elm327"`, `can_mode: "normal"`, `ecu_protocol: "6"`, `sleep_status: "disable"` for active UDS/OBD; `ATRV` reads `~2.9–3.3 V` without a 12 V divider (use `0142` or `0x500..0x516 B3`). Do not mix `L\r` listen-only with polling in the same session. See [`plans/wican-esp32c3-stock-pinout.md`](../plans/wican-esp32c3-stock-pinout.md).
- **BLE SLCAN packet loss:** Passive capture `#27` showed `~18–22%` uniform frame drop over BLE; prefer **Wi-Fi/TCP** for maneuver captures.
- **Pins `6/14` only:** No K-Line (pin 7) or secondary vendor buses on Prototype 1 wiring.
- **`obd2-api.cognifycl.online/sw.js` cache header:** `server.py` does not set `Cache-Control: no-cache` on `/sw.js`, so Cloudflare edge briefly cached `v43` even after `app-meta.json` updated to `17a6afe` (`v44`). Frontend `obd2.cognifycl.online/sw.js` already serves `v44` cleanly via `docs/_headers`.
- **Tailscale sidecar:** `TAILSCALE_OAUTH_KEY` rotation remains pending on `nexus-server` (backend runs on loopback `127.0.0.1:8085` behind Cloudflare Tunnel `openclaw`).

---

## Pending Work Checklist

### Priority 1 — Phase 0 (In-Vehicle Hardware & Discovery)

- [ ] Measure/remove `R2` (`120 Ω`) on the `SN65HVD230` module (leave open, re-verify `OL`).
- [ ] Run **A1–A6** (active UDS/OBD, `can_mode: "normal"`, `ecu_protocol: "6"`): ECU discovery (`standard_can_11bit`, `full_11bit_700_7ff`), `F180..F19E` ident sheets, read-only `19 02/04/06` DTCs, baseline PIDs, `22 xxxx` sweep, and safe `31 03` / `2F 00` probes.
- [ ] Run **B1–B2** passive maneuver capture (`L\r` listen-only, prefer Wi-Fi/TCP) with timestamps.
- [ ] Run `can_diff.py` (or the new UI `Diff CAN A/B` panel) on `#25`, `#27`, and the new capture to promote `candidate`/`unknown` signals in the draft Musso `.dbc`.
- [ ] Request explicit approval before importing the validated `.dbc` into the live `ssangyong_musso_2022_d22dtr` profile or cleaning duplicate sessions (`#24`, `#26`, `#28`, preventive reliability item #12).

### Priority 2 — Minor Software / Ops Polish

- [ ] Add `Cache-Control: no-cache, must-revalidate` for `/sw.js` and `no-store` for `/app-meta.json` in `server.py` (matching `docs/_headers`).
- [ ] Verify whether `wican-fw` `v4.21` `/check_status` requires auth on the user's bench unit and optionally add explicit `POST /store_config` mode-switch helper (only after confirmation).
- [ ] Close stale `T5` status line in [`odd/tasks/responsive-compact-redesign.md`](tasks/responsive-compact-redesign.md).
- [ ] *(Repo hygiene)* Decide whether to commit or archive the pre-existing untracked files in `plans/2026-12-25-*` and `plans/ssangyong_musso_2022_d22dtr_draft.dbc`.
- [ ] *(Infra)* Rotate `TAILSCALE_OAUTH_KEY` in Infisical if Tailscale sidecar access is desired again on `nexus-server`.

### Priority 3 — Phase 3 (Post-Field Automation & Control Packs)

- [ ] Add `generate_function_pack` (export confirmed DIDs + safe NRC probes + DBC signals into importable `vehicle_functions` JSON with interlock preconditions).
- [ ] Add pluggable `0x27` (*SecurityAccess*) key-provider hook only for modules proven to require it during Phase 0.
- [ ] Add optional ESP32 `TWAI` / C++ template generator for bench/replay nodes using verified checksum/counter rules.
- [ ] *(Optional)* Update GitHub Actions actions (`checkout@v4`, `setup-node@v4`, `setup-python@v5`) when Node 20 deprecation warnings matter.

---

## Next Step

Run **Phase 0** on the 2022 Musso (`R2` check → `A1–A6` → `B1–B2`), bring back the captured session IDs/results, and use `Diff CAN A/B` + `Exportar .DBC` to finalize the vehicle profile and scope **Phase 3**.
