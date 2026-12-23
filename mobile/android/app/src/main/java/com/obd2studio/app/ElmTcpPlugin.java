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
    private volatile boolean pendingLatePrompt = false;

    @PluginMethod
    public void connect(PluginCall call) {
        final String host = call.getString("host", "192.168.0.10");
        final int port = call.getInt("port", 35000);
        final int timeoutMs = call.getInt("timeoutMs", 4000);
        final boolean bindWifi = Boolean.TRUE.equals(call.getBoolean("bindWifi", true));

        ioExecutor.execute(() -> {
            long connectStartNs = System.nanoTime();
            closeInternal("reconnect", null);
            JSObject startData = new JSObject();
            startData.put("host", host);
            startData.put("port", port);
            startData.put("timeoutMs", timeoutMs);
            startData.put("bindWifi", bindWifi);
            NativeTraceLogger.info("tcp", "connect_start",
                    "Conectando socket TCP ELM327 a " + host + ":" + port, startData);

            try {
                Socket sock = null;
                boolean bound = false;

                if (bindWifi && Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    Network wifiNet = acquireWifiNetwork(Math.min(timeoutMs, 2500));
                    if (wifiNet != null) {
                        sock = wifiNet.getSocketFactory().createSocket();
                        bound = true;
                    } else {
                        JSObject fbData = new JSObject();
                        fbData.put("host", host);
                        fbData.put("port", port);
                        NativeTraceLogger.warn("tcp", "wifi_bind_fallback",
                                "Red Wi-Fi no enlazada; usando socket por defecto", fbData);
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

                double durationMs = (System.nanoTime() - connectStartNs) / 1_000_000.0;
                JSObject okData = new JSObject();
                okData.put("host", host);
                okData.put("port", port);
                okData.put("wifiBound", wifiBound);
                okData.put("bindWifi", bindWifi);
                NativeTraceLogger.info("tcp", "connect_success",
                        "Socket TCP ELM327 conectado (" + host + ":" + port + ")", okData, durationMs);

                JSObject res = new JSObject();
                res.put("ok", true);
                res.put("host", host);
                res.put("port", port);
                res.put("wifiBound", wifiBound);
                call.resolve(res);
            } catch (Exception ex) {
                double durationMs = (System.nanoTime() - connectStartNs) / 1_000_000.0;
                JSObject errData = errorData(ex);
                errData.put("host", host);
                errData.put("port", port);
                errData.put("bindWifi", bindWifi);
                NativeTraceLogger.error("tcp", "connect_failed",
                        "Error conectando socket TCP (" + host + ":" + port + "): " + ex.getMessage(), errData, durationMs);
                closeInternal("connect_failed", ex);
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
                JSObject warnData = new JSObject();
                warnData.put("cmd", cmd);
                NativeTraceLogger.warn("tcp", "send_not_connected", "sendCommand rechazado: socket TCP no conectado", warnData);
                call.reject("Socket ELM327 no conectado", "ERR_NOT_CONNECTED");
                return;
            }
            try {
                JSObject res = executeCommandInternal(cmd, timeoutMs, delayMs);
                call.resolve(res);
            } catch (Exception ex) {
                JSObject errData = errorData(ex);
                errData.put("cmd", cmd);
                errData.put("host", connectedHost);
                errData.put("port", connectedPort);
                NativeTraceLogger.error("tcp", "send_error",
                        "Error I/O en sendCommand TCP: " + ex.getMessage(), errData);
                closeInternal("io_error", ex);
                call.reject("Error de lectura/escritura TCP: " + ex.getMessage(), "ERR_DISCONNECTED", ex);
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
                JSObject warnData = new JSObject();
                warnData.put("batchSize", cmds != null ? cmds.length() : 0);
                NativeTraceLogger.warn("tcp", "send_not_connected", "sendBatch rechazado: socket TCP no conectado", warnData);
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
                JSObject errData = errorData(ex);
                errData.put("batchSize", cmds != null ? cmds.length() : 0);
                errData.put("host", connectedHost);
                errData.put("port", connectedPort);
                NativeTraceLogger.error("tcp", "batch_error",
                        "Error I/O en sendBatch TCP: " + ex.getMessage(), errData);
                closeInternal("io_error", ex);
                call.reject("Error en lote TCP: " + ex.getMessage(), ex);
            }
        });
    }

    @PluginMethod
    public void disconnect(PluginCall call) {
        ioExecutor.execute(() -> {
            JSObject data = new JSObject();
            data.put("host", connectedHost);
            data.put("port", connectedPort);
            NativeTraceLogger.info("tcp", "disconnect", "Desconectando socket TCP por solicitud del cliente", data);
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
            res.put("connected", isSocketOpen());
            res.put("host", connectedHost);
            res.put("port", connectedPort);
            res.put("wifiBound", wifiBound);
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
            NativeTraceLogger.warn("tcp", "destroy_executor_interrupted",
                    "Interrupción esperando cierre de ioExecutor TCP", errorData(ex));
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
        if (pendingLatePrompt) {
            drainLatePromptQuietly(120);
            pendingLatePrompt = false;
        }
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
        if (!foundPrompt) {
            pendingLatePrompt = true;
            JSObject timeoutData = new JSObject();
            timeoutData.put("cmd", cleanCmd);
            timeoutData.put("timeoutMs", timeoutMs);
            timeoutData.put("rawLength", raw.length());
            timeoutData.put("partial", !raw.isEmpty());
            NativeTraceLogger.warn("tcp", "command_timeout",
                    "Timeout esperando prompt '>' en TCP para comando " + cleanCmd,
                    timeoutData, (double) latencyMs);
        }
        JSObject res = new JSObject();
        res.put("ok", foundPrompt || !raw.isEmpty());
        res.put("cmd", cleanCmd);
        res.put("raw", raw);
        res.put("promptFound", foundPrompt);
        res.put("latencyMs", latencyMs);
        return res;
    }

    private void drainLatePromptQuietly(int maxWaitMs) {
        if (inputStream == null) return;
        long drainDeadline = System.currentTimeMillis() + maxWaitMs;
        byte[] dump = new byte[256];
        try {
            while (System.currentTimeMillis() < drainDeadline) {
                if (inputStream.available() > 0) {
                    int n = inputStream.read(dump, 0, Math.min(dump.length, inputStream.available()));
                    if (n <= 0) break;
                    for (int i = 0; i < n; i++) {
                        if (dump[i] == '>') {
                            drainInputQuietly();
                            return;
                        }
                    }
                } else {
                    try {
                        Thread.sleep(10);
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                        return;
                    }
                }
            }
        } catch (IOException ignored) {
            // Drain best-effort before next command
        }
    }

    private void drainInputQuietly() {
        if (inputStream == null) return;
        try {
            byte[] dump = new byte[256];
            while (inputStream.available() > 0) {
                int n = inputStream.read(dump);
                if (n <= 0) break;
            }
        } catch (IOException ex) {
            NativeTraceLogger.warn("tcp", "drain_input_error",
                    "Error drenando buffer TCP: " + ex.getMessage(), errorData(ex));
        }
    }

    private Network acquireWifiNetwork(int waitMs) {
        Context ctx = getContext();
        if (ctx == null) {
            NativeTraceLogger.warn("tcp", "wifi_network_unavailable", "Contexto nulo al solicitar red Wi-Fi");
            return null;
        }
        ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
        if (cm == null) {
            NativeTraceLogger.warn("tcp", "wifi_network_unavailable", "ConnectivityManager nulo al solicitar red Wi-Fi");
            return null;
        }

        long startNs = System.nanoTime();
        final CountDownLatch latch = new CountDownLatch(1);
        final AtomicReference<Network> found = new AtomicReference<>(null);
        final AtomicReference<Boolean> unavailableSignaled = new AtomicReference<>(Boolean.FALSE);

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
                unavailableSignaled.set(Boolean.TRUE);
                latch.countDown();
            }
        };

        try {
            unregisterWifiCallback();
            activeNetworkCallback = cb;
            cm.requestNetwork(request, cb);
            boolean completed = latch.await(waitMs, TimeUnit.MILLISECONDS);
            double elapsedMs = (System.nanoTime() - startNs) / 1_000_000.0;
            Network net = found.get();
            if (net != null) {
                JSObject netData = new JSObject();
                netData.put("network", net.toString());
                NativeTraceLogger.info("tcp", "wifi_network_acquired", "Red Wi-Fi obtenida para bind de socket", netData, elapsedMs);
            } else if (!completed) {
                JSObject toutData = new JSObject();
                toutData.put("waitMs", waitMs);
                NativeTraceLogger.warn("tcp", "wifi_network_timeout", "Timeout esperando NetworkCallback de Wi-Fi", toutData, elapsedMs);
            } else if (Boolean.TRUE.equals(unavailableSignaled.get())) {
                NativeTraceLogger.warn("tcp", "wifi_network_unavailable", "NetworkCallback reportó Wi-Fi no disponible", null, elapsedMs);
            }
            return net;
        } catch (Exception ex) {
            NativeTraceLogger.warn("tcp", "wifi_network_request_error",
                    "Error solicitando red Wi-Fi: " + ex.getMessage(), errorData(ex));
            unregisterWifiCallback();
            return null;
        }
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
            } catch (Exception ex) {
                NativeTraceLogger.warn("tcp", "wifi_callback_unregister_error",
                        "Error desregistrando NetworkCallback Wi-Fi: " + ex.getMessage(), errorData(ex));
            }
            activeNetworkCallback = null;
        }
    }

    private void closeInternal(String reason, Throwable cause) {
        boolean hadConnection = isSocketOpen() || !connectedHost.isEmpty();
        String prevHost = connectedHost;
        int prevPort = connectedPort;
        boolean prevWifiBound = wifiBound;

        try {
            if (inputStream != null) inputStream.close();
        } catch (IOException ex) {
            NativeTraceLogger.warn("tcp", "close_stream_error",
                    "Error cerrando InputStream TCP: " + ex.getMessage(), errorData(ex));
        }
        try {
            if (outputStream != null) outputStream.close();
        } catch (IOException ex) {
            NativeTraceLogger.warn("tcp", "close_stream_error",
                    "Error cerrando OutputStream TCP: " + ex.getMessage(), errorData(ex));
        }
        try {
            if (socket != null) socket.close();
        } catch (IOException ex) {
            NativeTraceLogger.warn("tcp", "close_socket_error",
                    "Error cerrando Socket TCP: " + ex.getMessage(), errorData(ex));
        }
        inputStream = null;
        outputStream = null;
        socket = null;
        connectedHost = "";
        connectedPort = 0;
        wifiBound = false;
        pendingLatePrompt = false;
        unregisterWifiCallback();

        if (hadConnection) {
            JSObject closeData = new JSObject();
            closeData.put("reason", reason != null ? reason : "unknown");
            closeData.put("host", prevHost);
            closeData.put("port", prevPort);
            closeData.put("wifiBound", prevWifiBound);
            if (cause != null) {
                closeData.put("exception", cause.getClass().getSimpleName());
                closeData.put("error", cause.getMessage() != null ? cause.getMessage() : "");
            }
            NativeTraceLogger.info("tcp", "socket_closed",
                    "Socket TCP cerrado (" + (reason != null ? reason : "unknown") + ")", closeData);
        }
    }

    private static JSObject errorData(Throwable ex) {
        JSObject data = new JSObject();
        data.put("exception", ex.getClass().getSimpleName());
        data.put("error", ex.getMessage() != null ? ex.getMessage() : "");
        return data;
    }
}
