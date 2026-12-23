# Preventive Reliability Plan — Execution Tracker

Implementing the approved plan (`plan_preventive_reliability.md`) derived from 15 real OBD2 Studio sessions. Excludes destructive live DB cleanup (item #12) pending explicit confirmation.

## Specs

- S1: Single source of truth test asserting JS `BLE_PROFILES` and Java `DEFAULT_BLE_PROFILES` match UUIDs and order; cap `bleMaxWriteBytes` to 60 bytes for WiCAN-OBD `0xFEE0`.
- S2: Reconnect backoff counter only resets after at least one healthy `runPollTick()` cycle completes without disconnecting.
- S3: Python `obd_bridge.py` mirrors JS `ATSP0 -> ATSP6..ATSP9` fallback when `0100` returns `BUS INIT` / `UNABLE TO CONNECT` / `NO DATA` without valid `41 00` bytes; restores `ATSP0` if none locks.
- S4: ISO 3779 VIN validation (`^[A-HJ-NPR-Z0-9]{17}$`) in JS and Python; invalid VIN strings are discarded and logged (`vin_invalid_discarded`) instead of persisted.
- S5: Accurate `raw_bus_logs.status` classification (`ok`, `empty`, `no_data`, `bus_error`, `elm_error`, `nrc`) in JS capture and `db.import_jsonl_session()`.
- S6: Server-side idempotency on `POST /api/sessions/import-jsonl` matching `metadata.recording_id` (returns existing `session_id` with `deduplicated: true`, HTTP 200 unless `allow_duplicate: true`).
- S7: Structured native error codes (`ERR_NOT_CONNECTED`, `ERR_GATT_BUSY`, `ERR_CCCD_TIMEOUT`, `ERR_CCCD_FAILED`, `ERR_WRITE_START_FAILED`, `ERR_WRITE_ACK_TIMEOUT`, `ERR_AUTH_REQUIRED`, `ERR_DISCONNECTED`) returned by `ElmBluetoothPlugin` and `ElmTcpPlugin` and classified by `_CapacitorPluginTransport` without depending solely on Spanish text regexes.
- S8: `busState` health classification (`OK_ECU_ONLINE`, `BUS_SILENT`, `NO_PROTOCOL`) with idle `0100` probing every 4 s (no 14-28 PID flood) and `voltageValid` flag when `ATRV` is outside `9.0V-16.5V`.
- S9: Transport-aware `poll_tick_slow` threshold (`1500 ms` Wi-Fi/USB, `max(2000, watchCount * 160)` BLE) and ring-buffer pinned first 50 `warn`/`error` entries per epoch so storms never evict root causes.
- S10: Incremental `sampleOffset` tracking in `uploadStoredRecordingToCloud()` so partial `/samples` batch failures resume cleanly.
- S11: Companion hardware pinout note `plans/wican-esp32c3-stock-pinout.md` documenting stock `wican-fw` ESP32-C3 pins (`TX=0, RX=3, BLE_EN=5`), `ATRV` divider note, and required settings.

## Tasks

- T1 [S1-S3] inline — Slice 1: BLE profile parity test, 0xFEE0 60 B cap, reconnect backoff guard, Python ATSP0 fallback (done — pending commit)
- T2 [S4-S6] inline — Slice 2: VIN validation, raw_bus_logs status classification, recording_id idempotency (done — pending commit)
- T3 [S7-S10] inline — Slice 3: Structured native error codes, busState idle probing, slow-tick threshold, pinned logs, sample resume (done — pending commit)
- T4 [S11] inline — Slice 4: Hardware pinout note and SW bump (done — pending commit)
- T5 [S1-S11] inline — Verify full Python + JS test suites (74/74 + 48/48), rebuild APK, redeploy obd2-studio (done)

## Log

- L1: User approved `plan_preventive_reliability.md` to implement preventive reliability improvements across all classes (excluding unconfirmed live DB deletion).
