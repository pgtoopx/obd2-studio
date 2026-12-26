# Responsive Compact Redesign

Goal: Simplify and tighten OBD2 Studio's UI across mobile, tablet, and desktop so every screen maximizes usable space, turns Settings into a full responsive view with grouped navigation, replaces bulky card stacks with dense editable rows, and eliminates cramped modal-on-modal workflows.

## Specs

- S1: "Arranca con la uno, pero haz las cuatro en un plan en simultáneo y cuando tengas las cuatro, haz el commit y el push a main para que se despliegue."
- S2: Phase 1 (Density & Chrome): Compact shared spacing tokens in `docs/css/app.css` (dense card, panel, section, and row utilities + responsive modal/sheet classes). Make `#vehicleBar` single-row on mobile with icon-compact Auto-Detect & Manage buttons. Tighten padding/gaps across `tab_monitor`, `tab_diagnostics`, `tab_terminal`, `tab_sessions`, and `tab_explore`, and keep `fieldRecordingCard` compact.
- S3: Phase 2 (Dense Lists & Agile Editing): Replace heavy multi-line cards in `docs/js/settings.js` (Vehicles, Modules, Signals, Functions, Configs, Connections, Data/Backup sessions) with compact scannable rows (`1-2` lines on mobile, crisp flex/grid columns on tablet/desktop), collapsible secondary actions/clean compact icon buttons, and inline/slide-over editing feel without giant padding. Preserve all existing DOM IDs, function names, and behavior.
- S4: Phase 3 (Settings as Full Responsive View): Convert `#settingsModal` from a boxed floating `max-w-5xl` dialog into a full-viewport responsive page/view (`w-full h-[100dvh]`) with grouped navigation (3 clear groups: `Preferencias`, `Catálogo`, `Sistema`), sticky compact top bar, smooth horizontal pills on mobile, compact sidebar on `md+`, and shared compact editor sheet styling on all sub-modals (`vehicleProfileModal`, `moduleModal`, `signalModal`, `dbcImportModal`, `builderModal`, `quickAddModal`, `appDialogModal`). Preserve all 10 section IDs (`setSec_*`, `setNav_*`) and `openSettingsModal` / `closeSettingsModal` / `switchSettingsSection` / `filterSettingsSections` APIs.
- S5: Phase 4 (Diagnostics, Explore & Sessions Density): Compact ECU topology/discovery cards, DID sweep/readiness tables, and catalog lists in `docs/js/ecu-scanner.js` and `docs/js/catalog-views.js`. Compact `recordingsList`, `recordingViewerPanel`, and live monitor spacing/headers in `docs/js/sessions.js` and `docs/js/live-monitor.js`.
- S6: Verify with `node --test tests/test_obd_core.mjs`, `python3 -m unittest discover -s tests -v`, and `node -c` syntax checks on all edited JS files; bump SW cache in `docs/sw.js` if needed so clients fetch updated CSS/HTML/JS; commit and push to `main`.

## Tasks

- T1 (S2, S4) [inline]: Compact CSS design system (`docs/css/app.css`), Phase 1 HTML layout + single-row `#vehicleBar` + full-viewport responsive `#settingsModal` grouped into 3 groups + responsive bottom/side sheet classes for sub-modals (`docs/app.html`). Route: inline (shared foundation). Status: done.
- T2 (S3) [delegated]: Compact dense lists and agile editors in `docs/js/settings.js` (Vehicles, Modules, Signals, Functions, Configs, Connections, Data/Backup). Route: parallel writer A (disjoint surface `docs/js/settings.js`). Status: done.
- T3 (S5) [delegated]: Compact Diagnostics and Explore cards/tables/lists in `docs/js/ecu-scanner.js` and `docs/js/catalog-views.js`. Route: parallel writer B (disjoint surface `docs/js/ecu-scanner.js`, `docs/js/catalog-views.js`). Status: done.
- T4 (S5) [delegated]: Compact Sessions list/viewer and Live Monitor cards/rows in `docs/js/sessions.js` and `docs/js/live-monitor.js`. Route: parallel writer C (disjoint surface `docs/js/sessions.js`, `docs/js/live-monitor.js`). Status: done.
- T5 (S6) [inline]: Seam check (`node -c` all JS + SW, `node --test tests/test_obd_core.mjs` 42/42 pass, `python3 -m unittest discover -s tests -v` 74/74 pass, HTML tag balance OK), SW bumped to `obd2-studio-v30`, commit & push to `main`. Route: inline. Status: done (`881fed1`).

## Log

- L1: "Arranca con la uno, pero haz las cuatro en un plan en simultáneo y cuando tengas las cuatro, haz el commit y el push a main para que se despliegue."
- L2: Pre-existing uncommitted working tree changes include Tailwind local vendor bundle (`docs/js/vendor/tailwindcss.min.js`, `docs/app.html`, `docs/index.html`, `docs/guide.html`, `docs/sw.js`), SQLite app_logs upload (`db.py`, `server.py`, `docs/js/sessions.js`, `docs/js/obd-core.js`, `tests/test_studio.py`, `tests/test_obd_core.mjs`), and updated `mobile/dist/obd2-studio-debug.apk`. Untracked `.atl/` must NOT be committed.
