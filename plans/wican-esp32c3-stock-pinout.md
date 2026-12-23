# WiCAN-OBD Stock Firmware on ESP32-C3 SuperMini — Pinout & Settings Note

Companion note to [2026-12-19-prototipo-1-wifi.md](2026-12-19-prototipo-1-wifi.md) (preserved untouched as the original bench record).

## Pinout for stock `meatpiHQ/wican-fw` (non-PRO, ESP32-C3)

Stock `wican-fw/main/hw_config.h` assigns:

| Function | ESP32-C3 GPIO | Connection |
|---|---|---|
| `TX_GPIO_NUM` | **GPIO 0** | `SN65HVD230 CTX` |
| `RX_GPIO_NUM` | **GPIO 3** | `SN65HVD230 CRX` |
| `BLE_EN_PIN_NUM` | GPIO 5 | Leave disconnected on custom bench |
| `CAN_STDBY_GPIO_NUM` | GPIO 6 | Leave disconnected (`Rs` pulled low on blue board) |
| `PWR_LED / CONNECTED_LED / ACTIVE_LED` | GPIO 7 / 8 / 9 | Status LEDs only (do not wire CAN here) |

> Do **not** flash `WiCAN-PRO` firmware (`v4.52p` / `v6.0.0p`) onto an ESP32-C3. Use the non-PRO branch (`v4.21` is latest non-PRO as of 2026-12-23).

## Required Runtime Configuration (`http://192.168.80.1`)

- `protocol`: `"elm327"`
- `can_datarate`: `"500K"`
- `can_mode`: `"normal"`
- `ecu_protocol`: `"6"` (CAN 11-bit / 500 kbps — note `wican-fw` does **not** implement `ATSP0`)
- `ble_status`: `"enable"` (passkey default `"123456"`; pair in Android Bluetooth Settings first)
- `sleep_status`: `"disable"` (required when no 12 V ADC divider is wired)
- `autopid_polling`: `"disable"` (recommended when unused)

## Known Hardware / Firmware Quirks Handled by OBD2 Studio

- **BLE GATT UUIDs (`0xFEE0`)**: `0xFEE1` is the bidirectional data pipe (`ESP_GATT_AUTO_RSP`). `0xFEE3` is the `ble_config` toggle (`ESP_GATT_RSP_BY_APP` without response). OBD2 Studio automatically writes to `0xFEE1`, remaps stale `0xFEE3` configs, and caps BLE writes to `60 B` (`GATTS_DEMO_CHAR_VAL_LEN_MAX = 0x40`).
- **Missing `ATSP0` auto-scan**: OBD2 Studio probes `ATSP6 -> ATSP7 -> ATSP8 -> ATSP9` automatically when `0100` returns `BUS INIT: ...ERROR` on `ATSP0`.
- **`ATRV` reads `2.9V–3.3V`**: Expected without an external 12 V voltage divider on the ADC pin; OBD2 Studio marks `voltageValid = false` outside `9.0V–16.5V` to avoid false low-battery alerts.
