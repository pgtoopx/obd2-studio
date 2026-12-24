package com.obd2studio.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.BluetoothSocket;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Native Capacitor Bluetooth driver for OBD-II ELM327 / STN adapters.
 * Supports both Bluetooth Classic (SPP/RFCOMM) and Bluetooth Low Energy (BLE GATT).
 */
@CapacitorPlugin(
        name = "ElmBluetooth",
        permissions = {
                @Permission(
                        strings = {
                                Manifest.permission.BLUETOOTH_SCAN,
                                Manifest.permission.BLUETOOTH_CONNECT
                        },
                        alias = "bluetoothS"
                ),
                @Permission(
                        strings = {
                                Manifest.permission.ACCESS_FINE_LOCATION
                        },
                        alias = "location"
                )
        }
)
public class ElmBluetoothPlugin extends Plugin {

    private static final UUID SPP_UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");
    private static final UUID CCCD_UUID = UUID.fromString("00002902-0000-1000-8000-00805F9B34FB");

    private static final String[][] DEFAULT_BLE_PROFILES = new String[][]{
            {"0000fff0-0000-1000-8000-00805f9b34fb", "0000fff1-0000-1000-8000-00805f9b34fb", "0000fff2-0000-1000-8000-00805f9b34fb"},
            // MeatPi WiCAN-OBD: 0xFEE1 is both notify (TX) and write (RX, AUTO_RSP); 0xFEE3 is ble_config (RSP_BY_APP, hangs writes)
            {"0000fee0-0000-1000-8000-00805f9b34fb", "0000fee1-0000-1000-8000-00805f9b34fb", "0000fee1-0000-1000-8000-00805f9b34fb"},
            {"0000ffe0-0000-1000-8000-00805f9b34fb", "0000ffe1-0000-1000-8000-00805f9b34fb", "0000ffe1-0000-1000-8000-00805f9b34fb"},
            {"e7810a71-73ae-499d-8c15-faa9aef0c3f2", "bef8d6c9-9c21-4c9e-b632-bd58c100999f", "bef8d6c9-9c21-4c9e-b632-bd58c100999f"},
            {"6e400001-b5a3-f393-e0a9-e50e24dcca9e", "6e400003-b5a3-f393-e0a9-e50e24dcca9e", "6e400002-b5a3-f393-e0a9-e50e24dcca9e"},
            {"000018f0-0000-1000-8000-00805f9b34fb", "00002af0-0000-1000-8000-00805f9b34fb", "00002af1-0000-1000-8000-00805f9b34fb"}
    };

    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    // Classic SPP state
    private BluetoothSocket rfcommSocket;
    private InputStream rfcommIn;
    private OutputStream rfcommOut;
    private volatile boolean rfcommPendingLatePrompt = false;

    // BLE GATT state
    private BluetoothGatt bluetoothGatt;
    private BluetoothGattCharacteristic bleWriteChar;
    private BluetoothGattCharacteristic bleNotifyChar;
    private volatile int bleMaxWriteBytes = 20;
    private volatile int bleMaxWriteCap = 240;
    private volatile int bleDescriptorWriteStatus = -1;
    private volatile int bleCharWriteStatus = -1;
    private volatile BluetoothGatt connectingGatt;

    private final Object bleLock = new Object();
    private final StringBuilder bleRxBuffer = new StringBuilder();
    private volatile CountDownLatch blePromptLatch;
    private volatile CountDownLatch bleWriteLatch;
    private volatile CountDownLatch bleConnectLatch;
    private volatile CountDownLatch bleServicesLatch;
    private volatile CountDownLatch bleMtuLatch;
    private volatile CountDownLatch bleDescriptorLatch;
    private volatile boolean bleConnected = false;
    private volatile String bleConnectError = null;
    private volatile boolean blePendingLatePrompt = false;

    // Shared connection state
    private String activeMode = "disconnected"; // "ble" | "classic" | "disconnected"
    private String connectedAddress = "";
    private String connectedName = "";

    // Streaming passive CAN monitor state (SLCAN / ELM ATMA / STN STM)
    private volatile boolean btMonitorActive = false;
    private volatile String btMonitorDialect = "slcan";
    private final Object btMonitorLock = new Object();
    private final StringBuilder btMonitorLineBuf = new StringBuilder();
    private final List<String> btMonitorBatch = new ArrayList<>();
    private volatile long btMonitorLastFlushMs = 0;
    private Thread btMonitorThread;

    private static class BleProfile {
        final String service;
        final String notify;
        final String write;

        BleProfile(String service, String notify, String write) {
            this.service = service != null ? service.toLowerCase(Locale.US) : "";
            this.notify = notify != null ? notify.toLowerCase(Locale.US) : "";
            this.write = write != null ? write.toLowerCase(Locale.US) : "";
        }
    }

    private BluetoothAdapter getBluetoothAdapter() {
        Context ctx = getContext();
        if (ctx == null) return null;
        BluetoothManager bm = (BluetoothManager) ctx.getSystemService(Context.BLUETOOTH_SERVICE);
        if (bm != null && bm.getAdapter() != null) {
            return bm.getAdapter();
        }
        return BluetoothAdapter.getDefaultAdapter();
    }

    private String requiredPermissionAlias() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? "bluetoothS" : "location";
    }

    private boolean hasBluetoothPermissions() {
        Context ctx = getContext();
        if (ctx == null) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return ContextCompat.checkSelfPermission(ctx, Manifest.permission.BLUETOOTH_SCAN) == PackageManager.PERMISSION_GRANTED
                    && ContextCompat.checkSelfPermission(ctx, Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED;
        }
        return ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean ensurePermissions(PluginCall call, String callbackMethod) {
        if (hasBluetoothPermissions()) {
            return true;
        }
        String alias = requiredPermissionAlias();
        if (getPermissionState(alias) == PermissionState.GRANTED) {
            return true;
        }
        JSObject permData = new JSObject();
        permData.put("alias", alias);
        permData.put("callback", callbackMethod);
        NativeTraceLogger.info("bt", "permission_requested",
                "Solicitando permisos Bluetooth (" + alias + ")", permData);
        requestPermissionForAlias(alias, call, callbackMethod);
        return false;
    }

    @PermissionCallback
    private void listPermissionsCallback(PluginCall call) {
        if (hasBluetoothPermissions()) {
            NativeTraceLogger.info("bt", "permission_granted", "Permisos Bluetooth concedidos para listDevices");
            listDevicesInternal(call);
        } else {
            JSObject denyData = new JSObject();
            denyData.put("alias", requiredPermissionAlias());
            denyData.put("operation", "listDevices");
            NativeTraceLogger.warn("bt", "permission_denied", "Permisos Bluetooth denegados en listDevices", denyData);
            call.reject("Permisos de Bluetooth denegados. Habilítalos en Ajustes de Android.");
        }
    }

    @PermissionCallback
    private void connectPermissionsCallback(PluginCall call) {
        if (hasBluetoothPermissions()) {
            NativeTraceLogger.info("bt", "permission_granted", "Permisos Bluetooth concedidos para connect");
            connectInternal(call);
        } else {
            JSObject denyData = new JSObject();
            denyData.put("alias", requiredPermissionAlias());
            denyData.put("operation", "connect");
            NativeTraceLogger.warn("bt", "permission_denied", "Permisos Bluetooth denegados en connect", denyData);
            call.reject("Permisos de Bluetooth denegados. Habilítalos en Ajustes de Android.");
        }
    }

    @PluginMethod
    public void listDevices(PluginCall call) {
        if (!ensurePermissions(call, "listPermissionsCallback")) {
            return;
        }
        listDevicesInternal(call);
    }

    @SuppressLint("MissingPermission")
    private void listDevicesInternal(PluginCall call) {
        final int scanMs = Math.min(Math.max(call.getInt("scanMs", 3000), 800), 10000);
        final String namePrefix = call.getString("namePrefix", "").trim().toLowerCase(Locale.US);

        BluetoothAdapter adapter = getBluetoothAdapter();
        if (adapter == null) {
            NativeTraceLogger.error("bt", "adapter_missing", "Hardware Bluetooth no disponible en listDevices");
            call.reject("Este dispositivo no tiene hardware Bluetooth.");
            return;
        }
        if (!adapter.isEnabled()) {
            NativeTraceLogger.warn("bt", "adapter_disabled", "Adaptador Bluetooth desactivado en listDevices");
            call.reject("El Bluetooth está desactivado. Actívalo en Ajustes de Android e intenta de nuevo.");
            return;
        }

        ioExecutor.execute(() -> {
            Map<String, JSObject> found = new LinkedHashMap<>();

            // 1. Add bonded (paired) devices (covers Classic SPP and paired Dual/BLE)
            try {
                Set<BluetoothDevice> bonded = adapter.getBondedDevices();
                if (bonded != null) {
                    for (BluetoothDevice dev : bonded) {
                        String addr = dev.getAddress();
                        if (addr == null) continue;
                        String name = safeDeviceName(dev);
                        if (!namePrefix.isEmpty() && !name.toLowerCase(Locale.US).startsWith(namePrefix)) {
                            continue;
                        }
                        JSObject item = new JSObject();
                        item.put("address", addr);
                        item.put("name", name.isEmpty() ? addr : name);
                        item.put("type", mapDeviceType(dev.getType()));
                        item.put("bonded", true);
                        item.put("rssi", 0);
                        found.put(addr, item);
                    }
                }
            } catch (Exception ex) {
                NativeTraceLogger.warn("bt", "bonded_devices_error",
                        "Error listando dispositivos emparejados: " + ex.getMessage(), errorData(ex));
            }

            // 2. Scan nearby BLE devices
            BluetoothLeScanner scanner = adapter.getBluetoothLeScanner();
            if (scanner == null) {
                NativeTraceLogger.warn("bt", "ble_scanner_unavailable", "BluetoothLeScanner no disponible");
            } else {
                long scanStartNs = System.nanoTime();
                JSObject scanStartData = new JSObject();
                scanStartData.put("scanMs", scanMs);
                scanStartData.put("namePrefix", namePrefix);
                NativeTraceLogger.info("ble", "ble_scan_start", "Iniciando escaneo BLE", scanStartData);

                final CountDownLatch scanLatch = new CountDownLatch(1);
                final AtomicBoolean stopped = new AtomicBoolean(false);
                ScanCallback scanCb = new ScanCallback() {
                    @Override
                    public void onScanResult(int callbackType, ScanResult result) {
                        if (result == null || result.getDevice() == null) return;
                        BluetoothDevice dev = result.getDevice();
                        String addr = dev.getAddress();
                        if (addr == null) return;
                        String name = safeDeviceName(dev);
                        if ((name == null || name.isEmpty()) && result.getScanRecord() != null) {
                            String recName = result.getScanRecord().getDeviceName();
                            if (recName != null) name = recName.trim();
                        }
                        if (!namePrefix.isEmpty() && (name == null || !name.toLowerCase(Locale.US).startsWith(namePrefix))) {
                            return;
                        }
                        synchronized (found) {
                            // Skip unnamed BLE beacons unless already bonded
                            if ((name == null || name.isEmpty()) && !found.containsKey(addr)) {
                                return;
                            }
                            JSObject existing = found.get(addr);
                            if (existing != null) {
                                existing.put("rssi", result.getRssi());
                                if (name != null && !name.isEmpty()) {
                                    existing.put("name", name);
                                }
                            } else {
                                JSObject item = new JSObject();
                                item.put("address", addr);
                                item.put("name", name);
                                item.put("type", mapDeviceType(dev.getType() == BluetoothDevice.DEVICE_TYPE_UNKNOWN
                                        ? BluetoothDevice.DEVICE_TYPE_LE
                                        : dev.getType()));
                                item.put("bonded", dev.getBondState() == BluetoothDevice.BOND_BONDED);
                                item.put("rssi", result.getRssi());
                                found.put(addr, item);
                            }
                        }
                    }

                    @Override
                    public void onScanFailed(int errorCode) {
                        JSObject failData = new JSObject();
                        failData.put("errorCode", errorCode);
                        NativeTraceLogger.error("ble", "ble_scan_failed",
                                "Escaneo BLE falló con código " + errorCode, failData);
                        if (stopped.compareAndSet(false, true)) {
                            scanLatch.countDown();
                        }
                    }
                };

                try {
                    ScanSettings settings = new ScanSettings.Builder()
                            .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
                            .build();
                    scanner.startScan(null, settings, scanCb);
                    mainHandler.postDelayed(() -> {
                        if (stopped.compareAndSet(false, true)) {
                            scanLatch.countDown();
                        }
                    }, scanMs);
                    scanLatch.await(scanMs + 500L, TimeUnit.MILLISECONDS);
                } catch (Exception ex) {
                    NativeTraceLogger.error("ble", "ble_scan_error",
                            "Error durante escaneo BLE: " + ex.getMessage(), errorData(ex));
                } finally {
                    try {
                        scanner.stopScan(scanCb);
                    } catch (Exception ex) {
                        NativeTraceLogger.warn("ble", "ble_scan_stop_error",
                                "Error deteniendo escaneo BLE: " + ex.getMessage(), errorData(ex));
                    }
                    double scanDurationMs = (System.nanoTime() - scanStartNs) / 1_000_000.0;
                    JSObject scanStopData = new JSObject();
                    scanStopData.put("devicesFound", found.size());
                    NativeTraceLogger.info("ble", "ble_scan_stop", "Escaneo BLE finalizado", scanStopData, scanDurationMs);
                }
            }

            List<JSObject> sorted;
            synchronized (found) {
                sorted = new ArrayList<>(found.values());
            }
            Collections.sort(sorted, (a, b) -> {
                int scoreA = obdScore(a);
                int scoreB = obdScore(b);
                if (scoreA != scoreB) return Integer.compare(scoreB, scoreA);
                return a.getString("name", "").compareToIgnoreCase(b.getString("name", ""));
            });

            JSArray arr = new JSArray();
            for (JSObject obj : sorted) {
                arr.put(obj);
            }
            JSObject out = new JSObject();
            out.put("ok", true);
            out.put("devices", arr);
            call.resolve(out);
        });
    }

    private int obdScore(JSObject dev) {
        String name = dev.getString("name", "").toUpperCase(Locale.US);
        int score = 0;
        if (name.contains("OBD") || name.contains("ELM") || name.contains("V-LINK")
                || name.contains("VLINKER") || name.contains("VGATE") || name.contains("VEEPEAK")
                || name.contains("ICAR") || name.contains("KONNWEI") || name.contains("CARISTA")) {
            score += 100;
        }
        if (Boolean.TRUE.equals(dev.getBool("bonded"))) {
            score += 20;
        }
        int rssi = dev.optInt("rssi", -100);
        if (rssi < 0 && rssi > -100) {
            score += (100 + rssi) / 10;
        }
        return score;
    }

    @SuppressLint("MissingPermission")
    private String safeDeviceName(BluetoothDevice dev) {
        try {
            String n = dev.getName();
            return n != null ? n.trim() : "";
        } catch (Exception e) {
            return "";
        }
    }

    private String mapDeviceType(int type) {
        if (type == BluetoothDevice.DEVICE_TYPE_CLASSIC) return "classic";
        if (type == BluetoothDevice.DEVICE_TYPE_LE) return "ble";
        if (type == BluetoothDevice.DEVICE_TYPE_DUAL) return "dual";
        return "ble";
    }

    @PluginMethod
    public void connect(PluginCall call) {
        if (!ensurePermissions(call, "connectPermissionsCallback")) {
            return;
        }
        connectInternal(call);
    }

    @SuppressLint("MissingPermission")
    private void connectInternal(PluginCall call) {
        final String address = call.getString("address", "").trim();
        final String requestedTransport = call.getString("transport", "auto").trim().toLowerCase(Locale.US);
        final int timeoutMs = Math.min(Math.max(call.getInt("timeoutMs", 8000), 2000), 20000);
        final String customService = call.getString("serviceUuid", "").trim().toLowerCase(Locale.US);
        final String customNotify = call.getString("notifyUuid", "").trim().toLowerCase(Locale.US);
        final String customWrite = call.getString("writeUuid", "").trim().toLowerCase(Locale.US);
        final List<BleProfile> profiles = parseProfiles(call.getArray("bleProfiles"), customService, customNotify, customWrite);

        if (address.isEmpty()) {
            NativeTraceLogger.warn("bt", "connect_missing_address", "Intento de conexión Bluetooth sin dirección MAC");
            call.reject("Falta la dirección MAC del adaptador Bluetooth.");
            return;
        }

        BluetoothAdapter adapter = getBluetoothAdapter();
        if (adapter == null) {
            NativeTraceLogger.error("bt", "adapter_missing", "Hardware Bluetooth no disponible en connect");
            call.reject("Este dispositivo no tiene hardware Bluetooth.");
            return;
        }
        if (!adapter.isEnabled()) {
            NativeTraceLogger.warn("bt", "adapter_disabled", "Adaptador Bluetooth desactivado en connect");
            call.reject("El Bluetooth está desactivado. Actívalo en Ajustes de Android.");
            return;
        }

        ioExecutor.execute(() -> {
            long connectStartNs = System.nanoTime();
            closeInternal("reconnect", null);
            try {
                try {
                    adapter.cancelDiscovery();
                } catch (Exception ex) {
                    NativeTraceLogger.warn("bt", "cancel_discovery_error",
                            "Error cancelando discovery Bluetooth: " + ex.getMessage(), errorData(ex));
                }

                BluetoothDevice device = adapter.getRemoteDevice(address);
                String devName = safeDeviceName(device);
                if (devName.isEmpty()) devName = address;

                JSObject startData = new JSObject();
                startData.put("address", address);
                startData.put("name", devName);
                startData.put("requestedTransport", requestedTransport);
                startData.put("deviceType", mapDeviceType(device.getType()));
                startData.put("bondState", bondStateName(device.getBondState()));
                startData.put("timeoutMs", timeoutMs);
                NativeTraceLogger.info("bt", "connect_start",
                        "Conectando adaptador Bluetooth " + devName + " (" + address + ")", startData);

                boolean tryClassic = "classic".equals(requestedTransport)
                        || ("auto".equals(requestedTransport) && device.getType() == BluetoothDevice.DEVICE_TYPE_CLASSIC);

                if (tryClassic) {
                    connectClassicRfcomm(device);
                    activeMode = "classic";
                    connectedAddress = address;
                    connectedName = devName;

                    double durationMs = (System.nanoTime() - connectStartNs) / 1_000_000.0;
                    JSObject okData = new JSObject();
                    okData.put("address", address);
                    okData.put("name", devName);
                    okData.put("mode", "classic");
                    NativeTraceLogger.info("bt_classic", "connect_success",
                            "Conectado por Bluetooth Classic SPP a " + address, okData, durationMs);

                    JSObject res = new JSObject();
                    res.put("ok", true);
                    res.put("mode", "classic");
                    res.put("address", address);
                    res.put("name", devName);
                    call.resolve(res);
                    return;
                }

                // BLE GATT (also fallback to Classic RFCOMM if "auto" + dual device fails BLE)
                try {
                    connectBleGatt(device, profiles, timeoutMs);
                    activeMode = "ble";
                    connectedAddress = address;
                    connectedName = devName;

                    double durationMs = (System.nanoTime() - connectStartNs) / 1_000_000.0;
                    JSObject okData = new JSObject();
                    okData.put("address", address);
                    okData.put("name", devName);
                    okData.put("mode", "ble");
                    okData.put("maxWriteBytes", bleMaxWriteBytes);
                    NativeTraceLogger.info("ble", "connect_success",
                            "Conectado por BLE GATT a " + address, okData, durationMs);

                    JSObject res = new JSObject();
                    res.put("ok", true);
                    res.put("mode", "ble");
                    res.put("address", address);
                    res.put("name", devName);
                    call.resolve(res);
                } catch (Exception bleEx) {
                    closeInternal("ble_connect_failed", bleEx);
                    if ("auto".equals(requestedTransport) && device.getType() == BluetoothDevice.DEVICE_TYPE_DUAL) {
                        JSObject fbData = errorData(bleEx);
                        fbData.put("address", address);
                        NativeTraceLogger.warn("ble", "ble_fallback_to_classic",
                                "BLE falló en dispositivo dual; intentando fallback Classic SPP: " + bleEx.getMessage(), fbData);

                        connectClassicRfcomm(device);
                        activeMode = "classic";
                        connectedAddress = address;
                        connectedName = devName;

                        double durationMs = (System.nanoTime() - connectStartNs) / 1_000_000.0;
                        JSObject okData = new JSObject();
                        okData.put("address", address);
                        okData.put("name", devName);
                        okData.put("mode", "classic");
                        okData.put("fallback", true);
                        NativeTraceLogger.info("bt_classic", "connect_success",
                                "Conectado por fallback Classic SPP a " + address, okData, durationMs);

                        JSObject res = new JSObject();
                        res.put("ok", true);
                        res.put("mode", "classic");
                        res.put("address", address);
                        res.put("name", devName);
                        call.resolve(res);
                    } else {
                        throw bleEx;
                    }
                }
            } catch (Exception ex) {
                double durationMs = (System.nanoTime() - connectStartNs) / 1_000_000.0;
                JSObject errData = errorData(ex);
                errData.put("address", address);
                errData.put("requestedTransport", requestedTransport);
                NativeTraceLogger.error("bt", "connect_failed",
                        "Fallo conectando por Bluetooth (" + address + "): " + ex.getMessage(), errData, durationMs);
                closeInternal("connect_failed", ex);
                call.reject("No se pudo conectar por Bluetooth (" + address + "): " + ex.getMessage(), ex);
            }
        });
    }

    private List<BleProfile> parseProfiles(JSArray arr, String customService, String customNotify, String customWrite) {
        List<BleProfile> list = new ArrayList<>();
        if (!customService.isEmpty()) {
            list.add(new BleProfile(customService, customNotify, customWrite));
        }
        if (arr != null && arr.length() > 0) {
            for (int i = 0; i < arr.length(); i++) {
                try {
                    JSONObject obj = arr.getJSONObject(i);
                    String svc = obj.optString("service", "").trim();
                    if (!svc.isEmpty()) {
                        list.add(new BleProfile(svc, obj.optString("notify", ""), obj.optString("write", "")));
                    }
                } catch (Exception ex) {
                    NativeTraceLogger.warn("ble", "parse_profile_error",
                            "Error leyendo perfil BLE custom[" + i + "]: " + ex.getMessage(), errorData(ex));
                }
            }
        }
        if (list.isEmpty()) {
            for (String[] row : DEFAULT_BLE_PROFILES) {
                list.add(new BleProfile(row[0], row[1], row[2]));
            }
        }
        return list;
    }

    @SuppressLint("MissingPermission")
    private void connectClassicRfcomm(BluetoothDevice device) throws IOException {
        BluetoothSocket sock;
        try {
            sock = device.createRfcommSocketToServiceRecord(SPP_UUID);
            sock.connect();
        } catch (IOException primaryEx) {
            JSObject warnData = errorData(primaryEx);
            warnData.put("address", device.getAddress());
            NativeTraceLogger.warn("bt_classic", "rfcomm_secure_failed",
                    "RFCOMM seguro falló; reintentando socket inseguro: " + primaryEx.getMessage(), warnData);
            try {
                sock = device.createInsecureRfcommSocketToServiceRecord(SPP_UUID);
                sock.connect();
            } catch (IOException fallbackEx) {
                JSObject errData = errorData(fallbackEx);
                errData.put("address", device.getAddress());
                errData.put("primaryError", primaryEx.getMessage());
                NativeTraceLogger.error("bt_classic", "rfcomm_connect_failed",
                        "RFCOMM SPP falló (seguro e inseguro): " + fallbackEx.getMessage(), errData);
                throw new IOException("RFCOMM SPP falló: " + primaryEx.getMessage(), fallbackEx);
            }
        }
        rfcommSocket = sock;
        rfcommIn = sock.getInputStream();
        rfcommOut = sock.getOutputStream();
        drainRfcommInput();
    }

    @SuppressLint("MissingPermission")
    private void connectBleGatt(BluetoothDevice device, List<BleProfile> profiles, int timeoutMs) throws Exception {
        Context ctx = getContext();
        if (ctx == null) throw new IllegalStateException("Contexto Android no disponible");

        bleConnected = false;
        bleConnectError = null;
        bleMaxWriteBytes = 20;
        bleMaxWriteCap = 240;
        bleDescriptorWriteStatus = -1;
        bleCharWriteStatus = -1;
        bleConnectLatch = new CountDownLatch(1);
        bleServicesLatch = new CountDownLatch(1);

        BluetoothGattCallback cb = new BluetoothGattCallback() {
            @Override
            public void onConnectionStateChange(BluetoothGatt gatt, int status, int newState) {
                if (!isCurrentGatt(gatt)) {
                    if (newState == BluetoothProfile.STATE_DISCONNECTED && gatt != null) {
                        try {
                            gatt.close();
                        } catch (Exception ignored) {
                        }
                    }
                    return;
                }
                JSObject stateData = new JSObject();
                stateData.put("address", gatt != null && gatt.getDevice() != null ? gatt.getDevice().getAddress() : "");
                stateData.put("status", status);
                stateData.put("newState", newState);
                if (newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) {
                    NativeTraceLogger.info("ble", "gatt_connection_state", "GATT conectado; descubriendo servicios", stateData);
                    bleConnected = true;
                    bleConnectLatch.countDown();
                    boolean discStarted = gatt.discoverServices();
                    if (!discStarted) {
                        bleConnectError = "discoverServices() devolvió false";
                        NativeTraceLogger.error("ble", "gatt_discover_services_rejected", bleConnectError, stateData);
                        bleServicesLatch.countDown();
                    }
                } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                    if (status != BluetoothGatt.GATT_SUCCESS) {
                        bleConnectError = "Desconexión GATT (status " + status + ")";
                        NativeTraceLogger.warn("ble", "gatt_connection_state", bleConnectError, stateData);
                    } else {
                        NativeTraceLogger.info("ble", "gatt_connection_state", "GATT desconectado limpiamente", stateData);
                    }
                    bleConnected = false;
                    if ("ble".equals(activeMode)) {
                        activeMode = "disconnected";
                    }
                    BluetoothGatt gattToClose = null;
                    synchronized (bleLock) {
                        bleWriteChar = null;
                        bleNotifyChar = null;
                        if (bluetoothGatt == gatt) {
                            bluetoothGatt = null;
                            gattToClose = gatt;
                        }
                        if (connectingGatt == gatt) {
                            connectingGatt = null;
                        }
                    }
                    if (gattToClose != null) {
                        try {
                            gattToClose.close();
                        } catch (Exception ex) {
                            NativeTraceLogger.warn("ble", "gatt_close_error",
                                    "Error cerrando BluetoothGatt en onConnectionStateChange: " + ex.getMessage(), errorData(ex));
                        }
                    }
                    bleConnectLatch.countDown();
                    bleServicesLatch.countDown();
                    if (bleMtuLatch != null) bleMtuLatch.countDown();
                    if (bleDescriptorLatch != null) bleDescriptorLatch.countDown();
                    if (blePromptLatch != null) blePromptLatch.countDown();
                    if (bleWriteLatch != null) bleWriteLatch.countDown();
                } else {
                    NativeTraceLogger.warn("ble", "gatt_connection_state",
                            "Estado GATT inesperado (status=" + status + ", newState=" + newState + ")", stateData);
                }
            }

            @Override
            public void onServicesDiscovered(BluetoothGatt gatt, int status) {
                if (!isCurrentGatt(gatt)) return;
                JSObject discData = new JSObject();
                discData.put("status", status);
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    bleConnectError = "Error descubriendo servicios BLE (" + status + ")";
                    NativeTraceLogger.error("ble", "gatt_services_discovered", bleConnectError, discData);
                } else {
                    int svcCount = gatt != null && gatt.getServices() != null ? gatt.getServices().size() : 0;
                    discData.put("serviceCount", svcCount);
                    NativeTraceLogger.info("ble", "gatt_services_discovered",
                            "Servicios BLE descubiertos (" + svcCount + ")", discData);
                }
                bleServicesLatch.countDown();
            }

            @Override
            public void onMtuChanged(BluetoothGatt gatt, int mtu, int status) {
                if (!isCurrentGatt(gatt)) return;
                if (status == BluetoothGatt.GATT_SUCCESS && mtu > 23) {
                    bleMaxWriteBytes = Math.min(mtu - 3, bleMaxWriteCap);
                }
                JSObject mtuData = new JSObject();
                mtuData.put("mtu", mtu);
                mtuData.put("status", status);
                mtuData.put("maxWriteBytes", bleMaxWriteBytes);
                if (status == BluetoothGatt.GATT_SUCCESS) {
                    NativeTraceLogger.info("ble", "gatt_mtu_changed",
                            "MTU BLE negociado: " + mtu + " (chunk " + bleMaxWriteBytes + " B)", mtuData);
                } else {
                    NativeTraceLogger.warn("ble", "gatt_mtu_changed",
                            "Negociación MTU BLE falló (status " + status + ", mtu " + mtu + ")", mtuData);
                }
                if (bleMtuLatch != null) bleMtuLatch.countDown();
            }

            @Override
            public void onDescriptorWrite(BluetoothGatt gatt, BluetoothGattDescriptor descriptor, int status) {
                if (!isCurrentGatt(gatt)) return;
                bleDescriptorWriteStatus = status;
                JSObject descData = new JSObject();
                descData.put("status", status);
                descData.put("uuid", descriptor != null && descriptor.getUuid() != null ? descriptor.getUuid().toString() : "");
                if (status == BluetoothGatt.GATT_SUCCESS) {
                    NativeTraceLogger.info("ble", "gatt_descriptor_write", "Descriptor CCCD escrito correctamente", descData);
                } else {
                    NativeTraceLogger.error("ble", "gatt_descriptor_write",
                            "Error escribiendo descriptor CCCD (status " + status + ")", descData);
                }
                if (bleDescriptorLatch != null) bleDescriptorLatch.countDown();
            }

            @Override
            public void onCharacteristicWrite(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, int status) {
                if (!isCurrentGatt(gatt)) return;
                bleCharWriteStatus = status;
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    JSObject writeData = new JSObject();
                    writeData.put("status", status);
                    writeData.put("uuid", characteristic != null && characteristic.getUuid() != null ? characteristic.getUuid().toString() : "");
                    NativeTraceLogger.warn("ble", "gatt_characteristic_write_error",
                            "onCharacteristicWrite devolvió status " + status, writeData);
                }
                if (bleWriteLatch != null) bleWriteLatch.countDown();
            }

            @Override
            public void onCharacteristicChanged(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic) {
                if (!isCurrentGatt(gatt)) return;
                byte[] val = characteristic.getValue();
                handleBleNotificationBytes(val);
            }

            @Override
            public void onCharacteristicChanged(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, byte[] value) {
                if (!isCurrentGatt(gatt)) return;
                handleBleNotificationBytes(value);
            }
        };

        synchronized (bleLock) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                bluetoothGatt = device.connectGatt(ctx, false, cb, BluetoothDevice.TRANSPORT_LE);
            } else {
                bluetoothGatt = device.connectGatt(ctx, false, cb);
            }
            connectingGatt = bluetoothGatt;
        }

        if (bluetoothGatt == null) {
            NativeTraceLogger.error("ble", "connect_gatt_null", "device.connectGatt devolvió null");
            throw new IOException("No se pudo iniciar conexión BLE GATT (connectGatt nulo)");
        }

        if (!bleConnectLatch.await(timeoutMs, TimeUnit.MILLISECONDS) || !bleConnected) {
            throw new IOException(bleConnectError != null ? bleConnectError : "Tiempo de espera agotado conectando BLE GATT");
        }

        if (!bleServicesLatch.await(timeoutMs, TimeUnit.MILLISECONDS)) {
            throw new IOException("Tiempo de espera agotado descubriendo servicios BLE");
        }
        if (bleConnectError != null) {
            throw new IOException(bleConnectError);
        }

        BluetoothGattCharacteristic matchedNotify = null;
        BluetoothGattCharacteristic matchedWrite = null;

        for (BleProfile prof : profiles) {
            BluetoothGattService svc = findServiceByUuid(bluetoothGatt, prof.service);
            if (svc == null) continue;
            List<BluetoothGattCharacteristic> chars = svc.getCharacteristics();
            if (chars == null) continue;

            BluetoothGattCharacteristic n = findCharByUuid(chars, prof.notify);
            if (n == null) n = findNotifyChar(chars);

            BluetoothGattCharacteristic w = findCharByUuid(chars, prof.write);
            if ("0000fee0-0000-1000-8000-00805f9b34fb".equals(prof.service)
                    && "0000fee3-0000-1000-8000-00805f9b34fb".equals(prof.write)
                    && n != null) {
                w = n;
                JSObject remapData = new JSObject();
                remapData.put("serviceUuid", prof.service);
                remapData.put("oldWriteUuid", prof.write);
                remapData.put("newWriteUuid", n.getUuid() != null ? n.getUuid().toString() : "");
                NativeTraceLogger.warn("ble", "gatt_wican_fee3_remapped",
                        "Remapeando writeUuid WiCAN-OBD de 0xFEE3 (ble_config) a 0xFEE1 (canal ELM327)", remapData);
            }
            if (w == null) w = findWriteChar(chars);

            if (n != null && w != null) {
                matchedNotify = n;
                matchedWrite = w;
                break;
            }
        }

        if (matchedNotify == null || matchedWrite == null) {
            JSArray svcList = new JSArray();
            List<String> svcSummary = new ArrayList<>();
            for (BluetoothGattService svc : bluetoothGatt.getServices()) {
                if (svc.getUuid() != null) {
                    String u = svc.getUuid().toString();
                    svcList.put(u);
                    svcSummary.add(u);
                }
            }
            JSObject noMatchData = new JSObject();
            noMatchData.put("services", svcList);
            NativeTraceLogger.error("ble", "gatt_no_compatible_profile",
                    "No se encontraron características UART/ELM327 compatibles", noMatchData);
            String detail = svcSummary.isEmpty() ? "" : " (servicios: " + String.join(", ", svcSummary) + ")";
            throw new IOException("No se encontraron características UART/ELM327 compatibles en este dispositivo BLE." + detail);
        }

        bleNotifyChar = matchedNotify;
        bleWriteChar = matchedWrite;
        String matchedServiceUuid = matchedNotify.getService() != null && matchedNotify.getService().getUuid() != null
                ? matchedNotify.getService().getUuid().toString().toLowerCase(Locale.US)
                : "";
        // WiCAN-OBD wican-fw uses GATTS_DEMO_CHAR_VAL_LEN_MAX = 0x40 (64 B) on 0xFEE0/0xFEE1
        bleMaxWriteCap = "0000fee0-0000-1000-8000-00805f9b34fb".equals(matchedServiceUuid) ? 60 : 240;
        int notifyProps = bleNotifyChar.getProperties();
        int writeProps = bleWriteChar.getProperties();
        int initialBondState = device.getBondState();
        JSObject matchData = new JSObject();
        matchData.put("notifyUuid", bleNotifyChar.getUuid() != null ? bleNotifyChar.getUuid().toString() : "");
        matchData.put("notifyProps", formatCharProps(notifyProps));
        matchData.put("writeUuid", bleWriteChar.getUuid() != null ? bleWriteChar.getUuid().toString() : "");
        matchData.put("writeProps", formatCharProps(writeProps));
        matchData.put("bondState", bondStateName(initialBondState));
        NativeTraceLogger.info("ble", "gatt_profile_matched", "Perfil UART/ELM327 BLE emparejado", matchData);

        // Request larger MTU and await onMtuChanged so writeDescriptor does not collide in GATT queue
        try {
            bleMtuLatch = new CountDownLatch(1);
            if (bluetoothGatt.requestMtu(247)) {
                if (!bleMtuLatch.await(1500, TimeUnit.MILLISECONDS)) {
                    NativeTraceLogger.warn("ble", "gatt_mtu_timeout", "Timeout esperando onMtuChanged(247)");
                }
            } else {
                NativeTraceLogger.warn("ble", "gatt_mtu_request_rejected", "requestMtu(247) devolvió false");
            }
        } catch (Exception ex) {
            NativeTraceLogger.warn("ble", "gatt_mtu_request_error",
                    "Error solicitando MTU BLE: " + ex.getMessage(), errorData(ex));
        } finally {
            bleMtuLatch = null;
        }
        sleepQuietly(180);

        // Enable notifications / indications and fail fast if CCCD fails or times out
        boolean notifySet = bluetoothGatt.setCharacteristicNotification(bleNotifyChar, true);
        if (!notifySet) {
            NativeTraceLogger.warn("ble", "gatt_set_notification_failed", "setCharacteristicNotification devolvió false");
        }
        BluetoothGattDescriptor cccd = bleNotifyChar.getDescriptor(CCCD_UUID);
        if (cccd == null) {
            NativeTraceLogger.warn("ble", "gatt_cccd_missing", "Característica notify sin descriptor CCCD (0x2902)");
        } else {
            byte[] enableVal = (notifyProps & BluetoothGattCharacteristic.PROPERTY_NOTIFY) != 0
                    ? BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                    : BluetoothGattDescriptor.ENABLE_INDICATION_VALUE;
            bleDescriptorWriteStatus = -1;
            bleDescriptorLatch = new CountDownLatch(1);
            int descReturnStatus;
            boolean descStarted;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                descReturnStatus = bluetoothGatt.writeDescriptor(cccd, enableVal);
                descStarted = (descReturnStatus == 0);
            } else {
                cccd.setValue(enableVal);
                descStarted = bluetoothGatt.writeDescriptor(cccd);
                descReturnStatus = descStarted ? 0 : -1;
            }
            if (!descStarted) {
                bleDescriptorLatch = null;
                JSObject failData = new JSObject();
                failData.put("returnStatus", descReturnStatus);
                failData.put("bondState", bondStateName(device.getBondState()));
                NativeTraceLogger.error("ble", "gatt_descriptor_write_failed",
                        "No se pudo iniciar writeDescriptor para CCCD (status=" + descReturnStatus + ")", failData);
                throw new IOException("No se pudo iniciar suscripción BLE CCCD (status=" + descReturnStatus + ").");
            }
            try {
                boolean completed = awaitDescriptorWithBonding(device, initialBondState, bleDescriptorLatch);
                if (!completed) {
                    int endBondState = device.getBondState();
                    JSObject toutData = new JSObject();
                    toutData.put("initialBondState", bondStateName(initialBondState));
                    toutData.put("bondState", bondStateName(endBondState));
                    toutData.put("bleConnected", bleConnected);
                    NativeTraceLogger.error("ble", "gatt_descriptor_write_timeout",
                            "Timeout esperando onDescriptorWrite para CCCD", toutData);
                    if (endBondState != BluetoothDevice.BOND_BONDED) {
                        throw new IOException("Timeout habilitando notificaciones BLE (CCCD). Si usas WiCAN-OBD, emparéjalo primero en Ajustes de Bluetooth de Android con su passkey de 6 dígitos.");
                    }
                    throw new IOException("Timeout habilitando notificaciones BLE (CCCD).");
                }
                if (!bleConnected) {
                    throw new IOException(bleConnectError != null ? bleConnectError : "GATT se desconectó mientras se habilitaban notificaciones BLE.");
                }
                if (bleDescriptorWriteStatus != BluetoothGatt.GATT_SUCCESS) {
                    int st = bleDescriptorWriteStatus;
                    if (st == 5 || st == 15 || st == 137) {
                        throw new IOException("Autenticación BLE requerida (CCCD status=" + st + "). Empareja el adaptador en Ajustes de Bluetooth de Android con su passkey.");
                    }
                    throw new IOException("Error habilitando notificaciones BLE (CCCD status=" + st + ").");
                }
            } finally {
                bleDescriptorLatch = null;
            }
            sleepQuietly(60);
        }
        synchronized (bleLock) {
            if (connectingGatt == bluetoothGatt) {
                connectingGatt = null;
            }
        }
    }

    private boolean isCurrentGatt(BluetoothGatt gatt) {
        if (gatt == null) return false;
        synchronized (bleLock) {
            return gatt == bluetoothGatt || gatt == connectingGatt;
        }
    }

    @SuppressLint("MissingPermission")
    private boolean awaitDescriptorWithBonding(BluetoothDevice device, int initialBondState, CountDownLatch latch)
            throws InterruptedException {
        long startMs = System.currentTimeMillis();
        long maxWaitMs = (initialBondState == BluetoothDevice.BOND_BONDED) ? 4000L : 20000L;
        int lastBondState = initialBondState;
        while (true) {
            if (latch.await(500L, TimeUnit.MILLISECONDS)) {
                return true;
            }
            if (!bleConnected) {
                return false;
            }
            int currentBond = device.getBondState();
            if (currentBond != lastBondState) {
                JSObject bondData = new JSObject();
                bondData.put("from", bondStateName(lastBondState));
                bondData.put("to", bondStateName(currentBond));
                NativeTraceLogger.info("ble", "gatt_bond_state_changed",
                        "Estado de emparejamiento BLE: " + bondStateName(lastBondState) + " -> " + bondStateName(currentBond),
                        bondData);
                lastBondState = currentBond;
                if (currentBond == BluetoothDevice.BOND_BONDED) {
                    maxWaitMs = Math.max(maxWaitMs, (System.currentTimeMillis() - startMs) + 4000L);
                }
            }
            long elapsed = System.currentTimeMillis() - startMs;
            if (elapsed >= 4000L && currentBond == BluetoothDevice.BOND_NONE && initialBondState == BluetoothDevice.BOND_NONE) {
                return false;
            }
            if (elapsed >= maxWaitMs) {
                return false;
            }
        }
    }

    private static void sleepQuietly(long ms) {
        if (ms <= 0) return;
        try {
            Thread.sleep(ms);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
    }

    private static String bondStateName(int state) {
        if (state == BluetoothDevice.BOND_BONDED) return "BOND_BONDED";
        if (state == BluetoothDevice.BOND_BONDING) return "BOND_BONDING";
        if (state == BluetoothDevice.BOND_NONE) return "BOND_NONE";
        return "UNKNOWN(" + state + ")";
    }

    private static String formatCharProps(int props) {
        List<String> names = new ArrayList<>();
        if ((props & BluetoothGattCharacteristic.PROPERTY_READ) != 0) names.add("READ");
        if ((props & BluetoothGattCharacteristic.PROPERTY_WRITE) != 0) names.add("WRITE");
        if ((props & BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0) names.add("WRITE_NO_RESPONSE");
        if ((props & BluetoothGattCharacteristic.PROPERTY_NOTIFY) != 0) names.add("NOTIFY");
        if ((props & BluetoothGattCharacteristic.PROPERTY_INDICATE) != 0) names.add("INDICATE");
        return names.isEmpty() ? "0x" + Integer.toHexString(props) : String.join("|", names) + " (0x" + Integer.toHexString(props) + ")";
    }

    private void handleBleNotificationBytes(byte[] value) {
        if (value == null) {
            NativeTraceLogger.debug("ble", "gatt_notification_empty", "Notificación BLE con valor null");
            return;
        }
        if (value.length == 0) return;
        String chunk = new String(value, StandardCharsets.US_ASCII);
        if (btMonitorActive) {
            appendMonitorChunk(chunk);
            return;
        }
        synchronized (bleLock) {
            bleRxBuffer.append(chunk);
            if (bleRxBuffer.indexOf(">") >= 0 && blePromptLatch != null) {
                blePromptLatch.countDown();
            }
        }
    }

    private void appendMonitorChunk(String chunk) {
        if (chunk == null || chunk.isEmpty()) return;
        String payload = null;
        synchronized (btMonitorLock) {
            btMonitorLineBuf.append(chunk);
            int idx;
            while ((idx = findLineEnd(btMonitorLineBuf)) >= 0) {
                String line = btMonitorLineBuf.substring(0, idx).trim();
                int nextPos = idx + 1;
                while (nextPos < btMonitorLineBuf.length()
                        && (btMonitorLineBuf.charAt(nextPos) == '\r' || btMonitorLineBuf.charAt(nextPos) == '\n')) {
                    nextPos++;
                }
                btMonitorLineBuf.delete(0, nextPos);
                if (!line.isEmpty()) {
                    btMonitorBatch.add(line);
                }
            }
            if (btMonitorLineBuf.length() > 4096) {
                btMonitorLineBuf.delete(0, btMonitorLineBuf.length() - 256);
            }
            long now = System.currentTimeMillis();
            if (!btMonitorBatch.isEmpty() && (btMonitorBatch.size() >= 25 || now - btMonitorLastFlushMs >= 40L)) {
                payload = drainMonitorBatchLocked(now);
            }
        }
        if (payload != null) {
            JSObject ev = new JSObject();
            ev.put("chunk", payload);
            ev.put("dialect", btMonitorDialect);
            notifyListeners("busMonitorChunk", ev);
        }
    }

    private static int findLineEnd(StringBuilder sb) {
        for (int i = 0; i < sb.length(); i++) {
            char c = sb.charAt(i);
            if (c == '\r' || c == '\n') return i;
        }
        return -1;
    }

    private String drainMonitorBatchLocked(long nowMs) {
        if (btMonitorBatch.isEmpty()) return null;
        String joined = String.join("\n", btMonitorBatch) + "\n";
        btMonitorBatch.clear();
        btMonitorLastFlushMs = nowMs;
        return joined;
    }

    private void flushMonitorBuffer() {
        String payload = null;
        synchronized (btMonitorLock) {
            String tail = btMonitorLineBuf.toString().trim();
            btMonitorLineBuf.setLength(0);
            if (!tail.isEmpty()) {
                btMonitorBatch.add(tail);
            }
            if (!btMonitorBatch.isEmpty()) {
                payload = drainMonitorBatchLocked(System.currentTimeMillis());
            }
        }
        if (payload != null) {
            JSObject ev = new JSObject();
            ev.put("chunk", payload);
            ev.put("dialect", btMonitorDialect);
            notifyListeners("busMonitorChunk", ev);
        }
    }

    private static String slcanBitrateCommand(int canBaud) {
        if (canBaud >= 1000) return "S8";
        if (canBaud >= 800) return "S7";
        if (canBaud >= 500) return "S6";
        if (canBaud >= 250) return "S5";
        if (canBaud >= 125) return "S4";
        if (canBaud >= 100) return "S3";
        if (canBaud >= 50) return "S2";
        if (canBaud >= 20) return "S1";
        return "S0";
    }

    @SuppressLint("MissingPermission")
    private void writeBleRaw(byte[] payload, String tag) throws IOException {
        if (!isDeviceOpen() || !"ble".equals(activeMode)) {
            throw new IOException("Adaptador BLE no conectado");
        }
        int props = bleWriteChar.getProperties();
        boolean noRsp = (props & BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0
                && (props & BluetoothGattCharacteristic.PROPERTY_WRITE) == 0;
        int writeType = noRsp
                ? BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
                : BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT;
        int chunkSize = Math.max(bleMaxWriteBytes, 20);
        for (int offset = 0; offset < payload.length; offset += chunkSize) {
            int end = Math.min(offset + chunkSize, payload.length);
            byte[] slice = Arrays.copyOfRange(payload, offset, end);
            bleCharWriteStatus = -1;
            bleWriteLatch = new CountDownLatch(1);
            int status;
            boolean started;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                status = bluetoothGatt.writeCharacteristic(bleWriteChar, slice, writeType);
                started = (status == 0);
            } else {
                bleWriteChar.setWriteType(writeType);
                bleWriteChar.setValue(slice);
                started = bluetoothGatt.writeCharacteristic(bleWriteChar);
                status = started ? 0 : -1;
            }
            if (!started) {
                throw new IOException("No se pudo escribir comando " + tag + " (status=" + status + ")");
            }
            if (!noRsp) {
                try {
                    if (!bleWriteLatch.await(1500, TimeUnit.MILLISECONDS)) {
                        throw new IOException("Timeout esperando confirmación de escritura BLE (" + tag + ")");
                    }
                    if (!bleConnected) {
                        throw new IOException("Conexión BLE cerrada durante escritura (" + tag + ")");
                    }
                    if (bleCharWriteStatus != BluetoothGatt.GATT_SUCCESS) {
                        throw new IOException("Error GATT escribiendo " + tag + " (status=" + bleCharWriteStatus + ")");
                    }
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
            } else if (end < payload.length) {
                sleepQuietly(15);
            }
        }
    }

    private void writeTransportRaw(String text, String tag) throws IOException {
        byte[] bytes = text.getBytes(StandardCharsets.US_ASCII);
        if ("classic".equals(activeMode)) {
            if (rfcommOut == null) throw new IOException("Stream RFCOMM no disponible");
            rfcommOut.write(bytes);
            rfcommOut.flush();
        } else {
            writeBleRaw(bytes, tag);
        }
    }

    @PluginMethod
    public void startMonitor(PluginCall call) {
        final String dialect = call.getString("dialect", "slcan").trim().toLowerCase(Locale.US);
        final int canBaud = call.getInt("canBaud", 500);
        final boolean listenOnly = Boolean.TRUE.equals(call.getBoolean("listenOnly", true));
        final String command = call.getString("command", "ATMA").trim();

        ioExecutor.execute(() -> {
            if (!isDeviceOpen()) {
                call.reject("Adaptador Bluetooth no conectado", "ERR_NOT_CONNECTED");
                return;
            }
            try {
                synchronized (btMonitorLock) {
                    btMonitorLineBuf.setLength(0);
                    btMonitorBatch.clear();
                    btMonitorLastFlushMs = System.currentTimeMillis();
                }
                btMonitorDialect = "elm".equals(dialect) ? "elm" : "slcan";
                btMonitorActive = true;

                if ("slcan".equals(btMonitorDialect)) {
                    writeTransportRaw("C\r", "SLCAN_C");
                    sleepQuietly(40);
                    String brCmd = slcanBitrateCommand(canBaud);
                    writeTransportRaw(brCmd + "\r", "SLCAN_" + brCmd);
                    sleepQuietly(40);
                    String openCmd = listenOnly ? "L" : "O";
                    writeTransportRaw(openCmd + "\r", "SLCAN_" + openCmd);
                } else {
                    String monCmd = command.isEmpty() ? "ATMA" : command;
                    writeTransportRaw(monCmd + "\r", monCmd);
                }

                if ("classic".equals(activeMode)) {
                    startClassicMonitorThread();
                }

                JSObject logData = new JSObject();
                logData.put("dialect", btMonitorDialect);
                logData.put("canBaud", canBaud);
                logData.put("listenOnly", listenOnly);
                logData.put("mode", activeMode);
                NativeTraceLogger.info("ble", "bt_monitor_started",
                        "Monitor pasivo CAN iniciado por Bluetooth (" + btMonitorDialect + ")", logData);

                JSObject res = new JSObject();
                res.put("ok", true);
                res.put("dialect", btMonitorDialect);
                res.put("canBaud", canBaud);
                res.put("listenOnly", listenOnly);
                call.resolve(res);
            } catch (Exception ex) {
                btMonitorActive = false;
                NativeTraceLogger.error("ble", "bt_monitor_start_error",
                        "Error iniciando monitor pasivo Bluetooth: " + ex.getMessage(), errorData(ex));
                call.reject("Error iniciando monitor pasivo CAN: " + ex.getMessage(), classifyBtErrorCode(ex.getMessage()), ex);
            }
        });
    }

    private void startClassicMonitorThread() {
        stopClassicMonitorThread();
        btMonitorThread = new Thread(() -> {
            byte[] buf = new byte[512];
            while (btMonitorActive && "classic".equals(activeMode) && rfcommIn != null) {
                try {
                    if (rfcommIn.available() > 0) {
                        int n = rfcommIn.read(buf, 0, Math.min(buf.length, rfcommIn.available()));
                        if (n > 0) {
                            appendMonitorChunk(new String(buf, 0, n, StandardCharsets.US_ASCII));
                        } else if (n < 0) {
                            break;
                        }
                    } else {
                        flushMonitorBuffer();
                        Thread.sleep(15);
                    }
                } catch (Exception ex) {
                    if (btMonitorActive) {
                        NativeTraceLogger.warn("bt_classic", "bt_monitor_read_error",
                                "Error leyendo stream monitor RFCOMM: " + ex.getMessage(), errorData(ex));
                    }
                    break;
                }
            }
        }, "ObdBtMonitor");
        btMonitorThread.setDaemon(true);
        btMonitorThread.start();
    }

    private void stopClassicMonitorThread() {
        Thread t = btMonitorThread;
        btMonitorThread = null;
        if (t != null) {
            t.interrupt();
            try {
                t.join(200);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
    }

    @PluginMethod
    public void stopMonitor(PluginCall call) {
        ioExecutor.execute(() -> {
            boolean wasActive = btMonitorActive;
            btMonitorActive = false;
            stopClassicMonitorThread();
            flushMonitorBuffer();
            if (wasActive && isDeviceOpen()) {
                try {
                    String stopCmd = "slcan".equals(btMonitorDialect) ? "C\r" : "\r";
                    writeTransportRaw(stopCmd, "MONITOR_STOP");
                } catch (Exception ex) {
                    NativeTraceLogger.warn("ble", "bt_monitor_stop_error",
                            "Error deteniendo monitor pasivo Bluetooth: " + ex.getMessage(), errorData(ex));
                }
            }
            NativeTraceLogger.info("ble", "bt_monitor_stopped", "Monitor pasivo CAN detenido por Bluetooth");
            JSObject res = new JSObject();
            res.put("ok", true);
            call.resolve(res);
        });
    }

    private BluetoothGattService findServiceByUuid(BluetoothGatt gatt, String uuidLower) {
        if (gatt == null || uuidLower == null || uuidLower.isEmpty()) return null;
        for (BluetoothGattService svc : gatt.getServices()) {
            if (svc.getUuid() != null && uuidLower.equals(svc.getUuid().toString().toLowerCase(Locale.US))) {
                return svc;
            }
        }
        return null;
    }

    private BluetoothGattCharacteristic findCharByUuid(List<BluetoothGattCharacteristic> chars, String uuidLower) {
        if (uuidLower == null || uuidLower.isEmpty()) return null;
        for (BluetoothGattCharacteristic c : chars) {
            if (c.getUuid() != null && uuidLower.equals(c.getUuid().toString().toLowerCase(Locale.US))) {
                return c;
            }
        }
        return null;
    }

    private BluetoothGattCharacteristic findNotifyChar(List<BluetoothGattCharacteristic> chars) {
        for (BluetoothGattCharacteristic c : chars) {
            int p = c.getProperties();
            if ((p & BluetoothGattCharacteristic.PROPERTY_NOTIFY) != 0
                    || (p & BluetoothGattCharacteristic.PROPERTY_INDICATE) != 0) {
                return c;
            }
        }
        return null;
    }

    private BluetoothGattCharacteristic findWriteChar(List<BluetoothGattCharacteristic> chars) {
        for (BluetoothGattCharacteristic c : chars) {
            int p = c.getProperties();
            if ((p & BluetoothGattCharacteristic.PROPERTY_WRITE) != 0
                    || (p & BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0) {
                return c;
            }
        }
        return null;
    }

    @PluginMethod
    public void sendCommand(PluginCall call) {
        final String cmd = call.getString("cmd", "");
        final int timeoutMs = call.getInt("timeoutMs", 1500);
        final int delayMs = call.getInt("delayMs", 30);

        ioExecutor.execute(() -> {
            if (!isDeviceOpen()) {
                JSObject warnData = new JSObject();
                warnData.put("mode", activeMode);
                warnData.put("cmd", cmd);
                NativeTraceLogger.warn("bt", "send_not_connected",
                        "sendCommand rechazado: adaptador Bluetooth no conectado", warnData);
                call.reject("Adaptador Bluetooth no conectado", "ERR_NOT_CONNECTED");
                return;
            }
            if (btMonitorActive) {
                call.reject("Monitor pasivo CAN activo; detenelo antes de enviar comandos", "ERR_MONITOR_ACTIVE");
                return;
            }
            try {
                JSObject res = "classic".equals(activeMode)
                        ? executeRfcommCommand(cmd, timeoutMs, delayMs)
                        : executeBleCommand(cmd, timeoutMs, delayMs);
                call.resolve(res);
            } catch (Exception ex) {
                JSObject errData = errorData(ex);
                errData.put("mode", activeMode);
                errData.put("cmd", cmd);
                errData.put("address", connectedAddress);
                String errCode = classifyBtErrorCode(ex.getMessage());
                errData.put("errorCode", errCode);
                NativeTraceLogger.error("bt", "send_error",
                        "Error de comunicación Bluetooth: " + ex.getMessage(), errData);
                closeInternal("io_error", ex);
                call.reject("Error de comunicación Bluetooth: " + ex.getMessage(), errCode, ex);
            }
        });
    }

    private static String classifyBtErrorCode(String message) {
        String msg = message != null ? message.toLowerCase(Locale.US) : "";
        if (msg.contains("autenticación") || msg.contains("passkey")) return "ERR_AUTH_REQUIRED";
        if (msg.contains("oncharacteristicwrite") || msg.contains("confirmación")) return "ERR_WRITE_ACK_TIMEOUT";
        if (msg.contains("status=201")) return "ERR_GATT_BUSY";
        if (msg.contains("no se pudo escribir")) return "ERR_WRITE_START_FAILED";
        if (msg.contains("cccd")) return "ERR_CCCD_FAILED";
        return "ERR_DISCONNECTED";
    }

    @PluginMethod
    public void disconnect(PluginCall call) {
        ioExecutor.execute(() -> {
            JSObject data = new JSObject();
            data.put("mode", activeMode);
            data.put("address", connectedAddress);
            NativeTraceLogger.info("bt", "disconnect", "Desconectando Bluetooth por solicitud del cliente", data);
            closeInternal("client_disconnect", null);
            JSObject res = new JSObject();
            res.put("ok", true);
            call.resolve(res);
        });
    }

    @PluginMethod
    public void isConnected(PluginCall call) {
        ioExecutor.execute(() -> {
            JSObject res = new JSObject();
            res.put("connected", isDeviceOpen());
            res.put("mode", activeMode);
            res.put("address", connectedAddress);
            res.put("name", connectedName);
            call.resolve(res);
        });
    }

    @Override
    protected void handleOnDestroy() {
        ioExecutor.execute(() -> closeInternal("plugin_destroy", null));
        ioExecutor.shutdown();
        try {
            if (!ioExecutor.awaitTermination(500, TimeUnit.MILLISECONDS)) {
                ioExecutor.shutdownNow();
            }
        } catch (InterruptedException ex) {
            NativeTraceLogger.warn("bt", "destroy_executor_interrupted",
                    "Interrupción esperando cierre de ioExecutor Bluetooth", errorData(ex));
            ioExecutor.shutdownNow();
            Thread.currentThread().interrupt();
        }
        super.handleOnDestroy();
    }

    private boolean isDeviceOpen() {
        if ("classic".equals(activeMode)) {
            return rfcommSocket != null && rfcommSocket.isConnected() && rfcommIn != null && rfcommOut != null;
        }
        if ("ble".equals(activeMode)) {
            return bluetoothGatt != null && bleConnected && bleWriteChar != null && bleNotifyChar != null;
        }
        return false;
    }

    private JSObject executeRfcommCommand(String cmd, int timeoutMs, int delayMs) throws IOException {
        long startNs = System.nanoTime();
        if (rfcommPendingLatePrompt) {
            long drainDeadline = System.currentTimeMillis() + 120;
            byte[] dump = new byte[256];
            while (System.currentTimeMillis() < drainDeadline) {
                if (rfcommIn.available() > 0) {
                    int n = rfcommIn.read(dump, 0, Math.min(dump.length, rfcommIn.available()));
                    if (n <= 0) break;
                    boolean sawPrompt = false;
                    for (int i = 0; i < n; i++) {
                        if (dump[i] == '>') {
                            sawPrompt = true;
                            break;
                        }
                    }
                    if (sawPrompt) break;
                } else {
                    try {
                        Thread.sleep(10);
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                        break;
                    }
                }
            }
            rfcommPendingLatePrompt = false;
        }
        drainRfcommInput();

        String cleanCmd = cmd == null ? "" : cmd.trim();
        byte[] outBytes = (cleanCmd + "\r").getBytes(StandardCharsets.US_ASCII);
        rfcommOut.write(outBytes);
        rfcommOut.flush();

        if (delayMs > 0) {
            try {
                Thread.sleep(Math.min(delayMs, 300));
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }

        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        byte[] chunk = new byte[512];
        long deadline = System.currentTimeMillis() + Math.max(timeoutMs, 200);
        boolean foundPrompt = false;

        while (System.currentTimeMillis() < deadline) {
            if (rfcommIn.available() > 0) {
                int read = rfcommIn.read(chunk, 0, Math.min(chunk.length, rfcommIn.available()));
                if (read == -1) {
                    throw new IOException("Socket RFCOMM cerrado por el adaptador");
                }
                if (read > 0) {
                    buffer.write(chunk, 0, read);
                    String current = buffer.toString(StandardCharsets.US_ASCII.name());
                    if (current.indexOf('>') >= 0) {
                        foundPrompt = true;
                        break;
                    }
                }
            } else {
                try {
                    Thread.sleep(12);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
        }

        String raw = buffer.toString(StandardCharsets.US_ASCII.name());
        int promptIdx = raw.indexOf('>');
        if (promptIdx >= 0) {
            raw = raw.substring(0, promptIdx);
        }
        raw = raw.replace("\r", "\n").trim();

        long latencyMs = Math.round((System.nanoTime() - startNs) / 1_000_000.0);
        if (!foundPrompt) {
            rfcommPendingLatePrompt = true;
            JSObject toutData = new JSObject();
            toutData.put("cmd", cleanCmd);
            toutData.put("timeoutMs", timeoutMs);
            toutData.put("rawLength", raw.length());
            toutData.put("partial", !raw.isEmpty());
            NativeTraceLogger.warn("bt_classic", "rfcomm_command_timeout",
                    "Timeout esperando prompt '>' en RFCOMM para " + cleanCmd, toutData, (double) latencyMs);
        }
        JSObject res = new JSObject();
        res.put("ok", foundPrompt || !raw.isEmpty());
        res.put("cmd", cleanCmd);
        res.put("raw", raw);
        res.put("promptFound", foundPrompt);
        res.put("latencyMs", latencyMs);
        return res;
    }

    @SuppressLint("MissingPermission")
    private JSObject executeBleCommand(String cmd, int timeoutMs, int delayMs) throws IOException {
        long startNs = System.nanoTime();
        String cleanCmd = cmd == null ? "" : cmd.trim();
        byte[] payload = (cleanCmd + "\r").getBytes(StandardCharsets.US_ASCII);

        if (blePendingLatePrompt) {
            CountDownLatch drainLatch = null;
            synchronized (bleLock) {
                if (bleRxBuffer.indexOf(">") < 0) {
                    drainLatch = new CountDownLatch(1);
                    blePromptLatch = drainLatch;
                }
            }
            if (drainLatch != null) {
                try {
                    drainLatch.await(100, TimeUnit.MILLISECONDS);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
            }
            blePendingLatePrompt = false;
        }

        synchronized (bleLock) {
            bleRxBuffer.setLength(0);
            blePromptLatch = new CountDownLatch(1);
        }

        int props = bleWriteChar.getProperties();
        boolean noRsp = (props & BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0
                && (props & BluetoothGattCharacteristic.PROPERTY_WRITE) == 0;
        int writeType = noRsp
                ? BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
                : BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT;

        int chunkSize = Math.max(bleMaxWriteBytes, 20);
        for (int offset = 0; offset < payload.length; offset += chunkSize) {
            int end = Math.min(offset + chunkSize, payload.length);
            byte[] slice = Arrays.copyOfRange(payload, offset, end);

            bleCharWriteStatus = -1;
            bleWriteLatch = new CountDownLatch(1);
            int writeReturnStatus;
            boolean started;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                writeReturnStatus = bluetoothGatt.writeCharacteristic(bleWriteChar, slice, writeType);
                started = (writeReturnStatus == 0);
            } else {
                bleWriteChar.setWriteType(writeType);
                bleWriteChar.setValue(slice);
                started = bluetoothGatt.writeCharacteristic(bleWriteChar);
                writeReturnStatus = started ? 0 : -1;
            }
            if (!started) {
                JSObject writeErr = new JSObject();
                writeErr.put("cmd", cleanCmd);
                writeErr.put("offset", offset);
                writeErr.put("sliceLen", slice.length);
                writeErr.put("returnStatus", writeReturnStatus);
                writeErr.put("writeType", noRsp ? "NO_RESPONSE" : "DEFAULT");
                writeErr.put("props", formatCharProps(props));
                NativeTraceLogger.error("ble", "ble_write_start_failed",
                        "No se pudo escribir característica BLE para " + cleanCmd + " (status=" + writeReturnStatus + ")", writeErr);
                throw new IOException("No se pudo escribir característica BLE (status=" + writeReturnStatus + ")");
            }
            if (!noRsp) {
                try {
                    if (!bleWriteLatch.await(1500, TimeUnit.MILLISECONDS)) {
                        JSObject ackTout = new JSObject();
                        ackTout.put("cmd", cleanCmd);
                        ackTout.put("offset", offset);
                        ackTout.put("writeType", "DEFAULT");
                        ackTout.put("props", formatCharProps(props));
                        NativeTraceLogger.error("ble", "ble_write_ack_timeout",
                                "Timeout esperando confirmación onCharacteristicWrite", ackTout);
                        throw new IOException("Timeout esperando confirmación de escritura BLE (onCharacteristicWrite)");
                    }
                    if (!bleConnected) {
                        throw new IOException(bleConnectError != null ? bleConnectError : "Conexión BLE cerrada durante escritura");
                    }
                    if (bleCharWriteStatus != BluetoothGatt.GATT_SUCCESS) {
                        int st = bleCharWriteStatus;
                        if (st == 5 || st == 15 || st == 137) {
                            throw new IOException("Autenticación BLE requerida al escribir (status=" + st + "). Verifica el emparejamiento/passkey en Android.");
                        }
                        throw new IOException("Error GATT escribiendo comando BLE (status=" + st + ")");
                    }
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
            } else if (end < payload.length) {
                try {
                    Thread.sleep(15);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
            }
        }

        if (delayMs > 0) {
            try {
                Thread.sleep(Math.min(delayMs, 300));
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }

        try {
            blePromptLatch.await(Math.max(timeoutMs, 200), TimeUnit.MILLISECONDS);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }

        String raw;
        boolean foundPrompt;
        synchronized (bleLock) {
            raw = bleRxBuffer.toString();
            bleRxBuffer.setLength(0);
            blePromptLatch = null;
        }
        int promptIdx = raw.indexOf('>');
        foundPrompt = promptIdx >= 0;
        if (foundPrompt) {
            raw = raw.substring(0, promptIdx);
        }
        raw = raw.replace("\r", "\n").trim();

        long latencyMs = Math.round((System.nanoTime() - startNs) / 1_000_000.0);
        if (!foundPrompt) {
            blePendingLatePrompt = true;
            JSObject toutData = new JSObject();
            toutData.put("cmd", cleanCmd);
            toutData.put("timeoutMs", timeoutMs);
            toutData.put("rawLength", raw.length());
            toutData.put("partial", !raw.isEmpty());
            NativeTraceLogger.warn("ble", "ble_command_timeout",
                    "Timeout esperando prompt '>' en BLE para " + cleanCmd, toutData, (double) latencyMs);
        }
        JSObject res = new JSObject();
        res.put("ok", foundPrompt || !raw.isEmpty());
        res.put("cmd", cleanCmd);
        res.put("raw", raw);
        res.put("promptFound", foundPrompt);
        res.put("latencyMs", latencyMs);
        return res;
    }

    private void drainRfcommInput() {
        if (rfcommIn == null) return;
        try {
            byte[] dump = new byte[256];
            while (rfcommIn.available() > 0) {
                int n = rfcommIn.read(dump);
                if (n <= 0) break;
            }
        } catch (IOException ex) {
            NativeTraceLogger.warn("bt_classic", "drain_input_error",
                    "Error drenando buffer RFCOMM: " + ex.getMessage(), errorData(ex));
        }
    }

    @SuppressLint("MissingPermission")
    private void closeInternal(String reason, Throwable cause) {
        String prevMode = activeMode;
        String prevAddress = connectedAddress;
        boolean hadActive = !"disconnected".equals(prevMode) || rfcommSocket != null || bluetoothGatt != null;

        btMonitorActive = false;
        stopClassicMonitorThread();
        synchronized (btMonitorLock) {
            btMonitorLineBuf.setLength(0);
            btMonitorBatch.clear();
        }
        activeMode = "disconnected";
        connectedAddress = "";
        connectedName = "";

        try {
            if (rfcommIn != null) rfcommIn.close();
        } catch (IOException ex) {
            NativeTraceLogger.warn("bt_classic", "close_stream_error",
                    "Error cerrando InputStream RFCOMM: " + ex.getMessage(), errorData(ex));
        }
        try {
            if (rfcommOut != null) rfcommOut.close();
        } catch (IOException ex) {
            NativeTraceLogger.warn("bt_classic", "close_stream_error",
                    "Error cerrando OutputStream RFCOMM: " + ex.getMessage(), errorData(ex));
        }
        try {
            if (rfcommSocket != null) rfcommSocket.close();
        } catch (IOException ex) {
            NativeTraceLogger.warn("bt_classic", "close_socket_error",
                    "Error cerrando BluetoothSocket RFCOMM: " + ex.getMessage(), errorData(ex));
        }
        rfcommIn = null;
        rfcommOut = null;
        rfcommSocket = null;

        BluetoothGatt gattToClose;
        synchronized (bleLock) {
            bleConnected = false;
            bleWriteChar = null;
            bleNotifyChar = null;
            gattToClose = bluetoothGatt != null ? bluetoothGatt : connectingGatt;
            bluetoothGatt = null;
            connectingGatt = null;
        }
        if (gattToClose != null) {
            try {
                gattToClose.disconnect();
            } catch (Exception ex) {
                NativeTraceLogger.warn("ble", "gatt_disconnect_error",
                        "Error en gatt.disconnect(): " + ex.getMessage(), errorData(ex));
            }
            try {
                gattToClose.close();
            } catch (Exception ex) {
                NativeTraceLogger.warn("ble", "gatt_close_error",
                        "Error en gatt.close(): " + ex.getMessage(), errorData(ex));
            }
        }
        if (bleConnectLatch != null) bleConnectLatch.countDown();
        if (bleServicesLatch != null) bleServicesLatch.countDown();
        if (bleMtuLatch != null) bleMtuLatch.countDown();
        if (bleDescriptorLatch != null) bleDescriptorLatch.countDown();
        if (bleWriteLatch != null) bleWriteLatch.countDown();
        if (blePromptLatch != null) blePromptLatch.countDown();

        if (hadActive) {
            JSObject closeData = new JSObject();
            closeData.put("reason", reason != null ? reason : "unknown");
            closeData.put("prevMode", prevMode);
            closeData.put("address", prevAddress);
            if (cause != null) {
                closeData.put("exception", cause.getClass().getSimpleName());
                closeData.put("error", cause.getMessage() != null ? cause.getMessage() : "");
            }
            NativeTraceLogger.info("bt", "connection_closed",
                    "Conexión Bluetooth cerrada (" + (reason != null ? reason : "unknown") + ")", closeData);
        }
    }

    private static JSObject errorData(Throwable ex) {
        JSObject data = new JSObject();
        data.put("exception", ex.getClass().getSimpleName());
        data.put("error", ex.getMessage() != null ? ex.getMessage() : "");
        return data;
    }
}
