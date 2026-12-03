# OBD2 Studio Mobile (Capacitor Android)

Wraps `../docs/` into an offline-capable Android APK (`com.obd2studio.app`) with a native Wi-Fi ELM327 TCP socket driver and native `.jsonl` file export/share.

## What is inside

| Component | Purpose |
|---|---|
| `scripts/sync-web.mjs` | Copies `../docs/` (excluding `downloads/` and `__pycache__/`) into `www/`. |
| `capacitor.config.json` | App ID `com.obd2studio.app`, `webDir: www`, `androidScheme: https`, allows `obd2.cognifycl.online`. |
| `ElmTcpPlugin.java` | Native socket driver (`192.168.0.10:35000`) using `ConnectivityManager` (`TRANSPORT_WIFI` without `NET_CAPABILITY_INTERNET`) so Android routes OBD-II traffic over the dongle Wi-Fi even when cellular data is on. |
| `MainActivity.java` | Registers `ElmTcpPlugin` before `super.onCreate`. |
| `@capacitor/filesystem` + `@capacitor/share` | Saves and shares captured `.jsonl` bus logs natively on Android. |

## Build & Install

> **Environment note**: Build on `nexus` via SSH (`~/Android/Sdk` + OpenJDK 21 + `qemu-x86_64-static`). The Windows workstation does not have JDK or Android SDK installed.

```bash
# On nexus inside ~/proyectos/nexus-server/services/obd2-studio/mobile
export ANDROID_HOME="$HOME/Android/Sdk"
export PATH="$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH"
npm install --no-audit --no-fund
npm run cap:sync
cd android
printf "sdk.dir=%s\n" "$ANDROID_HOME" > local.properties
./gradlew assembleDebug --no-daemon
```

Install onto a USB-debugging Android phone from Windows:

```powershell
adb install -r dist\obd2-studio-debug.apk
```
