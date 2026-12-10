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

    // BLE GATT state
    private BluetoothGatt bluetoothGatt;
    private BluetoothGattCharacteristic bleWriteChar;
    private BluetoothGattCharacteristic bleNotifyChar;
    private volatile int bleMaxWriteBytes = 20;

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

    // Shared connection state
    private String activeMode = "disconnected"; // "ble" | "classic" | "disconnected"
    private String connectedAddress = "";
    private String connectedName = "";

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
        requestPermissionForAlias(alias, call, callbackMethod);
        return false;
    }

    @PermissionCallback
    private void listPermissionsCallback(PluginCall call) {
        if (hasBluetoothPermissions()) {
            listDevicesInternal(call);
        } else {
            call.reject("Permisos de Bluetooth denegados. Habilítalos en Ajustes de Android.");
        }
    }

    @PermissionCallback
    private void connectPermissionsCallback(PluginCall call) {
        if (hasBluetoothPermissions()) {
            connectInternal(call);
        } else {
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
            call.reject("Este dispositivo no tiene hardware Bluetooth.");
            return;
        }
        if (!adapter.isEnabled()) {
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
            } catch (Exception ignored) {
            }

            // 2. Scan nearby BLE devices
            BluetoothLeScanner scanner = adapter.getBluetoothLeScanner();
            if (scanner != null) {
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
                } catch (Exception ignored) {
                } finally {
                    try {
                        scanner.stopScan(scanCb);
                    } catch (Exception ignored) {
                    }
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
            call.reject("Falta la dirección MAC del adaptador Bluetooth.");
            return;
        }

        BluetoothAdapter adapter = getBluetoothAdapter();
        if (adapter == null) {
            call.reject("Este dispositivo no tiene hardware Bluetooth.");
            return;
        }
        if (!adapter.isEnabled()) {
            call.reject("El Bluetooth está desactivado. Actívalo en Ajustes de Android.");
            return;
        }

        ioExecutor.execute(() -> {
            closeInternal();
            try {
                try {
                    adapter.cancelDiscovery();
                } catch (Exception ignored) {
                }

                BluetoothDevice device = adapter.getRemoteDevice(address);
                String devName = safeDeviceName(device);
                if (devName.isEmpty()) devName = address;

                boolean tryClassic = "classic".equals(requestedTransport)
                        || ("auto".equals(requestedTransport) && device.getType() == BluetoothDevice.DEVICE_TYPE_CLASSIC);

                if (tryClassic) {
                    connectClassicRfcomm(device);
                    activeMode = "classic";
                    connectedAddress = address;
                    connectedName = devName;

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

                    JSObject res = new JSObject();
                    res.put("ok", true);
                    res.put("mode", "ble");
                    res.put("address", address);
                    res.put("name", devName);
                    call.resolve(res);
                } catch (Exception bleEx) {
                    closeInternal();
                    if ("auto".equals(requestedTransport) && device.getType() == BluetoothDevice.DEVICE_TYPE_DUAL) {
                        connectClassicRfcomm(device);
                        activeMode = "classic";
                        connectedAddress = address;
                        connectedName = devName;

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
                closeInternal();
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
                } catch (Exception ignored) {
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
            try {
                sock = device.createInsecureRfcommSocketToServiceRecord(SPP_UUID);
                sock.connect();
            } catch (IOException fallbackEx) {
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
        bleConnectLatch = new CountDownLatch(1);
        bleServicesLatch = new CountDownLatch(1);

        BluetoothGattCallback cb = new BluetoothGattCallback() {
            @Override
            public void onConnectionStateChange(BluetoothGatt gatt, int status, int newState) {
                if (newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) {
                    bleConnected = true;
                    bleConnectLatch.countDown();
                    gatt.discoverServices();
                } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                    bleConnected = false;
                    if ("ble".equals(activeMode)) {
                        activeMode = "disconnected";
                    }
                    if (status != BluetoothGatt.GATT_SUCCESS) {
                        bleConnectError = "Desconexión GATT (status " + status + ")";
                    }
                    BluetoothGatt gattToClose = null;
                    synchronized (bleLock) {
                        bleWriteChar = null;
                        bleNotifyChar = null;
                        if (bluetoothGatt == gatt) {
                            bluetoothGatt = null;
                            gattToClose = gatt;
                        }
                    }
                    if (gattToClose != null) {
                        try {
                            gattToClose.close();
                        } catch (Exception ignored) {
                        }
                    }
                    bleConnectLatch.countDown();
                    bleServicesLatch.countDown();
                    if (bleMtuLatch != null) bleMtuLatch.countDown();
                    if (bleDescriptorLatch != null) bleDescriptorLatch.countDown();
                    if (blePromptLatch != null) blePromptLatch.countDown();
                    if (bleWriteLatch != null) bleWriteLatch.countDown();
                }
            }

            @Override
            public void onServicesDiscovered(BluetoothGatt gatt, int status) {
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    bleConnectError = "Error descubriendo servicios BLE (" + status + ")";
                }
                bleServicesLatch.countDown();
            }

            @Override
            public void onMtuChanged(BluetoothGatt gatt, int mtu, int status) {
                if (status == BluetoothGatt.GATT_SUCCESS && mtu > 23) {
                    bleMaxWriteBytes = Math.min(mtu - 3, 240);
                }
                if (bleMtuLatch != null) bleMtuLatch.countDown();
            }

            @Override
            public void onDescriptorWrite(BluetoothGatt gatt, BluetoothGattDescriptor descriptor, int status) {
                if (bleDescriptorLatch != null) bleDescriptorLatch.countDown();
            }

            @Override
            public void onCharacteristicWrite(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, int status) {
                if (bleWriteLatch != null) bleWriteLatch.countDown();
            }

            @Override
            public void onCharacteristicChanged(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic) {
                byte[] val = characteristic.getValue();
                handleBleNotificationBytes(val);
            }

            @Override
            public void onCharacteristicChanged(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, byte[] value) {
                handleBleNotificationBytes(value);
            }
        };

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            bluetoothGatt = device.connectGatt(ctx, false, cb, BluetoothDevice.TRANSPORT_LE);
        } else {
            bluetoothGatt = device.connectGatt(ctx, false, cb);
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
            if (w == null) w = findWriteChar(chars);

            if (n != null && w != null) {
                matchedNotify = n;
                matchedWrite = w;
                break;
            }
        }

        if (matchedNotify == null || matchedWrite == null) {
            throw new IOException("No se encontraron características UART/ELM327 compatibles en este dispositivo BLE.");
        }

        bleNotifyChar = matchedNotify;
        bleWriteChar = matchedWrite;

        // Request larger MTU and await onMtuChanged so writeDescriptor does not collide in GATT queue
        try {
            bleMtuLatch = new CountDownLatch(1);
            if (bluetoothGatt.requestMtu(247)) {
                bleMtuLatch.await(1000, TimeUnit.MILLISECONDS);
            }
        } catch (Exception ignored) {
        } finally {
            bleMtuLatch = null;
        }

        // Enable notifications / indications
        bluetoothGatt.setCharacteristicNotification(bleNotifyChar, true);
        BluetoothGattDescriptor cccd = bleNotifyChar.getDescriptor(CCCD_UUID);
        if (cccd != null) {
            int props = bleNotifyChar.getProperties();
            byte[] enableVal = (props & BluetoothGattCharacteristic.PROPERTY_NOTIFY) != 0
                    ? BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                    : BluetoothGattDescriptor.ENABLE_INDICATION_VALUE;
            bleDescriptorLatch = new CountDownLatch(1);
            boolean descStarted;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                descStarted = bluetoothGatt.writeDescriptor(cccd, enableVal) == 0;
            } else {
                cccd.setValue(enableVal);
                descStarted = bluetoothGatt.writeDescriptor(cccd);
            }
            if (descStarted) {
                bleDescriptorLatch.await(1500, TimeUnit.MILLISECONDS);
            }
            bleDescriptorLatch = null;
        }
    }

    private void handleBleNotificationBytes(byte[] value) {
        if (value == null || value.length == 0) return;
        String chunk = new String(value, StandardCharsets.US_ASCII);
        synchronized (bleLock) {
            bleRxBuffer.append(chunk);
            if (bleRxBuffer.indexOf(">") >= 0 && blePromptLatch != null) {
                blePromptLatch.countDown();
            }
        }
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
                call.reject("Adaptador Bluetooth no conectado");
                return;
            }
            try {
                JSObject res = "classic".equals(activeMode)
                        ? executeRfcommCommand(cmd, timeoutMs, delayMs)
                        : executeBleCommand(cmd, timeoutMs, delayMs);
                call.resolve(res);
            } catch (Exception ex) {
                closeInternal();
                call.reject("Error de comunicación Bluetooth: " + ex.getMessage(), ex);
            }
        });
    }

    @PluginMethod
    public void disconnect(PluginCall call) {
        ioExecutor.execute(() -> {
            closeInternal();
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
        ioExecutor.execute(this::closeInternal);
        ioExecutor.shutdown();
        try {
            if (!ioExecutor.awaitTermination(500, TimeUnit.MILLISECONDS)) {
                ioExecutor.shutdownNow();
            }
        } catch (InterruptedException ignored) {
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

            bleWriteLatch = new CountDownLatch(1);
            boolean started;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                int status = bluetoothGatt.writeCharacteristic(bleWriteChar, slice, writeType);
                started = (status == 0);
            } else {
                bleWriteChar.setWriteType(writeType);
                bleWriteChar.setValue(slice);
                started = bluetoothGatt.writeCharacteristic(bleWriteChar);
            }
            if (!started) {
                throw new IOException("No se pudo escribir característica BLE");
            }
            if (!noRsp) {
                try {
                    bleWriteLatch.await(1200, TimeUnit.MILLISECONDS);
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
        } catch (IOException ignored) {
        }
    }

    @SuppressLint("MissingPermission")
    private void closeInternal() {
        activeMode = "disconnected";
        connectedAddress = "";
        connectedName = "";

        try {
            if (rfcommIn != null) rfcommIn.close();
        } catch (IOException ignored) {
        }
        try {
            if (rfcommOut != null) rfcommOut.close();
        } catch (IOException ignored) {
        }
        try {
            if (rfcommSocket != null) rfcommSocket.close();
        } catch (IOException ignored) {
        }
        rfcommIn = null;
        rfcommOut = null;
        rfcommSocket = null;

        BluetoothGatt gattToClose;
        synchronized (bleLock) {
            bleConnected = false;
            bleWriteChar = null;
            bleNotifyChar = null;
            gattToClose = bluetoothGatt;
            bluetoothGatt = null;
        }
        if (gattToClose != null) {
            try {
                gattToClose.disconnect();
            } catch (Exception ignored) {
            }
            try {
                gattToClose.close();
            } catch (Exception ignored) {
            }
        }
        if (bleConnectLatch != null) bleConnectLatch.countDown();
        if (bleServicesLatch != null) bleServicesLatch.countDown();
        if (bleMtuLatch != null) bleMtuLatch.countDown();
        if (bleDescriptorLatch != null) bleDescriptorLatch.countDown();
        if (bleWriteLatch != null) bleWriteLatch.countDown();
        if (blePromptLatch != null) blePromptLatch.countDown();
    }
}
