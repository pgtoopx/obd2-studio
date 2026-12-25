# Prototype 1 Wi-Fi bench — session record (2026-12-19)

Antigravity session `df9f6753-d998-4255-82fb-67dfeaf454f0` ("Documentación Del Prototipo OBD2") ran in `/home/ubuntu/proyectos/obd2-studio` from 2026-12-19 19:25:27Z to 20:12:03Z. It defined the first hardware prototype and a measured OBD-II lead map. It wrote no repository file and made no commit. This note is that backup.

## Outcome

Prototype 1 is Wi-Fi only. No USB path on this build. The bench parts, confirmed from the four product images in that session, are:

| Part | What the images show |
|---|---|
| OBD-II lead | J1962 male plug, open colored wires. No standard color code. |
| CAN transceiver | Blue module marked `SN65HVD230`, pins `3V3`, `GND`, `CTX`, `CRX`, `CANH`, `CANL`, with `R1` / `R2` on the board. |
| Regulator | Mini360 buck, listing `4.75 V–23 V` in, about `1 V–17 V` out, 2 A. |
| MCU | DIYzt ESP32-C3 SuperMini, pins `5V`, `G`, `3.3`. |

The user measured the Mini360 output at `5.06 V` with no ESP32 attached. That sits inside the usual 5 V window (`4.75 V–5.25 V`) and is a valid input for the SuperMini `5V` pin. Still measure the SuperMini `3.3` pin near `3.3 V` after it is connected, before wiring the transceiver.

## Cable map reported by the user

Quoted as sent at 20:12:02Z: `16-morado`, `4- rojo blanco`, `5-verde`, `6-verde blanco`, `14-celeste claro`.

| J1962 pin | Reported color | Function | Connect to |
|---|---|---|---|
| 16 | Morado | Battery +12 V, unswitched | Mini360 `IN+`, fuse in series |
| 4 | Rojo / blanco | Chassis ground | Mini360 `IN−`, tied with pin 5 |
| 5 | Verde | Signal ground | Mini360 `IN−`, tied with pin 4 |
| 6 | Verde / blanco | CAN High (ISO 15765-4) | SN65HVD230 `CANH` |
| 14 | Celeste claro | CAN Low (ISO 15765-4) | SN65HVD230 `CANL` |

Pin functions match the vehicle socket in SAE J1962: pin 6 CAN High, pin 14 CAN Low, pin 4 chassis ground, pin 5 signal ground, pin 16 battery. Sources checked on 2026-12-21: [iMatrix OBD2 pinout](https://imatrixsys.com/engineering/can-bus-connectors/obd2-pinout/) and [Apex Control OBD-II pinout](https://docs.apex-control.com/iocan/obd-pinout/). Those diagrams are drawn looking into the **vehicle socket**, wide row on top, pin 1 at the top left, pin 16 at the bottom right.

The color map is trustworthy only if those pin numbers came from marks on the housing, or from continuity against the car socket. The male plug's pin face is the mirror of that diagram. Counting "4th from the left" on the male pins with the socket diagram swaps the pins. On that mirrored face, with the wide side up, pin 16 is the bottom-left corner.

Unused wires stay insulated. Before the car: no continuity from morado (pin 16) to the other four colors, and the Mini360 stays at about `5.06 V`.

## Bench wiring from the session

```text
OBD pin 16 (morado) -- fuse -- Mini360 IN+
OBD pin 4 (rojo/blanco) and pin 5 (verde) -- Mini360 IN-
OBD pin 6 (verde/blanco) -- SN65HVD230 CANH
OBD pin 14 (celeste) -- SN65HVD230 CANL

Mini360 OUT+ (5.06 V) -- ESP32-C3 5V
Mini360 OUT- -- ESP32-C3 G -- SN65HVD230 GND
ESP32-C3 3.3 -- SN65HVD230 3V3
ESP32-C3 GPIO 4 -- SN65HVD230 CTX
ESP32-C3 GPIO 5 -- SN65HVD230 CRX
```

`SN65HVD230` VCC stays on 3.3 V, not on the Mini360 5 V output. GPIO 4 and GPIO 5 were chosen because ESP32-C3 strapping pins are GPIO 2, GPIO 8, and GPIO 9. `Rs` on this blue module is already pulled for high-speed by the onboard resistor (`R1`); no extra wire.

> **Correction (2026-12-25) — `R2` (120 Ω CAN termination):** The original note wrote *"remove or jumper `R2`"*. **Never jumper/bridge `R2`** — shorting those pads connects `CANH` directly to `CANL` (`0 Ω`) and takes the vehicle CAN bus offline while plugged in.
>
> - **Why `R2` must be removed (left open) on a vehicle:** A healthy ISO 15765-4 CAN bus already has two `120 Ω` termination resistors, one at each physical end of the harness (`120 Ω ‖ 120 Ω = 60 Ω`). The blue `SN65HVD230` breakout ships with a `120 Ω` resistor (`R2`, typically marked `121` or `1200`) between `CANH` and `CANL` for standalone bench endpoints. Plugging it into the OBD-II port adds a **third** resistor in parallel (`120 Ω ‖ 120 Ω ‖ 120 Ω = 40 Ω`), forcing every transceiver on the bus to drive ~50% more current per dominant bit and increasing edge distortion and bus-error risk (especially when transmitting in `normal` mode).
> - **How to check:** With the module **disconnected from the vehicle and unpowered**, measure resistance (`Ω`) between `CANH` and `CANL`:
>   - `~120 Ω` → `R2` is populated and should be removed before leaving the adapter attached in `normal` mode.
>   - `OL` / open circuit (or high resistance) → no termination resistor present; leave as is.
> - **How to remove:** Desolder `R2` and leave both pads **completely open and isolated** (leave `R1` untouched). Re-measure `CANH`–`CANL` afterwards to confirm open circuit (`OL`), never `0 Ω`.

## What the repo already had

Checked on 2026-12-21. These files exist and match the session inventory: `README.md`, `GUIDE.md`, `API_USAGE.md`, `mobile/README.md`, `AGENTS.md`, `plans/vehicle-database-integration.md`, and 16 files in `odd/tasks/`.

No file in the repo recorded OBD lead colors, the ESP32-C3 SuperMini pin map, or the Mini360. The only `SN65HVD230` mention is the Etapa 2 objective (`odd/tasks/etapa2-slcan-sniffer.md`), which names an ESP32-S3, not this SuperMini bench. Pin 16 in `pid_catalog.py` is the battery-voltage PID, not a wire color.

Software context the session restated, and the tree still shows: the Android APK opens a raw TCP socket to a Wi-Fi ELM327 (`ElmTcpPlugin.java`, `192.168.0.10:35000`). The browser cannot open that raw socket, so Wi-Fi there goes through `obd_bridge.py`. Direct SLCAN in the PWA is Web Serial (USB). Prototype 1 does not add that USB path.

## What this session did not do

- No firmware was flashed.
- No repository file was edited. `git status` at the time of this note was clean except an untracked `.atl/` directory, which is not part of the session.
- `pgtoopx-pc` was reported unreachable (`ssh` timeout, exit 255). That host was not probed again while writing this note.
- Same-day Antigravity sessions that did land on `main` are separate: `2bfb21c` (mobile landing), `735a569` (service worker), `f2db5ee` (docs), `22f742a` (demo demoted from the landing).

## Next step

Identify the five pins from housing marks or from the car socket, then solder. Firmware for the ESP32-C3 Wi-Fi link into OBD2 Studio was left for a later session.
