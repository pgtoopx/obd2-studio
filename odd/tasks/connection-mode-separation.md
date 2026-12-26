# Connection Mode Separation (OBD2 Full vs Direct CAN)

Feature branch: `feat/connection-mode-separation` (from `main` at `f426021`).
Note: Engram mirror skipped for this session because `mem_current_project` resolved `project_source: "process_override"` to `nexus-server` instead of `obd2-studio`.

## Specs

- S1: "revisar la interfaz para que asegure conexion correcta" — Handshakes must verify real adapter response (SLCAN `C`/`V`/`v`/`Sn`/`O|L` ACK/NACK checks in JS and Python bridge), reject false-positive connections, prevent OBD2 polling/VIN/discoverPids leaks on direct CAN/SLCAN buses, and disallow selecting `slcan` on Web Bluetooth where it is ignored.
- S2: "cambie segun metodo, es decir obd2 con una interfaz que tenga todo y otra de can directo" — Unified `connectionMode` (`disconnected` | `obd2_full` | `can_direct` | `can_listen_only`). In `obd2_full`, show all 5 main tabs (`monitor`, `diagnostics`, `terminal`, `sessions`, `explore`). In `can_direct` / `can_listen_only`, hide OBD2/UDS-only tabs (`monitor`, `diagnostics`, `explore`) on desktop and mobile ("deja interfaz limpia segun modo"), auto-focus `sessions/rawbus`, show explicit CAN status banner and header mode badge, hide `#batBadge`/`#pollBadge`, and adapt `terminal` to SLCAN mode.
- S3: "la forma que en la conexión sea fácil hacer ese cambio" — Top-level **Modo de conexión** segmented selector inside `#connectionModal` (`OBD2 Completo` vs `CAN Directo / Pasivo`), quick `Cambiar modo` control in header/context strip, compact WiCAN status check inside the Wi-Fi modal panel (when backend is reachable), and full stale-state reset when disconnecting or switching modes.
- S4: Saved connection profiles, `openConnectModal()`, keep-alive, and reconnect must persist and restore `connection_mode`, `dialect`, `can_baud`, `listen_only`, and native BT `address`.

## Tasks

- T1 | S1, S2 | inline (core state, handshake, bus isolation + tests) | `b31907c`
- T2 | S2, S3 | inline (mode selector modal, header/banner, clean tab visibility, SLCAN terminal) | `2845706`, `ed73415`
- T3 | S3, S4 | inline (saved profiles, reconnect/keepalive, full disconnect reset, sw.js bump + verification) | `2845706`, `ed73415`

## Log

- L1: "Realizamos varias implementaciones de diferentes. Necesito revisar la interfaz para que asegure conexion correcta, y cambie segun metodo, es decir obd2 con una interfaz que tenga todo y otra de can directo y la forma que en la conexión sea fácil hacer ese cambio. revisa que este bien, haz un plan"
- L2: "si, arranca y deja interfaz limpia segun modo"
- L3: Independent verification caught 4 runtime blockers (`switchMainTab`/`switchConnTab` stripping `hidden`, `checkWicanStatusModal` missing `res.data`, `_CapacitorPluginTransport.sendRaw` & `terminal.js` missing `listenOnly` TX guard). Fixed in `ed73415`; targeted recheck returned 4/4 PASS.
