package com.obd2studio.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import androidx.core.app.NotificationCompat;

import com.getcapacitor.JSObject;

import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Foreground service that keeps the OBD-II session (CPU, Wi-Fi/BT, and background polling ticks)
 * alive while the user switches apps or locks the phone screen.
 */
public class ObdKeepAliveService extends Service {

    public static final String ACTION_START_OR_UPDATE = "com.obd2studio.app.action.KEEP_ALIVE_START";
    public static final String ACTION_STOP = "com.obd2studio.app.action.KEEP_ALIVE_STOP";
    public static final String EXTRA_MODE = "mode";
    public static final String EXTRA_RECORDING = "recording";
    public static final String EXTRA_SAMPLE_COUNT = "sampleCount";
    public static final String EXTRA_TICK_INTERVAL_MS = "tickIntervalMs";
    public static final String EXTRA_STATE_SEQ = "stateSeq";

    private static final String CHANNEL_ID = "obd2_session_keepalive";
    private static final int NOTIFICATION_ID = 2047;
    private static final long WAKE_LOCK_TIMEOUT_MS = 6L * 60L * 60L * 1000L;

    public interface TickListener {
        void onKeepAliveTick(long seq);
    }

    private static volatile TickListener tickListener;
    private static volatile boolean serviceRunning = false;
    private static final Object STATE_LOCK = new Object();
    private static long latestStateSeq = 0L;
    private static String latestMode = "wifi";
    private static boolean latestRecording = false;
    private static int latestSampleCount = 0;

    public static void setTickListener(TickListener listener) {
        tickListener = listener;
    }

    public static boolean isRunning() {
        return serviceRunning;
    }

    public static long setPendingState(String mode, boolean recording, int sampleCount) {
        synchronized (STATE_LOCK) {
            if (mode != null && !mode.isEmpty()) {
                latestMode = mode;
            }
            latestRecording = recording;
            latestSampleCount = Math.max(0, sampleCount);
            return ++latestStateSeq;
        }
    }

    private PowerManager.WakeLock partialWakeLock;
    private WifiManager.WifiLock wifiLock;
    private final Object tickerLock = new Object();
    private ScheduledExecutorService tickExecutor;
    private ScheduledFuture<?> tickFuture;
    private int currentTickIntervalMs = -1;
    private final AtomicLong tickSeq = new AtomicLong(0);

    private String currentMode = "wifi";
    private boolean currentRecording = false;
    private int currentSampleCount = 0;

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannel();
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            partialWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "OBD2Studio::SessionWakeLock");
            partialWakeLock.setReferenceCounted(false);
            NativeTraceLogger.debug("service", "service_create", "ObdKeepAliveService creado");
        } else {
            NativeTraceLogger.warn("service", "power_manager_missing", "PowerManager no disponible en ObdKeepAliveService");
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            JSObject stopData = new JSObject();
            stopData.put("transition", "stop");
            stopData.put("flags", flags);
            stopData.put("startId", startId);
            NativeTraceLogger.info("service", "service_start_command", "ObdKeepAliveService transición: stop", stopData);
            stopSelfAndCleanup();
            return START_NOT_STICKY;
        }

        final String transition = intent == null
                ? "sticky_restart"
                : (serviceRunning ? "update" : "start");

        synchronized (STATE_LOCK) {
            long intentSeq = intent != null ? intent.getLongExtra(EXTRA_STATE_SEQ, -1L) : -1L;
            if (intent != null && intentSeq >= latestStateSeq) {
                String mode = intent.getStringExtra(EXTRA_MODE);
                if (mode != null && !mode.isEmpty()) {
                    latestMode = mode;
                }
                if (intent.hasExtra(EXTRA_RECORDING)) {
                    latestRecording = intent.getBooleanExtra(EXTRA_RECORDING, latestRecording);
                }
                if (intent.hasExtra(EXTRA_SAMPLE_COUNT)) {
                    latestSampleCount = Math.max(0, intent.getIntExtra(EXTRA_SAMPLE_COUNT, latestSampleCount));
                }
                latestStateSeq = intentSeq;
            }
            currentMode = latestMode;
            currentRecording = latestRecording;
            currentSampleCount = latestSampleCount;
        }

        int intervalMs = intent != null ? intent.getIntExtra(EXTRA_TICK_INTERVAL_MS, 450) : (currentTickIntervalMs > 0 ? currentTickIntervalMs : 450);
        int clampedInterval = Math.max(200, Math.min(3000, intervalMs));

        JSObject cmdData = new JSObject();
        cmdData.put("transition", transition);
        cmdData.put("action", action != null ? action : "null");
        cmdData.put("flags", flags);
        cmdData.put("startId", startId);
        cmdData.put("mode", currentMode);
        cmdData.put("recording", currentRecording);
        cmdData.put("sampleCount", currentSampleCount);
        cmdData.put("intervalMs", clampedInterval);
        NativeTraceLogger.info("service", "service_start_command", "ObdKeepAliveService transición: " + transition, cmdData);

        ensureLocks(currentMode);
        startOrRescheduleTicker(clampedInterval);

        Notification notification = buildNotification(currentMode, currentRecording, currentSampleCount);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            serviceRunning = true;
        } catch (SecurityException | IllegalStateException ex) {
            JSObject errData = errorData(ex);
            errData.put("transition", transition);
            errData.put("mode", currentMode);
            NativeTraceLogger.error("service", "start_foreground_failed",
                    "Error en startForeground: " + ex.getMessage(), errData);
            stopSelfAndCleanup();
            return START_NOT_STICKY;
        }

        return START_NOT_STICKY;
    }

    /** Updates the ongoing notification in-place when the service is already active, avoiding background startForegroundService calls. */
    public static boolean updateNotificationIfRunning(Context ctx, String mode, boolean recording, int sampleCount) {
        final String modeSnap;
        final boolean recSnap;
        final int countSnap;
        synchronized (STATE_LOCK) {
            if (mode != null && !mode.isEmpty()) {
                latestMode = mode;
            }
            latestRecording = recording;
            latestSampleCount = Math.max(0, sampleCount);
            latestStateSeq++;
            modeSnap = latestMode;
            recSnap = latestRecording;
            countSnap = latestSampleCount;
        }
        if (!serviceRunning || ctx == null) {
            return false;
        }
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) {
            NativeTraceLogger.warn("service", "notification_manager_missing", "NotificationManager no disponible al actualizar notificación");
            return false;
        }
        Notification notification = buildNotificationForContext(ctx, modeSnap, recSnap, countSnap);
        try {
            nm.notify(NOTIFICATION_ID, notification);
            return true;
        } catch (SecurityException ex) {
            NativeTraceLogger.warn("service", "notification_update_failed",
                    "Error actualizando notificación: " + ex.getMessage(), errorData(ex));
            return false;
        }
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        NativeTraceLogger.info("service", "task_removed", "Aplicación removida de recientes; deteniendo servicio");
        stopSelfAndCleanup();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        NativeTraceLogger.info("service", "service_destroy", "ObdKeepAliveService onDestroy");
        serviceRunning = false;
        stopTicker();
        releaseLocks();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void stopSelfAndCleanup() {
        serviceRunning = false;
        stopTicker();
        releaseLocks();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            @SuppressWarnings("deprecation")
            boolean remove = true;
            stopForeground(remove);
        }
        stopSelf();
    }

    private void ensureLocks(String mode) {
        try {
            if (partialWakeLock != null) {
                boolean wasHeld = partialWakeLock.isHeld();
                partialWakeLock.acquire(WAKE_LOCK_TIMEOUT_MS);
                if (!wasHeld) {
                    NativeTraceLogger.debug("service", "wake_lock_acquired", "Partial WakeLock adquirido");
                }
            }
        } catch (Exception ex) {
            NativeTraceLogger.warn("service", "wake_lock_acquire_failed",
                    "Error adquiriendo WakeLock: " + ex.getMessage(), errorData(ex));
        }

        boolean needWifiLock = "wifi".equalsIgnoreCase(mode);
        if (needWifiLock) {
            try {
                if (wifiLock == null) {
                    WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
                    if (wm != null) {
                        int lockMode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                                ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                                : getLegacyHighPerfWifiLockMode();
                        wifiLock = wm.createWifiLock(lockMode, "OBD2Studio::WifiLock");
                        wifiLock.setReferenceCounted(false);
                    } else {
                        NativeTraceLogger.warn("service", "wifi_lock_manager_missing", "WifiManager no disponible para crear WifiLock");
                    }
                }
                if (wifiLock != null && !wifiLock.isHeld()) {
                    wifiLock.acquire();
                    NativeTraceLogger.debug("service", "wifi_lock_acquired", "WifiLock adquirido");
                }
            } catch (Exception ex) {
                NativeTraceLogger.warn("service", "wifi_lock_acquire_failed",
                        "Error adquiriendo WifiLock: " + ex.getMessage(), errorData(ex));
            }
        } else {
            releaseWifiLock();
        }
    }

    @SuppressWarnings("deprecation")
    private static int getLegacyHighPerfWifiLockMode() {
        return WifiManager.WIFI_MODE_FULL_HIGH_PERF;
    }

    private void releaseWifiLock() {
        try {
            if (wifiLock != null && wifiLock.isHeld()) {
                wifiLock.release();
                NativeTraceLogger.debug("service", "wifi_lock_released", "WifiLock liberado");
            }
        } catch (Exception ex) {
            NativeTraceLogger.warn("service", "wifi_lock_release_failed",
                    "Error liberando WifiLock: " + ex.getMessage(), errorData(ex));
        }
    }

    private void releaseLocks() {
        releaseWifiLock();
        try {
            if (partialWakeLock != null && partialWakeLock.isHeld()) {
                partialWakeLock.release();
                NativeTraceLogger.debug("service", "wake_lock_released", "Partial WakeLock liberado");
            }
        } catch (Exception ex) {
            NativeTraceLogger.warn("service", "wake_lock_release_failed",
                    "Error liberando WakeLock: " + ex.getMessage(), errorData(ex));
        }
    }

    private static JSObject errorData(Exception ex) {
        JSObject data = new JSObject();
        data.put("exception", ex.getClass().getSimpleName());
        data.put("error", ex.getMessage() != null ? ex.getMessage() : "");
        return data;
    }

    private void startOrRescheduleTicker(int intervalMs) {
        synchronized (tickerLock) {
            if (tickExecutor == null || tickExecutor.isShutdown()) {
                tickExecutor = Executors.newSingleThreadScheduledExecutor(r -> {
                    Thread t = new Thread(r, "ObdKeepAliveTicker");
                    t.setDaemon(true);
                    return t;
                });
            }
            if (tickFuture != null && !tickFuture.isCancelled() && currentTickIntervalMs == intervalMs) {
                return;
            }
            if (tickFuture != null) {
                tickFuture.cancel(false);
            }
            currentTickIntervalMs = intervalMs;
            tickFuture = tickExecutor.scheduleWithFixedDelay(() -> {
                TickListener listener = tickListener;
                if (listener != null) {
                    try {
                        listener.onKeepAliveTick(tickSeq.incrementAndGet());
                    } catch (Exception ex) {
                        NativeTraceLogger.error("service", "ticker_listener_error",
                                "Error en keepAliveTick listener: " + ex.getMessage(), errorData(ex));
                    }
                }
            }, intervalMs, intervalMs, TimeUnit.MILLISECONDS);
        }
    }

    private void stopTicker() {
        synchronized (tickerLock) {
            if (tickFuture != null) {
                tickFuture.cancel(false);
                tickFuture = null;
            }
            currentTickIntervalMs = -1;
            if (tickExecutor != null) {
                tickExecutor.shutdownNow();
                tickExecutor = null;
            }
        }
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null && nm.getNotificationChannel(CHANNEL_ID) == null) {
                NotificationChannel channel = new NotificationChannel(
                        CHANNEL_ID,
                        "Sesión OBD-II en segundo plano",
                        NotificationManager.IMPORTANCE_LOW
                );
                channel.setDescription("Mantiene activa la conexión y grabación OBD-II con la pantalla bloqueada o en segundo plano.");
                channel.setShowBadge(false);
                nm.createNotificationChannel(channel);
            }
        }
    }

    private Notification buildNotification(String mode, boolean recording, int sampleCount) {
        return buildNotificationForContext(this, mode, recording, sampleCount);
    }

    private static Notification buildNotificationForContext(Context ctx, String mode, boolean recording, int sampleCount) {
        Intent openIntent = new Intent(ctx, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent contentIntent = PendingIntent.getActivity(ctx, 0, openIntent, pendingFlags);

        String modeLabel = "wifi".equalsIgnoreCase(mode) ? "Wi-Fi"
                : "ble".equalsIgnoreCase(mode) ? "Bluetooth"
                : "serial".equalsIgnoreCase(mode) ? "USB Serial"
                : "OBD-II";
        String body = recording
                ? String.format("Grabando sesión (%s) • %d muestras", modeLabel, Math.max(0, sampleCount))
                : String.format("Conectado al adaptador (%s)", modeLabel);

        return new NotificationCompat.Builder(ctx, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_obd)
                .setContentTitle("OBD2 Studio")
                .setContentText(body)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setContentIntent(contentIntent)
                .build();
    }
}
