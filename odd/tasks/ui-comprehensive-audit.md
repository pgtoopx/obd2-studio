# Task: UI Comprehensive Audit & Polish Post-Refactor

## Objective
Audit and verify the entire user interface across all 5 navigation tabs, modals, and responsive states following the connection hub, header redesign, recordings IndexedDB refactor, freeze-frame comparison, and terminal enhancements.

## Audit Scope
1. **Header & Navigation Bar**:
   - Connection indicator, live recording pulse, battery voltage, audio toggle, and quick report button.
   - Vehicle Identity Ribbon (`Mode 09` VIN, ECU name, Calibration ID) conditional rendering.
   - Tab switching across `#tab_post_assembly`, `#tab_all_sensors`, `#tab_custom_views`, `#tab_terminal`, `#tab_recordings`.
2. **Modal Architecture & Accessibility**:
   - `#connectionModal`: Stacking context, backdrop dismissal, ESC key dismissal, tab switching (BLE, Serial, Wi-Fi, Demo), touch target sizes (min 44-48px).
   - `#builderModal`: Fixed backdrop dismissal, ESC key dismissal, scroll-locking (`overflow-hidden`).
   - `#quickAddModal`: Fixed backdrop dismissal, ESC key dismissal, scroll-locking.
3. **Tab 1 — Post-Armado & DTC / Freeze Frame**:
   - Thermal summary cards, multi-series chart, checklist state persistence (`localStorage`), DTC scanning and KOEO clearing.
   - Interactive Freeze Frame side-by-side comparison table with live $\Delta$ delta updating.
4. **Tab 2 — All Sensors**:
   - Category filtering, real-time search, quick add to custom views.
5. **Tab 3 — Custom Views**:
   - Custom view switcher, widget rendering (gauge, chart, card), view builder, export views JSON.
6. **Tab 4 — OBD Terminal**:
   - Command history navigation (`ArrowUp`/`ArrowDown`), `localStorage` persistence.
   - Autocomplete with `<datalist>` and `Tab` key, `#termHint` technical descriptions, and inline response decoding.
   - Output container text-wrapping (`break-all`).
7. **Tab 5 — Recordings**:
   - IndexedDB listing, recording viewer panel, smooth auto-scroll to chart (`scrollIntoView`), CSV/JSON downloads, and PWA Web Share Sheet integration.

## Findings & Resolutions
1. **Modal Backdrop Dismissal**: `#builderModal` and `#quickAddModal` previously lacked backdrop click overlays; added backdrop elements with `onclick` handlers and `relative z-10` card positioning.
2. **Scroll Locking**: Opening `#builderModal` or `#quickAddModal` now locks body scrolling (`document.body.classList.add("overflow-hidden")`) consistently with `#connectionModal`.
3. **Global Keyboard Dismissal**: ESC key listener now universally closes whichever modal is open (`closeConnectModal()`, `closeViewBuilder()`, `closeQuickAddModal()`).
4. **Recording Viewer Ergonomics**: Clicking "👁️ Ver Gráfica" on a recording now smoothly scrolls `#recordingViewerPanel` into view (`scrollIntoView({ behavior: "smooth", block: "nearest" })`), solving a major mobile friction point where users had to scroll back up to find the opened chart.
5. **Terminal Overflow Guard**: Added `break-all` to `#termOutput` to prevent extra-long CAN/UDS dumps from breaking horizontal boundaries.

## Verification Evidence
- **Automated Function Audit**: All 102 `onclick` bindings (117 inline event handlers) in `docs/index.html` were verified against all JS files (`docs/js/app.js`, `obd-core.js`, `transports.js`, `storage.js`). Result: 0 missing functions.
- **DOM ID Audit**: All 296 `getElementById` calls (204 unique targets/prefixes) were checked against HTML and dynamic template prefixes. Result: 0 missing targets.
- **Syntax Check**: `node --check docs/js/app.js`, `node --check docs/js/obd-core.js`, `node --check docs/js/transports.js`, `node --check docs/js/storage.js`, `node --check docs/sw.js` all exit code 0.
