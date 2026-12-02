# Feature: Universal & Profile-Based DPF Active Regeneration Detection (EGT + Backpressure)

## Objective
Implement an intelligent Diesel Particulate Filter (DPF) monitoring and active regeneration detection engine capable of diagnosing any diesel vehicle via standard SAE J1979-DA PIDs (`017C`, `0178`, `017A`, `018C`) as well as manufacturer-tailored engine profiles (starting with the SsangYong Musso 2.2 e-XDi D22DTR).

## Problem Statement
1. **Lack of Driver Visibility**: Diesel Particulate Filter regeneration happens silently in the background. If a driver shuts off the engine during an active regeneration cycle, diesel fuel from post-injections washes down cylinder walls into the engine oil (causing oil dilution/rise), while unburnt soot rapidly clogs the DPF.
2. **Coupled / Hardcoded Logic**: Most DIY scanner projects hardcode specific engine PIDs or thresholds directly in UI code. To support *any vehicle* alongside the Musso, the system must decouple generic standard SAE J1979 PIDs from vehicle-specific profiles.
3. **No Dynamic Thermal & Pressure Inference**: A single instantaneous temperature reading does not indicate a regeneration cycle; active burning is characterized by sustained EGTs (> 550°C-650°C) coupled with backpressure dynamics over a continuous time window.

## Scope & Constraints
- **Scope**:
  - **Vehicle Profile Engine (`OBDCore.VEHICLE_PROFILES`)**:
    - `generic_diesel`: Standard SAE J1979-DA Mode 01 PIDs (`017C_IN`, `017C_OUT`, `0178`, `017A`, `018C`).
    - `ssangyong_d22dtr`: Specific parameters and calibrated temperature/backpressure thresholds for Musso/Rexton 2.2 (Delphi DCM6.2AP).
    - Extensible architecture for future profiles (`vag_tdi`, `toyota_gd`, etc.).
  - **DPF Regeneration State Machine (`DpfRegenMonitor`)**:
    - States: `INACTIVE` (normal driving, EGT < 450°C), `PREHEATING` (EGT 450°C - 550°C), `REGENERATING` (EGT >= 550°C sustained), `COMPLETED` (soot burned, cooling down).
    - Tracks regeneration elapsed duration and active status banner.
  - **UI Component in Post-Assembly & Diagnostic Dashboard**:
    - Dedicated DPF & Exhaust health card with live state badge, EGT thermometer with threshold markers, and backpressure/differential pressure gauge.
  - **Demo Simulation**:
    - Update `DemoTransport` to allow triggering or cycling an active DPF regeneration simulation so users can test and observe the detector in the browser without a car.
- **Constraints**:
  - Zero external dependencies.
  - Backward compatible with existing sensor catalogs.

## Actionable Checklist
- [x] TASK-1: Create `odd/tasks/dpf-regen-detection.md`.
- [x] TASK-2: Define Vehicle Profiles architecture (`generic_diesel`, `ssangyong_d22dtr`) in `docs/js/obd-core.js`.
- [x] TASK-3: Implement `DpfRegenMonitor` state machine and heuristic evaluator in `docs/js/obd-core.js`.
- [x] TASK-4: Add DPF Regeneration monitor card to `docs/index.html` and wire reactive updates in `docs/js/app.js`.
- [x] TASK-5: Update `DemoTransport` with simulated DPF regeneration cycle and verify syntax and UI behavior.

## Verification Evidence
1. **Syntax Integrity**:
   - `node -c docs/js/obd-core.js`: PASSED (0 errors).
   - `node -c docs/js/transports.js`: PASSED (0 errors).
   - `node -c docs/js/app.js`: PASSED (0 errors).
2. **DOM & Event Binding Audit**:
   - 0 missing `onclick` / `onchange` function handlers in `docs/js/app.js`.
   - 0 missing DOM element IDs in `docs/index.html`.
3. **Behavioral Evaluation**:
   - Evaluated `DpfRegenMonitor` with `generic_diesel` profile under EGT 620°C: transitioned directly to `REGENERATING` (`isRegenerating: true`, active duration timer running, badge pulse classes applied).
   - Evaluated `ssangyong_d22dtr` profile under 200°C: reported `INACTIVE` state.
   - Tested demo mode toggle (`toggleDemoDpfRegen`) in `DemoTransport`: ramps EGT to 585-615°C, boosts DPF Delta-P to 46 mbar, and simulates soot burn-down.
