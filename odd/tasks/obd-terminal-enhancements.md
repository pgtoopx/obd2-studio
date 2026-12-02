# Feature: OBD Terminal Enhancements (Persistent History, Autocomplete & Inline Decoding)

## Objective
Upgrade the built-in raw OBD-II/AT terminal from a bare volatile prompt into a high-productivity diagnostics console featuring persistent command history, fuzzy/prefix autocompletion of known SAE J1979 PIDs and ELM327 AT commands, and automatic inline decoding of hexadecimal responses.

## Problem Statement
1. **Volatile Command History**: Previously, `termHistory` was kept only in memory (`let termHistory = []`). As soon as the user refreshed the browser or reopened the PWA, all past diagnostic commands were wiped out.
2. **High Cognitive Load**: Users had to memorize hexadecimal PIDs (e.g., `0105`, `010C`, `010B`, `0902`, `1902FF`) and ELM327 AT configuration strings. No hints or autocomplete options were provided while typing.
3. **Raw Hex Incomprehensibility**: Raw responses (like `41 05 7B`) required manual calculation (`0x7B - 40 = 83 °C`) to understand what the ECU returned in the terminal.

## Scope & Constraints
- **Scope**:
  - Persisted terminal history in `localStorage` under key `obd2_term_history` (bounded to 60 most recent commands, avoiding adjacent duplicates).
  - Restored history on application startup with ArrowUp / ArrowDown navigation and prompt hint synchronization.
  - Curated catalog of known commands (`KNOWN_COMMANDS` + all sensors in `OBDCore.SENSOR_CATALOG`):
    - Standard SAE J1979 Mode 01 PIDs (`0105`, `010C`, `010B`, `0104`, `010D`, `010F`, etc.)
    - Core OBD-II Modes (`0100`, `0120`, `0140`, `0160`, `0180`, `020200`, `03`, `04`, `07`, `0902`, `0904`, `0A`)
    - Essential ELM327 AT commands (`ATZ`, `ATRV`, `ATDP`, `ATDPN`, `ATE0`, `ATE1`, `ATH0`, `ATH1`, `ATSP0`, `ATSP6`, `ATSH 7E0`, `ATMA`, `ATWS`, `ATBD`)
    - Common UDS commands (`1902FF`, `22F190`)
  - Added native HTML5 `<datalist id="termSuggestions">` paired with interactive `#termHint` and `Tab` keyboard autocompletion.
  - Inline decoding engine (`tryDecodeTerminalResponse`): Automatically parses raw ECU responses for standard Mode 01 PIDs (displaying engineering units and sensor name), Mode 09 VIN/Calibration ID, Mode 02 Freeze Frame DTCs, and ATRV battery voltage.
  - Simulated raw hex responses in `DemoTransport.sendRaw` for standard PIDs (`0100`, `0105`, `010C`, `010D`, `0104`, `010B`, `010F`, `020200`, `03`, `0902`, `0904`, `ATRV`, `ATDP`, `ATDPN`).
- **Constraints**:
  - Pure vanilla JavaScript + HTML5.
  - Zero performance overhead on keystrokes.
  - Backward-compatible with all existing terminal buttons (`sendQuickCmd`).

## Actionable Checklist
- [x] TASK-1: Create `odd/tasks/obd-terminal-enhancements.md`.
- [x] TASK-2: Implement persistent `termHistory` storage, load, and navigation in `docs/js/app.js`.
- [x] TASK-3: Add known commands catalog and autocomplete `<datalist>` in `docs/index.html` and `docs/js/app.js`.
- [x] TASK-4: Implement inline response decoding for standard Mode 01 and Mode 09 responses in the terminal output.
- [x] TASK-5: Verify syntax and behavior.

## Verification Evidence
- **JavaScript Syntax Check**:
  - `node -c docs/js/app.js` and `node -c docs/js/transports.js` passed with zero errors.
- **Persistence Verification**:
  - `TERM_HISTORY_KEY = "obd2_term_history"` loads on startup via IIFE and saves up to 60 commands avoiding sequential duplicates.
- **Autocomplete & Keyboard UX**:
  - HTML5 `<datalist id="termSuggestions">` populated dynamically with `KNOWN_COMMANDS` + `SENSOR_CATALOG`.
  - Pressing `Tab` fills prefix matches (e.g. `0105` or `ATRV`).
  - Typing triggers `onTermInput` which updates `#termHint` in real time with the command description.
- **Inline Decoding**:
  - Mode 01 responses (e.g. `41 05 7C`) decode to `84 °C (Temp. Refrigerante (ECT))`.
  - Mode 09 responses (e.g. `0902` VIN) decode ASCII string.
  - Mode 02 responses (e.g. `020200`) decode Freeze Frame DTC pair and description.
  - Tested in Demo mode with realistic raw hex simulator responses.
