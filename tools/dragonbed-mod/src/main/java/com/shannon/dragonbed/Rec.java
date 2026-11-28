package com.shannon.dragonbed;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import java.io.BufferedWriter;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.zip.GZIPOutputStream;

/** 記録の書き出し。tick の記録は gz（20 tick ごとに flush）、出来事は events.jsonl（小さい）。 */
public final class Rec {
    private static BufferedWriter gz;
    private static Path gzPath;
    private static int sinceFlush = 0;
    public static volatile boolean on = false;
    public static String tag = "";

    public static double r(double v) { return Math.round(v * 10000.0) / 10000.0; }

    public static JsonArray arr(double... v) {
        JsonArray a = new JsonArray();
        for (double x : v) a.add(r(x));
        return a;
    }

    public static synchronized void start(String t) {
        stop();
        tag = t == null ? "" : t;
        try {
            Files.createDirectories(DragonBedMod.dir);
            String ts = LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss"));
            gzPath = DragonBedMod.dir.resolve("rec-" + ts + (tag.isEmpty() ? "" : "-" + tag) + ".jsonl.gz");
            gz = new BufferedWriter(new OutputStreamWriter(new GZIPOutputStream(new FileOutputStream(gzPath.toFile()), 16384, true), StandardCharsets.UTF_8));
            on = true;
            JsonObject h = new JsonObject();
            h.addProperty("k", "start"); h.addProperty("tag", tag); h.addProperty("ns", System.nanoTime());
            h.addProperty("wall", System.currentTimeMillis());
            write(h);
            event("rec_start", "{\"file\":\"" + gzPath.getFileName() + "\"}");
        } catch (IOException e) {
            on = false;
            DragonBedMod.LOGGER.error("記録を開けない", e);
        }
    }

    public static synchronized void stop() {
        on = false;
        if (gz != null) {
            try { gz.flush(); gz.close(); } catch (IOException ignored) { }
            gz = null;
        }
    }

    public static String file() { return gzPath == null ? "" : gzPath.toString(); }

    public static synchronized void write(JsonObject o) {
        if (gz == null) return;
        try {
            gz.write(o.toString());
            gz.write('\n');
            if (++sinceFlush >= 20) { gz.flush(); sinceFlush = 0; }
        } catch (IOException e) {
            on = false;
        }
    }

    public static synchronized void flush() {
        if (gz != null) try { gz.flush(); sinceFlush = 0; } catch (IOException ignored) { }
    }

    /** 出来事。gz の記録にも入れる（時刻の突き合わせのため）。 */
    public static void event(String kind, String jsonBody) {
        JsonObject o = new JsonObject();
        o.addProperty("k", "ev"); o.addProperty("ev", kind);
        o.addProperty("ns", System.nanoTime());
        if (DragonBedMod.server != null) o.addProperty("tick", DragonBedMod.server.getTicks());
        o.add("d", com.google.gson.JsonParser.parseString(jsonBody == null || jsonBody.isEmpty() ? "{}" : jsonBody));
        write(o);
        try {
            Files.createDirectories(DragonBedMod.dir);
            Files.writeString(DragonBedMod.dir.resolve("events.jsonl"), o + "\n", StandardCharsets.UTF_8,
                StandardOpenOption.CREATE, StandardOpenOption.APPEND);
        } catch (IOException ignored) { }
    }

    public static void event(String kind, JsonObject body) { event(kind, body.toString()); }
}
