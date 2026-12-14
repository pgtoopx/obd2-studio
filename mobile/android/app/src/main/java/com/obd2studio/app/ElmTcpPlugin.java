package com.obd2studio.app;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Build;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Native Capacitor TCP socket driver for Wi-Fi ELM327 / STN adapters (e.g. 192.168.0.10:35000).
 * Binds sockets to the active Wi-Fi interface even when the OBD-II AP has no internet access.
 */
@CapacitorPlugin(name = "ElmTcp")
public class ElmTcpPlugin extends Plugin {

    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();
    private Socket socket;
    private InputStream inputStream;
    private OutputStream outputStream;
    private ConnectivityManager.NetworkCallback activeNetworkCallback;
    private String connectedHost = "";
    private int connectedPort = 0;
    private boolean wifiBound = false;

    @PluginMethod
    public void connect(PluginCall call) {
        final String host = call.getString("host", "192.168.0.10");
        final int port = call.getInt("port", 35000);
        final int timeoutMs = call.getInt("timeoutMs", 4000);
        final boolean bindWifi = Boolean.TRUE.equals(call.getBoolean("bindWifi", true));

        ioExecutor.execute(() -> {
            closeInternal();
            try {
                Socket sock = null;
                boolean bound = false;

                if (bindWifi && Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    Network wifiNet = acquireWifiNetwork(Math.min(timeoutMs, 2500));
                    if (wifiNet != null) {
                        sock = wifiNet.getSocketFactory().createSocket();
                        bound = true;
                    }
                }
                if (sock == null) {
                    sock = new Socket();
                }

                sock.setTcpNoDelay(true);
                sock.setKeepAlive(true);
                sock.setSoTimeout(120);
                sock.connect(new InetSocketAddress(host, port), timeoutMs);

                socket = sock;
                inputStream = sock.getInputStream();
                outputStream = sock.getOutputStream();
                connectedHost = host;
                connectedPort = port;
                wifiBound = bound;

                // Drain any greeting bytes if present
                drainInputQuietly();

                JSObject res = new JSObject();
                res.put("ok", true);
                res.put("host", host);
                res.put("port", port);
                res.put("wifiBound", wifiBound);
                call.resolve(res);
            } catch (Exception ex) {
                closeInternal();
                call.reject("No se pudo conectar al socket ELM327 (" + host + ":" + port + "): " + ex.getMessage(), ex);
            }
        });
    }

    @PluginMethod
    public void sendCommand(PluginCall call) {
        final String cmd = call.getString("cmd", "");
        final int timeoutMs = call.getInt("timeoutMs", 1500);
        final int delayMs = call.getInt("delayMs", 30);

        ioExecutor.execute(() -> {
            if (!isSocketOpen()) {
                call.reject("Socket ELM327 no conectado");
                return;
            }
            try {
                JSObject res = executeCommandInternal(cmd, timeoutMs, delayMs);
                call.resolve(res);
            } catch (Exception ex) {
                closeInternal();
                call.reject("Error de lectura/escritura TCP: " + ex.getMessage(), ex);
            }
        });
    }

    @PluginMethod
    public void sendBatch(PluginCall call) {
        final JSArray cmds = call.getArray("cmds", new JSArray());
        final int timeoutMs = call.getInt("timeoutMs", 1500);
        final int delayMs = call.getInt("delayMs", 30);

        ioExecutor.execute(() -> {
            if (!isSocketOpen()) {
                call.reject("Socket ELM327 no conectado");
                return;
            }
            try {
                JSArray results = new JSArray();
                for (int i = 0; i < cmds.length(); i++) {
                    String c = cmds.getString(i);
                    results.put(executeCommandInternal(c, timeoutMs, delayMs));
                }
                JSObject out = new JSObject();
                out.put("ok", true);
                out.put("results", results);
                call.resolve(out);
            } catch (Exception ex) {
                closeInternal();
                call.reject("Error en lote TCP: " + ex.getMessage(), ex);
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
            res.put("connected", isSocketOpen());
            res.put("host", connectedHost);
            res.put("port", connectedPort);
            res.put("wifiBound", wifiBound);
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

    private boolean isSocketOpen() {
        return socket != null && socket.isConnected() && !socket.isClosed() && outputStream != null && inputStream != null;
    }

    private JSObject executeCommandInternal(String cmd, int timeoutMs, int delayMs) throws IOException {
        long startNs = System.nanoTime();
        drainInputQuietly();

        String cleanCmd = cmd == null ? "" : cmd.trim();
        byte[] outBytes = (cleanCmd + "\r").getBytes(StandardCharsets.US_ASCII);
        outputStream.write(outBytes);
        outputStream.flush();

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
            try {
                int read = inputStream.read(chunk);
                if (read == -1) {
                    throw new IOException("Socket cerrado por el adaptador");
                }
                if (read > 0) {
                    buffer.write(chunk, 0, read);
                    String current = buffer.toString(StandardCharsets.US_ASCII.name());
                    if (current.indexOf('>') >= 0) {
                        foundPrompt = true;
                        break;
                    }
                }
            } catch (SocketTimeoutException timeoutEx) {
                // Continue until overall deadline unless prompt arrived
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

    private void drainInputQuietly() {
        if (inputStream == null) return;
        try {
            byte[] dump = new byte[256];
            while (inputStream.available() > 0) {
                int n = inputStream.read(dump);
                if (n <= 0) break;
            }
        } catch (IOException ignored) {
        }
    }

    private Network acquireWifiNetwork(int waitMs) {
        Context ctx = getContext();
        if (ctx == null) return null;
        ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
        if (cm == null) return null;

        final CountDownLatch latch = new CountDownLatch(1);
        final AtomicReference<Network> found = new AtomicReference<>(null);

        NetworkRequest request = new NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build();

        ConnectivityManager.NetworkCallback cb = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                found.compareAndSet(null, network);
                latch.countDown();
            }

            @Override
            public void onUnavailable() {
                latch.countDown();
            }
        };

        try {
            unregisterWifiCallback();
            activeNetworkCallback = cb;
            cm.requestNetwork(request, cb);
            latch.await(waitMs, TimeUnit.MILLISECONDS);
        } catch (Exception ignored) {
            unregisterWifiCallback();
            return null;
        }
        return found.get();
    }

    private void unregisterWifiCallback() {
        if (activeNetworkCallback != null) {
            try {
                Context ctx = getContext();
                if (ctx != null) {
                    ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
                    if (cm != null) {
                        cm.unregisterNetworkCallback(activeNetworkCallback);
                    }
                }
            } catch (Exception ignored) {
            }
            activeNetworkCallback = null;
        }
    }

    private void closeInternal() {
        try {
            if (inputStream != null) inputStream.close();
        } catch (IOException ignored) {
        }
        try {
            if (outputStream != null) outputStream.close();
        } catch (IOException ignored) {
        }
        try {
            if (socket != null) socket.close();
        } catch (IOException ignored) {
        }
        inputStream = null;
        outputStream = null;
        socket = null;
        connectedHost = "";
        connectedPort = 0;
        wifiBound = false;
        unregisterWifiCallback();
    }
}
