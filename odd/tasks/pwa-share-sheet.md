# Feature: PWA Web Share Sheet for Recordings & Diagnostics

## Objective
Enable mobile users and technicians to instantly share recorded OBD-II telemetry CSV logs and diagnostic reports directly from their smartphone using the native Web Share API (`navigator.share` / `navigator.canShare`), seamlessly integrating with WhatsApp, Telegram, Gmail, AirDrop, Google Drive, and other native system targets.

## Problem Statement
1. **Friction on Mobile Devices**: Previously, exporting recordings only triggered browser file downloads (`triggerDownload`). On mobile PWA environments (iOS Safari, Android Chrome), finding downloaded `.csv` files inside device file trees to send to a mechanic or tuner required multiple cumbersome steps.
2. **Missing Native OS Integration**: Modern mobile operating systems provide rich share sheets capable of attaching files directly (`navigator.canShare({ files: [file] })`), but OBD2 Studio had no share sheet integration.
3. **No Graceful Fallback**: If a user attempts to share on an unsupported platform (e.g. desktop browser without share API), the system should seamlessly fall back to direct file download without errors.

## Scope & Constraints
- **Scope**:
  - Implemented `shareStoredRecording(id, format)` in `docs/js/app.js` using `navigator.share` and `navigator.canShare({ files })`.
  - Packaged telemetry CSV into native `File` objects (`obd2_log_<stamp>.csv`).
  - Added native share buttons ("📤 Compartir") in:
    - Each stored recording card in the Recordings tab (`#tab_recordings`).
    - The active recording viewer panel header (`#recordingViewerPanel`).
    - The diagnostic report action (`exportDiagnosticReport`).
  - Graceful degradation: If `navigator.share` is unavailable or `navigator.canShare` rejects file payloads, seamlessly falls back to `triggerDownload`.
  - Ignored `AbortError` (when user dismisses native share sheet without picking an app).
- **Constraints**:
  - Zero external libraries or npm dependencies; pure Web API standard (`navigator.share`).
  - Works offline in PWA and within HTTPS / localhost contexts.

## Actionable Checklist
- [x] TASK-1: Create `odd/tasks/pwa-share-sheet.md`.
- [x] TASK-2: Implement `shareStoredRecording(id, format)` with file creation and graceful fallback in `docs/js/app.js`.
- [x] TASK-3: Add share buttons to recording list cards and recording viewer panel in `docs/index.html` and `docs/js/app.js`.
- [x] TASK-4: Add Web Share support to Diagnostic Report (`exportDiagnosticReport`).
- [x] TASK-5: Verify syntax, test in browser, and record verification evidence.

## Verification Evidence
- **JavaScript Syntax Check**:
  - `node -c docs/js/app.js` and `node -c docs/js/storage.js` passed without errors.
- **Web Share API Implementation**:
  - `shareOrDownloadFile()` checks `navigator.share` and tests `navigator.canShare({ files: [fileObj] })`.
  - When file sharing is supported (iOS Safari 15+, Android Chrome 89+), creates `new File([blob], filename, { type: mime })` and invokes the native OS share sheet.
  - Catches `AbortError` silently without triggering error popups when the user closes the share sheet.
  - When `navigator.share` is unavailable (e.g. desktop), automatically triggers `triggerDownload` with an informative toast alert.
- **UI Integration**:
  - Added "📤 Compartir" button to `#recordingViewerPanel` in `docs/index.html`.
  - Added "📤 Compartir" action to each session item in `refreshStoredRecordingsList()` in `docs/js/app.js`.
  - Enhanced `exportDiagnosticReport()` to invoke the OS share sheet for immediate sharing of the diagnostic report HTML.
