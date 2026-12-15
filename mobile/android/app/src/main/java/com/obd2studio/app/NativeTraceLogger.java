package com.obd2studio.app;

import android.util.Log;

import com.getcapacitor.JSObject;

import org.json.JSONException;

import java.text.SimpleDateFormat;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Date;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;

/**
 * Thread-safe bounded ring buffer and live event forwarder for native Android execution logs.
 * Produces structured entries aligned with the cross-layer JS/Python app_logs schema.
 */
public final class NativeTraceLogger {

    public static final int MAX_ENTRIES = 1000;
    public static final int DEFAULT_SNAPSHOT_LIMIT = 500;

    private static final String LAYER = "android";
    private static final String TAG_PREFIX = "OBD2Studio/";
    private static final Object BUFFER_LOCK = new Object();
    private static final ArrayDeque<JSObject> BUFFER = new ArrayDeque<>(MAX_ENTRIES);

    private static long nextId = 1L;
    private static long lastId = 0L;
    private static volatile LogSink liveSink;

    private static final ThreadLocal<SimpleDateFormat> ISO_FORMAT = new ThreadLocal<SimpleDateFormat>() {
        @Override
        protected SimpleDateFormat initialValue() {
            SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
            sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
            return sdf;
        }
    };

    public interface LogSink {
        void onNativeLog(JSObject entry);
    }

    private NativeTraceLogger() {
    }

    public static void setLiveSink(LogSink sink) {
        liveSink = sink;
    }

    public static void clearLiveSink() {
        liveSink = null;
    }

    public static void clearLiveSink(LogSink expected) {
        if (expected == null || liveSink == expected) {
            liveSink = null;
        }
    }

    public static void debug(String scope, String event, String message) {
        log("debug", scope, event, message, null, null);
    }

    public static void debug(String scope, String event, String message, JSObject data) {
        log("debug", scope, event, message, data, null);
    }

    public static void debug(String scope, String event, String message, JSObject data, Double durationMs) {
        log("debug", scope, event, message, data, durationMs);
    }

    public static void info(String scope, String event, String message) {
        log("info", scope, event, message, null, null);
    }

    public static void info(String scope, String event, String message, JSObject data) {
        log("info", scope, event, message, data, null);
    }

    public static void info(String scope, String event, String message, JSObject data, Double durationMs) {
        log("info", scope, event, message, data, durationMs);
    }

    public static void warn(String scope, String event, String message) {
        log("warn", scope, event, message, null, null);
    }

    public static void warn(String scope, String event, String message, JSObject data) {
        log("warn", scope, event, message, data, null);
    }

    public static void warn(String scope, String event, String message, JSObject data, Double durationMs) {
        log("warn", scope, event, message, data, durationMs);
    }

    public static void error(String scope, String event, String message) {
        log("error", scope, event, message, null, null);
    }

    public static void error(String scope, String event, String message, JSObject data) {
        log("error", scope, event, message, data, null);
    }

    public static void error(String scope, String event, String message, JSObject data, Double durationMs) {
        log("error", scope, event, message, data, durationMs);
    }

    public static void log(String level, String scope, String event, String message) {
        log(level, scope, event, message, null, null);
    }

    public static void log(String level, String scope, String event, String message, JSObject data, Double durationMs) {
        String normLevel = normalizeLevel(level);
        String normScope = normalizeToken(scope, "native");
        String normEvent = normalizeToken(event, "log");
        String normMessage = message != null ? message : "";

        long nowMs = System.currentTimeMillis();
        double ts = nowMs / 1000.0;
        SimpleDateFormat fmt = ISO_FORMAT.get();
        String isoTime = fmt != null ? fmt.format(new Date(nowMs)) : "";

        JSObject dataCopy = data != null ? copyObject(data) : null;
        Double validDuration = (durationMs != null && !Double.isNaN(durationMs) && !Double.isInfinite(durationMs))
                ? durationMs
                : null;

        JSObject sinkCopy = null;
        synchronized (BUFFER_LOCK) {
            long id = nextId++;
            lastId = id;

            JSObject entry = new JSObject();
            entry.put("id", id);
            entry.put("ts", ts);
            entry.put("iso_time", isoTime);
            entry.put("level", normLevel);
            entry.put("layer", LAYER);
            entry.put("scope", normScope);
            entry.put("event", normEvent);
            entry.put("message", normMessage);
            if (validDuration != null) {
                entry.put("duration_ms", validDuration.doubleValue());
            }
            if (dataCopy != null) {
                entry.put("data", dataCopy);
            }

            while (BUFFER.size() >= MAX_ENTRIES) {
                BUFFER.pollFirst();
            }
            BUFFER.addLast(entry);

            if (liveSink != null) {
                sinkCopy = copyObject(entry);
            }
        }

        writeAndroidLog(normLevel, normScope, normEvent, normMessage, validDuration, dataCopy);

        if (sinkCopy != null) {
            LogSink sink = liveSink;
            if (sink != null) {
                try {
                    sink.onNativeLog(sinkCopy);
                } catch (Throwable ignored) {
                }
            }
        }
    }

    public static List<JSObject> snapshot(int sinceId, int limit) {
        return snapshot((long) sinceId, limit);
    }

    public static List<JSObject> snapshot(long sinceId, int limit) {
        int effectiveLimit = limit <= 0 ? DEFAULT_SNAPSHOT_LIMIT : Math.min(limit, MAX_ENTRIES);
        List<JSObject> out = new ArrayList<>();
        synchronized (BUFFER_LOCK) {
            for (JSObject entry : BUFFER) {
                if (entry.optLong("id", 0L) > sinceId) {
                    out.add(copyObject(entry));
                    if (out.size() >= effectiveLimit) {
                        break;
                    }
                }
            }
        }
        return out;
    }

    public static long getLastId() {
        synchronized (BUFFER_LOCK) {
            return lastId;
        }
    }

    public static void clear() {
        synchronized (BUFFER_LOCK) {
            BUFFER.clear();
        }
    }

    private static String normalizeLevel(String level) {
        if (level == null) {
            return "info";
        }
        String lower = level.trim().toLowerCase(Locale.US);
        if ("debug".equals(lower) || "info".equals(lower) || "warn".equals(lower) || "error".equals(lower)) {
            return lower;
        }
        return "info";
    }

    private static String normalizeToken(String value, String fallback) {
        if (value == null) {
            return fallback;
        }
        String trimmed = value.trim();
        return trimmed.isEmpty() ? fallback : trimmed;
    }

    private static JSObject copyObject(JSObject src) {
        if (src == null) {
            return null;
        }
        try {
            return new JSObject(src.toString());
        } catch (JSONException ex) {
            JSObject fallback = new JSObject();
            Iterator<String> keys = src.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                fallback.put(k, src.opt(k));
            }
            return fallback;
        }
    }

    private static void writeAndroidLog(
            String level,
            String scope,
            String event,
            String message,
            Double durationMs,
            JSObject data
    ) {
        String tag = TAG_PREFIX + scope;
        StringBuilder sb = new StringBuilder();
        sb.append('[').append(event).append("] ").append(message);
        if (durationMs != null) {
            sb.append(" (").append(String.format(Locale.US, "%.1f", durationMs)).append(" ms)");
        }
        if (data != null && data.length() > 0) {
            sb.append(" ").append(data.toString());
        }
        String line = sb.toString();

        switch (level) {
            case "debug":
                Log.d(tag, line);
                break;
            case "warn":
                Log.w(tag, line);
                break;
            case "error":
                Log.e(tag, line);
                break;
            default:
                Log.i(tag, line);
                break;
        }
    }
}
