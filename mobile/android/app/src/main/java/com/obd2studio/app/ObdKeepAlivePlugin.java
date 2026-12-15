package com.obd2studio.app;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.view.Window;
import android.view.WindowManager;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.List;

/**
 * Native Capacitor bridge for:
 * 1) Keeping the screen awake reliably via WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON.
 * 2) Starting/updating/stopping ObdKeepAliveService (Foreground Service + WakeLock + WifiLock)
 *    so active OBD-II connections and recordings stay alive in background or when screen locks.
 */
@CapacitorPlugin(name = "ObdKeepAlive")
public class ObdKeepAlivePlugin extends Plugin {

    private static final int REQ_POST_NOTIFICATIONS = 4201;

    private volatile boolean keepScreenOnEnabled = false;
    private volatile boolean sessionActive = false;
    private volatile boolean notificationPermissionPrompted = false;
    private volatile Boolean lastNotificationGranted = null;
    private NativeTraceLogger.LogSink logSink;

    @Override
    public void load() {
        super.load();
        logSink = entry -> {
            try {
                notifyListeners("nativeLog", entry);
            } catch (Exception ignored) {
            }
        };
        NativeTraceLogger.setLiveSink(logSink);
        NativeTraceLogger.info("keepalive", "plugin_load", "ObdKeepAlivePlugin cargado");
    }

    @PluginMethod
    public void getNativeLogs(PluginCall call) {
        long sinceId = Math.max(0L, call.getData().optLong("sinceId", 0L));
        Integer rawLimit = call.getInt("limit", NativeTraceLogger.DEFAULT_SNAPSHOT_LIMIT);
        int limit = rawLimit != null ? rawLimit : NativeTraceLogger.DEFAULT_SNAPSHOT_LIMIT;

        List<JSObject> entries = NativeTraceLogger.snapshot(sinceId, limit);
        JSArray logs = new JSArray();
        long lastId = Math.max(sinceId, NativeTraceLogger.getLastId());
        if (!entries.isEmpty()) {
            for (JSObject entry : entries) {
                logs.put(entry);
            }
            lastId = entries.get(entries.size() - 1).optLong("id", lastId);
        }

        JSObject res = new JSObject();
        res.put("ok", true);
        res.put("logs", logs);
        res.put("lastId", lastId);
        call.resolve(res);
    }

    @PluginMethod
    public void clearNativeLogs(PluginCall call) {
        NativeTraceLogger.clear();
        JSObject res = new JSObject();
        res.put("ok", true);
        call.resolve(res);
    }

    @PluginMethod
    public void setKeepScreenOn(PluginCall call) {
        final boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        keepScreenOnEnabled = enabled;
        applyKeepScreenOnFlag(enabled);

        JSObject data = new JSObject();
        data.put("enabled", enabled);
        NativeTraceLogger.info("keepalive", "keep_screen_on",
                enabled ? "Keep screen on activado" : "Keep screen on desactivado", data);

        JSObject res = new JSObject();
        res.put("ok", true);
        res.put("enabled", enabled);
        call.resolve(res);
    }

    @PluginMethod
    public void startSession(PluginCall call) {
        final String mode = call.getString("mode", "wifi");
        final boolean recording = Boolean.TRUE.equals(call.getBoolean("recording", false));
        final int sampleCount = call.getInt("sampleCount", 0);
        final int tickIntervalMs = call.getInt("tickIntervalMs", 450);

        Context ctx = getContext();
        if (ctx == null) {
            NativeTraceLogger.error("keepalive", "session_start_no_context", "Contexto Android no disponible al iniciar sesión");
            call.reject("Contexto Android no disponible");
            return;
        }

        requestNotificationPermissionIfNeeded();
        sessionActive = true;

        ObdKeepAliveService.setTickListener(seq -> {
            if (!sessionActive) return;
            JSObject payload = new JSObject();
            payload.put("seq", seq);
            payload.put("ts", System.currentTimeMillis());
            notifyListeners("keepAliveTick", payload);
        });

        long stateSeq = ObdKeepAliveService.setPendingState(mode, recording, sampleCount);
        JSObject startData = new JSObject();
        startData.put("mode", mode);
        startData.put("recording", recording);
        startData.put("sampleCount", sampleCount);
        startData.put("tickIntervalMs", tickIntervalMs);
        startData.put("stateSeq", stateSeq);
        NativeTraceLogger.info("keepalive", "session_start", "Iniciando servicio keep-alive de sesión", startData);

        Intent intent = new Intent(ctx, ObdKeepAliveService.class);
        intent.setAction(ObdKeepAliveService.ACTION_START_OR_UPDATE);
        intent.putExtra(ObdKeepAliveService.EXTRA_MODE, mode);
        intent.putExtra(ObdKeepAliveService.EXTRA_RECORDING, recording);
        intent.putExtra(ObdKeepAliveService.EXTRA_SAMPLE_COUNT, sampleCount);
        intent.putExtra(ObdKeepAliveService.EXTRA_TICK_INTERVAL_MS, tickIntervalMs);
        intent.putExtra(ObdKeepAliveService.EXTRA_STATE_SEQ, stateSeq);
        try {
            ContextCompat.startForegroundService(ctx, intent);
        } catch (IllegalStateException | SecurityException ex) {
            sessionActive = false;
            ObdKeepAliveService.setTickListener(null);
            JSObject errData = new JSObject();
            errData.put("mode", mode);
            errData.put("recording", recording);
            errData.put("exception", ex.getClass().getSimpleName());
            errData.put("error", ex.getMessage());
            NativeTraceLogger.error("keepalive", "start_foreground_failed",
                    "Error al iniciar ForegroundService: " + ex.getMessage(), errData);
            JSObject err = new JSObject();
            err.put("ok", false);
            err.put("error", ex.getMessage());
            call.resolve(err);
            return;
        }

        JSObject res = new JSObject();
        res.put("ok", true);
        res.put("mode", mode);
        res.put("recording", recording);
        call.resolve(res);
    }

    @PluginMethod
    public void updateSession(PluginCall call) {
        if (!sessionActive) {
            NativeTraceLogger.debug("keepalive", "session_update_inactive", "updateSession ignorado: sesión inactiva");
            JSObject res = new JSObject();
            res.put("ok", false);
            res.put("active", false);
            call.resolve(res);
            return;
        }
        final String mode = call.getString("mode", "wifi");
        final boolean recording = Boolean.TRUE.equals(call.getBoolean("recording", false));
        final int sampleCount = call.getInt("sampleCount", 0);
        boolean updated = ObdKeepAliveService.updateNotificationIfRunning(getContext(), mode, recording, sampleCount);
        boolean active = updated || ObdKeepAliveService.isRunning();
        JSObject data = new JSObject();
        data.put("mode", mode);
        data.put("recording", recording);
        data.put("sampleCount", sampleCount);
        data.put("updated", updated);
        data.put("active", active);
        NativeTraceLogger.debug("keepalive", "session_update", "Actualización de notificación de sesión", data);
        JSObject res = new JSObject();
        res.put("ok", true);
        res.put("active", active);
        call.resolve(res);
    }

    @PluginMethod
    public void stopSession(PluginCall call) {
        sessionActive = false;
        ObdKeepAliveService.setTickListener(null);
        NativeTraceLogger.info("keepalive", "session_stop", "Deteniendo servicio keep-alive de sesión");

        Context ctx = getContext();
        if (ctx != null) {
            try {
                Intent stopIntent = new Intent(ctx, ObdKeepAliveService.class);
                stopIntent.setAction(ObdKeepAliveService.ACTION_STOP);
                ctx.stopService(stopIntent);
            } catch (Exception ex) {
                JSObject errData = new JSObject();
                errData.put("exception", ex.getClass().getSimpleName());
                errData.put("error", ex.getMessage());
                NativeTraceLogger.warn("keepalive", "stop_service_error",
                        "Error al detener ObdKeepAliveService: " + ex.getMessage(), errData);
            }
        }

        JSObject res = new JSObject();
        res.put("ok", true);
        call.resolve(res);
    }

    @Override
    protected void handleOnPause() {
        JSObject logData = new JSObject();
        logData.put("sessionActive", sessionActive);
        logData.put("keepScreenOnEnabled", keepScreenOnEnabled);
        NativeTraceLogger.info("keepalive", "app_pause", "Aplicación pasó a segundo plano", logData);

        JSObject payload = new JSObject();
        payload.put("isActive", false);
        notifyListeners("appStateChange", payload);
        super.handleOnPause();
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (keepScreenOnEnabled) {
            applyKeepScreenOnFlag(true);
        }
        checkNotificationPermissionOutcome();
        JSObject logData = new JSObject();
        logData.put("sessionActive", sessionActive);
        logData.put("keepScreenOnEnabled", keepScreenOnEnabled);
        NativeTraceLogger.info("keepalive", "app_resume", "Aplicación volvió a primer plano", logData);

        JSObject payload = new JSObject();
        payload.put("isActive", true);
        notifyListeners("appStateChange", payload);
    }

    @Override
    protected void handleOnDestroy() {
        ObdKeepAliveService.setTickListener(null);
        Activity act = getActivity();
        boolean finishing = act == null || act.isFinishing();
        JSObject destroyData = new JSObject();
        destroyData.put("finishing", finishing);
        destroyData.put("sessionActive", sessionActive);
        NativeTraceLogger.info("keepalive", "plugin_destroy", "ObdKeepAlivePlugin destruido", destroyData);

        if (finishing) {
            sessionActive = false;
            Context ctx = getContext();
            if (ctx != null) {
                try {
                    ctx.stopService(new Intent(ctx, ObdKeepAliveService.class));
                } catch (Exception ex) {
                    JSObject errData = new JSObject();
                    errData.put("exception", ex.getClass().getSimpleName());
                    errData.put("error", ex.getMessage());
                    NativeTraceLogger.warn("keepalive", "destroy_stop_service_error",
                            "Error deteniendo servicio en destroy: " + ex.getMessage(), errData);
                }
            }
        }
        NativeTraceLogger.clearLiveSink(logSink);
        super.handleOnDestroy();
    }

    private void applyKeepScreenOnFlag(boolean enabled) {
        Activity act = getActivity();
        if (act == null) {
            NativeTraceLogger.warn("keepalive", "keep_screen_on_no_activity", "No hay Activity para aplicar FLAG_KEEP_SCREEN_ON");
            return;
        }
        act.runOnUiThread(() -> {
            Window window = act.getWindow();
            if (window == null) {
                NativeTraceLogger.warn("keepalive", "keep_screen_on_no_window", "Window nula al aplicar FLAG_KEEP_SCREEN_ON");
                return;
            }
            if (enabled) {
                window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            }
        });
    }

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return;
        }
        Activity act = getActivity();
        Context ctx = getContext();
        if (act == null || ctx == null) {
            NativeTraceLogger.warn("keepalive", "notification_permission_unavailable", "Activity o Context nulos para verificar permiso POST_NOTIFICATIONS");
            return;
        }
        boolean granted = ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
        lastNotificationGranted = granted;
        if (granted) {
            NativeTraceLogger.debug("keepalive", "notification_permission_granted", "Permiso POST_NOTIFICATIONS ya concedido");
            return;
        }
        if (notificationPermissionPrompted) {
            NativeTraceLogger.warn("keepalive", "notification_permission_denied", "Permiso POST_NOTIFICATIONS denegado previamente");
            return;
        }
        notificationPermissionPrompted = true;
        NativeTraceLogger.info("keepalive", "notification_permission_requested", "Solicitando permiso POST_NOTIFICATIONS");
        act.runOnUiThread(() -> ActivityCompat.requestPermissions(
                act,
                new String[]{Manifest.permission.POST_NOTIFICATIONS},
                REQ_POST_NOTIFICATIONS
        ));
    }

    private void checkNotificationPermissionOutcome() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || !notificationPermissionPrompted) {
            return;
        }
        Context ctx = getContext();
        if (ctx == null) return;
        boolean granted = ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
        if (lastNotificationGranted == null || lastNotificationGranted.booleanValue() != granted) {
            lastNotificationGranted = granted;
            if (granted) {
                NativeTraceLogger.info("keepalive", "notification_permission_granted", "Permiso POST_NOTIFICATIONS concedido por el usuario");
            } else {
                NativeTraceLogger.warn("keepalive", "notification_permission_denied", "Permiso POST_NOTIFICATIONS denegado por el usuario");
            }
        }
    }
}
