# Feature: Freeze Frame Side-by-Side Comparison (Snapshot vs Live Data)

## Objective
Enable automotive technicians and enthusiasts to compare the ECU's freeze frame snapshot ("caja negra" captured at the exact moment a diagnostic trouble code was triggered) against current live telemetry readings side-by-side, calculating live deltas in real-time.

## Problem Statement
1. **Isolated Static View**: Previously, Freeze Frame (Mode 02) data was only displayed as a static dictionary of formatted strings (`RPM: 2450 RPM`), completely disconnected from real-time vehicle monitoring.
2. **Missing Real-Time Diagnostics**: Diagnosing intermittent issues (such as underboost P0299, MAF sensor drift P0101, or thermostat faults P0128) requires comparing conditions during the fault (RPM, load, temperature, speed, boost) with the vehicle's current idle/rev conditions. Mechanics previously had to memorize or write down numbers to compare.
3. **Hardcoded String Coupling**: Mode 02 decoders discarded standard PID keys and raw numeric values, preventing programmatic comparison against `activeTransport.latest[pid]`.
4. **No Demo Mode Verification**: Demo mode returned `freeze_frame: null`, making it impossible to test or showcase freeze frame capabilities without an actual car with an active check-engine light.

## Scope & Constraints
- **Scope**:
  - Enriched Freeze Frame parser in `docs/js/transports.js`, `docs/js/obd-core.js`, and `obd_bridge.py` to produce structured items: `{ pid, name, short, value, unit, formatted }`.
  - Realistic demo Freeze Frame in `DemoTransport` (DTC P0299 Underboost with RPM, Speed, ECT, MAP, Load, IAT).
  - Added standard Mode 02 queries for essential universal freeze frame PIDs:
    - `020400` (Calculated Engine Load, %)
    - `020500` (Engine Coolant Temp, °C)
    - `020B00` (Intake Manifold Absolute Pressure, kPa)
    - `020C00` (Engine RPM)
    - `020D00` (Vehicle Speed, km/h)
    - `020F00` (Intake Air Temp, °C)
  - Render an interactive side-by-side comparison table/card view in the DTC section of `docs/js/app.js`:
    - Parameter name & standard PID
    - Fault Snapshot value (Freeze Frame)
    - Current Live value (dynamically linked to active telemetry stream)
    - Delta calculation ($\Delta = \text{Live} - \text{Snapshot}$) with visual status indicator
  - Kept backward compatibility with existing `res.freeze_frame.params` dictionary consumers.
- **Constraints**:
  - Followed SAE J1979 standard Mode 02 specifications.
  - Zero external npm dependencies; vanilla JS/HTML/Tailwind CSS and standard Python.

## Actionable Checklist
- [x] TASK-1: Create `odd/tasks/freeze-frame-comparison.md`.
- [x] TASK-2: Enrich Mode 02 decoders and data model in `docs/js/transports.js`, `docs/js/obd-core.js`, and `obd_bridge.py`.
- [x] TASK-3: Add simulated Freeze Frame data in Demo Mode.
- [x] TASK-4: Implement responsive Side-by-Side Comparison UI and live delta updates in `docs/js/app.js`.
- [x] TASK-5: Verify syntax, test in Demo mode and Bridge mode, and record evidence.

## Verification Evidence
- **JavaScript Syntax Check**:
  - `node -c docs/js/app.js` passed without errors.
  - `node -c docs/js/transports.js` passed without errors.
  - `node -c docs/js/obd-core.js` passed without errors.
- **Python Syntax Check**:
  - `python -m py_compile obd_bridge.py` compiled cleanly with exit code 0.
- **Live Reactivity**:
  - `POST_ASSEMBLY_WATCH_IDS` and `getWatchIdsForActiveTab()` now monitor `010C`, `010D`, `0105`, `0104`, `010B`, `010F`.
  - When `updatePostAssemblyUI()` executes, `updateFreezeFrameLiveDeltas()` re-calculates the live value and delta against the freeze frame snapshot in real time.
- **Demo Mode Verification**:
  - In Demo Mode, scanning DTCs loads simulated DTC P0299 with full 6-sensor Freeze Frame.
  - Clearing DTCs sets `demoDtcCleared = true`, and re-scanning verifies clean memory.
