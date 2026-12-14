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

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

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

    @PluginMethod
    public void setKeepScreenOn(PluginCall call) {
        final boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        keepScreenOnEnabled = enabled;
        applyKeepScreenOnFlag(enabled);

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
        JSObject res = new JSObject();
        res.put("ok", true);
        res.put("active", updated || ObdKeepAliveService.isRunning());
        call.resolve(res);
    }

    @PluginMethod
    public void stopSession(PluginCall call) {
        sessionActive = false;
        ObdKeepAliveService.setTickListener(null);

        Context ctx = getContext();
        if (ctx != null) {
            try {
                Intent stopIntent = new Intent(ctx, ObdKeepAliveService.class);
                stopIntent.setAction(ObdKeepAliveService.ACTION_STOP);
                ctx.stopService(stopIntent);
            } catch (Exception ignored) {
            }
        }

        JSObject res = new JSObject();
        res.put("ok", true);
        call.resolve(res);
    }

    @Override
    protected void handleOnPause() {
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
        JSObject payload = new JSObject();
        payload.put("isActive", true);
        notifyListeners("appStateChange", payload);
    }

    @Override
    protected void handleOnDestroy() {
        ObdKeepAliveService.setTickListener(null);
        Activity act = getActivity();
        if (act == null || act.isFinishing()) {
            sessionActive = false;
            Context ctx = getContext();
            if (ctx != null) {
                try {
                    ctx.stopService(new Intent(ctx, ObdKeepAliveService.class));
                } catch (Exception ignored) {
                }
            }
        }
        super.handleOnDestroy();
    }

    private void applyKeepScreenOnFlag(boolean enabled) {
        Activity act = getActivity();
        if (act == null) return;
        act.runOnUiThread(() -> {
            Window window = act.getWindow();
            if (window == null) return;
            if (enabled) {
                window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            }
        });
    }

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || notificationPermissionPrompted) {
            return;
        }
        Activity act = getActivity();
        Context ctx = getContext();
        if (act == null || ctx == null) return;
        if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            notificationPermissionPrompted = true;
            act.runOnUiThread(() -> ActivityCompat.requestPermissions(
                    act,
                    new String[]{Manifest.permission.POST_NOTIFICATIONS},
                    REQ_POST_NOTIFICATIONS
            ));
        }
    }
}
