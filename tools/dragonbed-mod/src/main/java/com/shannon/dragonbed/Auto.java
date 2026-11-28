package com.shannon.dragonbed;

import com.google.gson.JsonObject;
import net.minecraft.entity.boss.dragon.EnderDragonEntity;
import net.minecraft.entity.boss.dragon.phase.PhaseType;
import net.minecraft.server.MinecraftServer;

/**
 * 実験を自動で回す。リセット → 着地を起こす → ベッドの予約 → 結果を記録 → リセット を N 回。
 * プレイヤーや竜が死んでも止まらず次へ進む（リセットが戻す）。試行ごとに記録ファイル（gz）を分ける。
 */
public final class Auto {
    public static boolean active = false;
    private static int total, done, seconds, count, trial;
    private static double minDmg, maxSelf;
    private static String state = "idle";
    private static long until, waitSince;
    private static long trialStart;
    private static boolean landNatural;

    public static String status() {
        return active ? "auto " + done + "/" + total + " state=" + state + " trial=" + trial : "auto 停止中（終わった回数 " + done + "）";
    }

    public static String start(MinecraftServer s, int n, int secs, int cnt, double minDamage, double maxSelfRaw, boolean natural) {
        if (active) return "すでに自動実行中";
        total = n; done = 0; seconds = secs; count = cnt; minDmg = minDamage; maxSelf = maxSelfRaw; trial = 0;
        landNatural = natural;
        active = true; state = "begin"; until = 0; waitSince = s.getTicks();
        Rec.event("auto_start", "{\"trials\":" + n + ",\"seconds\":" + secs + ",\"count\":" + cnt + "}");
        return "ok";
    }

    public static void stop(MinecraftServer s, String why) {
        if (!active) return;
        active = false;
        Burst.stop(s, "auto_stop");
        Rec.event("auto_end", "{\"why\":\"" + why + "\",\"done\":" + done + "}");
        Rec.stop();
    }

    public static void onBurstEnd(MinecraftServer s, String reason, JsonObject summary) {
        if (!active || !state.equals("run")) return;
        JsonObject o = new JsonObject();
        o.addProperty("trial", trial);
        o.addProperty("reason", reason);
        o.addProperty("ticks", s.getTicks() - trialStart);
        o.add("burst", summary);
        Rec.event("trial_end", o);
        done++;
        state = "cool";
        until = s.getTicks() + DragonBedMod.cfg.cooldownTicks;
    }

    public static void tick(MinecraftServer s) {
        if (!active) return;
        try {
            tick0(s);
        } catch (Throwable t) {
            DragonBedMod.LOGGER.error("Auto.tick", t);
            stop(s, "error:" + t.getClass().getSimpleName());
        }
    }

    private static void tick0(MinecraftServer s) {
        long now = s.getTicks();
        switch (state) {
            case "begin" -> {
                if (done >= total) { stop(s, "finished"); return; }
                if (DragonBedMod.player(s) == null) {
                    if (now - waitSince > 20 * 600) stop(s, "player_never_came");
                    return;
                }
                trial = done + 1;
                Rec.start("auto-t" + trial);
                JsonObject r = Reset.reset(s, trial);
                Rec.event("trial_begin", "{\"trial\":" + trial + ",\"reset\":" + r + "}");
                state = "settle";
                until = now + DragonBedMod.cfg.settleTicks;
            }
            case "settle" -> {
                if (now < until) return;
                EnderDragonEntity d = DragonBedMod.dragon(s);
                if (d == null) { stop(s, "no_dragon"); return; }
                if (!landNatural) d.getPhaseManager().setPhase(PhaseType.LANDING_APPROACH);
                trialStart = now;
                state = "run";
                String r = Burst.start(s, count, seconds, minDmg, maxSelf, "auto-t" + trial);
                if (!r.equals("ok")) { Rec.event("trial_skip", "{\"why\":\"" + r + "\"}"); done++; state = "cool"; until = now + 40; }
            }
            case "run" -> {
                // 予約の側が終わりを知らせる。念のための上限
                if (now - trialStart > (seconds + 30) * 20L) Burst.stop(s, "trial_timeout");
            }
            case "cool" -> {
                if (now < until) return;
                Rec.flush();
                Rec.stop();
                state = "begin";
                waitSince = now;
            }
            default -> state = "begin";
        }
    }
}
