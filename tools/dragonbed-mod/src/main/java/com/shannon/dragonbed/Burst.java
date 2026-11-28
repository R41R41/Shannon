package com.shannon.dragonbed;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import net.minecraft.block.BedBlock;
import net.minecraft.entity.boss.dragon.EnderDragonEntity;
import net.minecraft.entity.boss.dragon.EnderDragonPart;
import net.minecraft.entity.boss.dragon.phase.PhaseType;
import net.minecraft.entity.Entity;
import net.minecraft.entity.player.PlayerInventory;
import net.minecraft.item.BlockItem;
import net.minecraft.item.Item;
import net.minecraft.item.ItemStack;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.network.ServerPlayerEntity;
import net.minecraft.server.world.ServerWorld;
import net.minecraft.text.Text;
import net.minecraft.util.ActionResult;
import net.minecraft.util.Hand;
import net.minecraft.util.hit.BlockHitResult;
import net.minecraft.util.math.BlockPos;
import net.minecraft.util.math.Box;
import net.minecraft.util.math.Direction;
import net.minecraft.util.math.Vec3d;
import net.minecraft.world.World;
import net.minecraft.world.explosion.ExplosionImpl;

/**
 * ベッド起爆の代行。体（I_am_Shannon）が出した「予約：最大 何回・何秒」を、毎 tick の本物の頭の位置で実行する。
 * 世界に爆発を直接起こさない。プレイヤーの操作の経路（ServerPlayerInteractionManager#interactBlock）で、
 *  1) 持ち物のベッドを手に持たせて地面に置く  2) ベッドを使う（End では BedBlock#onUse が爆発させる）
 * を、プレイヤーの手の届く範囲（block_interaction_range）の中だけで行う。
 */
public final class Burst {
    public static boolean active = false;
    private static int count, fired, gap, placeFails, heldTicks, ticksFar, ticksBelow, ticksWrongPhase, standMoves, ticksLaunchHeld, ticksInWing;
    private static boolean standDone;
    /** 本番の予約（体からの reserve）。座っている間だけ撃ち、届かない時は立ち位置を知らせる。 */
    private static boolean prod;
    private static int resId, landingFired;
    private static long lastFire, lastReport;
    private static String lastReportKey = "";
    private static boolean wasSitting;
    private static long lastStand;
    private static long startTick, endTick, nextTick;
    private static double minDmg, maxSelf;
    private static String tag = "";
    private static JsonArray results = new JsonArray();
    private static double dragonHp0, playerHp0;
    private static boolean notified;
    private static double maxHeadRejectedBySelf;

    /** 体からの本番の予約。動いている予約があれば、黙って置き換える（id が変わる）。 */
    public static String reserve(MinecraftServer s, int cnt, int seconds) {
        if (active) { active = false; Rec.event("burst_replaced", "{\"id\":" + resId + "}"); }
        Cfg c = DragonBedMod.cfg;
        return start(s, cnt, seconds, c.reserveMinDamage, c.reserveMaxSelf, "reserve", true);
    }

    public static String start(MinecraftServer s, int cnt, int seconds, double minDamage, double maxSelfRaw, String t) {
        return start(s, cnt, seconds, minDamage, maxSelfRaw, t, false);
    }

    private static String start(MinecraftServer s, int cnt, int seconds, double minDamage, double maxSelfRaw, String t, boolean production) {
        if (active) return "すでに予約が動いている";
        prod = production; resId++; landingFired = 0; lastFire = -1000; lastReport = -1000; lastReportKey = ""; wasSitting = false; resetStandSearch();
        ServerPlayerEntity p = DragonBedMod.player(s);
        if (p == null) return "プレイヤーがいない";
        EnderDragonEntity d = DragonBedMod.dragon(s);
        count = cnt; fired = 0; gap = DragonBedMod.cfg.bedGapTicks; placeFails = 0; heldTicks = 0; ticksFar = 0; ticksBelow = 0; ticksWrongPhase = 0; standMoves = 0; ticksLaunchHeld = 0; ticksInWing = 0; standDone = false; lastStand = 0; maxHeadRejectedBySelf = 0;
        startTick = s.getTicks(); endTick = startTick + seconds * 20L; nextTick = startTick;
        minDmg = minDamage; maxSelf = maxSelfRaw; tag = t == null ? "" : t;
        results = new JsonArray();
        dragonHp0 = d == null ? -1 : d.getHealth(); playerHp0 = p.getHealth();
        active = true;
        JsonObject o = new JsonObject();
        o.addProperty("count", cnt); o.addProperty("seconds", seconds); o.addProperty("minDamage", minDamage);
        o.addProperty("maxSelf", maxSelfRaw); o.addProperty("tag", tag);
        o.addProperty("reach", p.getBlockInteractionRange());
        o.addProperty("prod", prod);
        Rec.event("burst_start", o);
        say(p, prod ? "reserved" : "burst_start", o);
        return "ok";
    }

    public static void stop(MinecraftServer s, String reason) { if (active) finish(s, reason); }

    private static void say(ServerPlayerEntity p, String ev, JsonObject o) {
        try {
            JsonObject m = new JsonObject();
            m.addProperty("ev", ev);
            m.addProperty("id", resId);
            m.add("d", o);
            if (p != null) p.sendMessage(Text.literal("[dragonbed] " + m), false);
        } catch (Throwable ignored) { }
    }

    private static void finish(MinecraftServer s, String reason) {
        active = false;
        ServerPlayerEntity p = DragonBedMod.player(s);
        EnderDragonEntity d = DragonBedMod.dragon(s);
        JsonObject o = new JsonObject();
        o.addProperty("reason", reason);
        o.addProperty("fired", fired);
        o.addProperty("count", count);
        o.addProperty("ticks", s.getTicks() - startTick);
        o.addProperty("ticksFar", ticksFar);
        o.addProperty("ticksBelow", ticksBelow);
        o.addProperty("ticksWrongPhase", ticksWrongPhase);
        o.addProperty("standMoves", standMoves);
        o.addProperty("ticksLaunchHeld", ticksLaunchHeld);
        o.addProperty("ticksInWing", ticksInWing);
        o.addProperty("maxHeadRejectedBySelf", Rec.r(maxHeadRejectedBySelf));
        o.addProperty("dragonHp0", Rec.r(dragonHp0));
        o.addProperty("dragonHp1", d == null ? -1 : Rec.r(d.getHealth()));
        o.addProperty("playerHp0", Rec.r(playerHp0));
        o.addProperty("playerHp1", p == null ? -1 : Rec.r(p.getHealth()));
        o.addProperty("playerDead", p == null || p.isDead());
        o.add("results", results);
        Rec.event("burst_end", o);
        if (prod) {
            JsonObject b = new JsonObject();
            for (String k : new String[]{"reason", "fired", "count", "ticks", "dragonHp0", "dragonHp1", "playerHp0", "playerHp1", "playerDead"}) b.add(k, o.get(k));
            JsonArray rs = new JsonArray();
            for (var e : results) {
                JsonObject q = e.getAsJsonObject();
                if (!q.has("dragonDamage")) continue;
                JsonObject x = new JsonObject();
                x.add("phase", q.get("phase")); x.add("dragonDamage", q.get("dragonDamage")); x.add("playerDamage", q.get("playerDamage"));
                rs.add(x);
            }
            b.add("shots", rs);
            say(p, "burst_end", b);
        } else say(p, "burst_end", o);
        Auto.onBurstEnd(s, reason, o);
    }

    private static final class Cand {
        BlockPos g, f, h;
        Direction dir;
        Vec3d c;
        double aHead, aDragon, aSelf;
        double eHead = -1, eDragon, eDragonSum, eSelf;
        double[] ePart = new double[8];
        double score() { return eHead + 0.25 * (eDragon - eHead) - 0.5 * eSelf; }
    }

    /** ベッドの爆発のダメージ（体の bedDamage と同じ式）。q = (1 - d/10) * 露出。 */
    public static double blast(double dist, double seen) {
        double d = dist / 10.0;
        if (d > 1.0) return 0.0;
        double q = (1.0 - d) * seen;
        return (q * q + q) / 2.0 * 7.0 * 10.0 + 1.0;
    }

    private static double partAmount(int partIdx, double raw) {
        return partIdx == 0 ? raw : raw / 4.0 + Math.min(raw, 1.0);
    }

    public static void tick(MinecraftServer s) {
        if (!active) return;
        try {
            tick0(s);
        } catch (Throwable t) {
            DragonBedMod.LOGGER.error("Burst.tick", t);
            finish(s, "error:" + t.getClass().getSimpleName());
        }
    }

    private static void tick0(MinecraftServer s) {
        long now = s.getTicks();
        ServerPlayerEntity p = DragonBedMod.player(s);
        if (p == null) { finish(s, "player_offline"); return; }
        if (p.isDead()) { finish(s, "player_dead"); return; }
        EnderDragonEntity d = DragonBedMod.dragon(s);
        if (d == null || d.isRemoved() || d.getHealth() <= 0) { finish(s, "dragon_gone"); return; }
        if (fired >= count) { finish(s, "done"); return; }
        if (now >= endTick) { finish(s, "timeout"); return; }
        if (now < nextTick) return;
        ServerWorld w = (ServerWorld) p.getEntityWorld();
        if (w.getRegistryKey() != World.END) return;

        EnderDragonPart head = d.getBodyParts()[0];
        Vec3d eye = p.getEyePos();
        Vec3d headC = head.getBoundingBox().getCenter();
        int phNow = d.getPhaseManager().getCurrent().getType().getTypeId();
        if (prod) { tickProd(s, w, p, d, eye, headC, head, phNow, now); return; }
        String bp = DragonBedMod.cfg.burstPhases;
        if (bp != null && !bp.isEmpty()) {
            boolean ok = false;
            for (String t : bp.split(",")) if (!t.isBlank() && Integer.parseInt(t.trim()) == phNow) ok = true;
            if (!ok) { ticksWrongPhase++; standDone = false; return; }
        }
        boolean sittingNow = phNow >= 5 && phNow <= 7;
        if (DragonBedMod.cfg.autoStand && sittingNow && (!standDone || now - lastStand > 40)) {
            // 座っている間：今の立ち位置で足りなければ、頭に届く立ち位置を探して動く
            Cand cur = chooseBest(w, p, d);
            if (cur == null || cur.eHead < minDmg) { lastStand = now; standDone = true; moveToStand(w, p, d, headC); eye = p.getEyePos(); }
            else standDone = true;
        }
        if (eye.distanceTo(headC) > 12.0) { ticksFar++; return; }

        Cand best = chooseBest(w, p, d);
        if (best == null || best.eHead < minDmg) { ticksBelow++; heldTicks = 0; return; }

        // 予測で、次の数 tick のほうがもっと当たるなら待つ（頭が近づいている時）。残りが少ない時は待たない。
        if (endTick - now > 12 && heldTicks < 30) {
            Sim.Step[] sim = Sim.run(w, d, 3);
            double aNow = blast(head.getEntityPos().distanceTo(best.c), 1.0);
            double aMax = aNow;
            for (int k = 1; k <= 3; k++) aMax = Math.max(aMax, blast(sim[k].headFeet.distanceTo(best.c), 1.0));
            if (aMax > aNow + 1.5) { heldTicks++; return; }
        }
        heldTicks = 0;
        fire(s, w, p, d, best, now);
    }

    private static long lastSitting = -1000, lastSent = -1000;

    /** 本番の予約の 1 tick。座っている間（と、飛び立ち始めの直後の追い撃ち）だけ撃つ。届かない時は立ち位置を知らせる。 */
    private static void tickProd(MinecraftServer s, ServerWorld w, ServerPlayerEntity p, EnderDragonEntity d, Vec3d eye, Vec3d headC, EnderDragonPart head, int phNow, long now) {
        boolean sitting = phNow >= 5 && phNow <= 7;
        boolean follow = phNow == 4 && landingFired > 0 && now - lastFire <= 40;
        if (!sitting && !follow) { ticksWrongPhase++; return; }
        if (sitting) {
            if (now - lastSitting > 100) {
                landingFired = 0; lastReportKey = ""; lastReport = -1000; resetStandSearch();
                JsonObject o = new JsonObject();
                o.addProperty("phase", phNow);
                o.add("head", Rec.arr(headC.x, headC.y, headC.z));
                o.addProperty("dragonHp", Rec.r(d.getHealth()));
                Rec.event("seated", o);
                say(p, "seated", o);
            }
            lastSitting = now;
        }
        // 座っている竜の翼のそば（翼の箱を横 4・上下 2 広げて 2 下げた所）では、毎 tick 上へ 0.2 の速さがサーバー側の本人の速度に溜まる
        // （EnderDragonEntity#launchLivingEntities。座っている間は傷を与えないので本人へは送られない）。爆発の自傷で溜まった速さが一度に送られ、
        // 26 回目（11/29 04:36）は上へ 2.85 で約 40m 打ち上げられ、落ちて死んだ。翼のそば・速さが溜まっている間は撃たず、翼から離れた立ち位置を知らせる。
        Vec3d pv = p.getVelocity();
        boolean inWing = inWingLaunch(p.getBoundingBox(), d, 0.0);
        if (inWing || pv.y > DragonBedMod.cfg.fireMaxStoredUp || pv.horizontalLength() > DragonBedMod.cfg.fireMaxStoredSide) {
            ticksLaunchHeld++; heldTicks = 0;
            if (inWing) ticksInWing++;
            if (sitting && inWing) reportStand(w, p, d, headC, phNow, now);
            return;
        }
        Cand best = chooseBest(w, p, d);
        boolean ok = best != null && best.eHead >= minDmg && eye.distanceTo(headC) <= 12.0;
        if (!ok) {
            ticksBelow++; heldTicks = 0;
            if (sitting) reportStand(w, p, d, headC, phNow, now);
            return;
        }
        if (sitting && endTick - now > 12 && heldTicks < 30) {
            Sim.Step[] sim = Sim.run(w, d, 3);
            double aNow = blast(head.getEntityPos().distanceTo(best.c), 1.0);
            double aMax = aNow;
            for (int k = 1; k <= 3; k++) aMax = Math.max(aMax, blast(sim[k].headFeet.distanceTo(best.c), 1.0));
            if (aMax > aNow + 1.5) { heldTicks++; return; }
        }
        heldTicks = 0;
        fire(s, w, p, d, best, now);
    }

    private static final class Stand { double x, y, z, walk; Cand c; }
    /** findStand が 1 回の予算を越えた印（次の tick に続きから探す）。 */
    private static final Stand PENDING = new Stand();
    /** 立ち位置探しの続き。1 回の着地・1 つの予約の中で持ち越し、見終わるか着地・予約が変わると消す。 */
    private static int standCursor = 0;
    private static Stand standBestSoFar = null;
    private static double standBestScore = -1e9, standFirstWalk = -1;

    private static void resetStandSearch() { standCursor = 0; standBestSoFar = null; standBestScore = -1e9; standFirstWalk = -1; }

    private static double sq(double v) { return v * v; }

    /** 座っている竜の翼の打ち上げの範囲（EnderDragonEntity#tickMovement：右翼・左翼の箱を expand(4,2,4).offset(0,-2,0)）に、箱 b が掛かるか。margin だけさらに広げる。 */
    private static boolean inWingLaunch(Box b, EnderDragonEntity d, double margin) {
        EnderDragonPart[] parts = d.getBodyParts();
        for (int i = Math.max(0, parts.length - 2); i < parts.length; i++) {
            Box wb = parts[i].getBoundingBox().expand(4.0 + margin, 2.0 + margin, 4.0 + margin).offset(0.0, -2.0, 0.0);
            if (wb.intersects(b)) return true;
        }
        return false;
    }

    /**
     * 頭に届く立ち位置を探す（動かさない）。今いる所から歩く距離の近い柱から順に見て、1 回に cfg.standBudgetMs ミリ秒まで使う。
     * 届く柱が見つかったら、それより 4 以上遠い柱は見ない（歩く距離の分だけ点が下がるので、まず勝てない）。
     * 戻り値：PENDING＝予算を越えた（次の tick に続きから）、null＝全部見て届く所が無い、それ以外＝立ち位置。
     * 旧は 17×17 の柱ごとに置き場の総当たりと見通しの計算をして、1 tick に 60 秒かかりサーバーが落ちた（11/29 04:25）。
     */
    private static Stand findStand(ServerWorld w, ServerPlayerEntity p, EnderDragonEntity d, Vec3d headC, int R) {
        long t0 = System.nanoTime(), budget = Math.max(1, DragonBedMod.cfg.standBudgetMs) * 1_000_000L;
        Vec3d orig = p.getEntityPos();
        double reachToHead = p.getBlockInteractionRange() + 5.0;
        BlockPos.Mutable m = new BlockPos.Mutable();
        int hx = (int) Math.floor(headC.x), hz = (int) Math.floor(headC.z), top = (int) Math.floor(headC.y) + 3;
        // 柱ごとの立てる足場（blockState だけの安い読み）と歩く距離。目から頭までが「手の届く範囲＋5」を越える柱は、どこに置いても頭へ 22 に届かないので外す。
        List<double[]> cols = new ArrayList<>();
        for (int dx = -R; dx <= R; dx++) for (int dz = -R; dz <= R; dz++) {
            int x = hx + dx, z = hz + dz;
            for (int y = top; y >= top - 8; y--) {
                m.set(x, y, z);
                if (!w.getBlockState(m).isSideSolidFullSquare(w, m, Direction.UP)) continue;
                if (!w.getBlockState(m.up()).isReplaceable() || !w.getBlockState(m.up(2)).isReplaceable()) break;
                double eyeY = y + 1.0 + 1.62;
                if (Math.sqrt(sq(x + 0.5 - headC.x) + sq(eyeY - headC.y) + sq(z + 0.5 - headC.z)) > reachToHead) break;
                // 翼の打ち上げの範囲（余裕 1）に立つ柱は知らせない（そこで撃つと溜まった速さで打ち上げられる）
                if (inWingLaunch(new Box(x + 0.2, y + 1.0, z + 0.2, x + 0.8, y + 2.8, z + 0.8), d, 1.0)) break;
                double walk = Math.hypot(x + 0.5 - orig.x, z + 0.5 - orig.z) + Math.abs(y + 1.0 - orig.y);
                cols.add(new double[]{x, y, z, walk});
                break;
            }
        }
        cols.sort(Comparator.comparingDouble((double[] a) -> a[3]));
        if (standCursor > cols.size()) standCursor = 0;
        try {
            for (; standCursor < cols.size(); standCursor++) {
                double[] col = cols.get(standCursor);
                if (standFirstWalk >= 0 && col[3] > standFirstWalk + 4.0) break;
                if (System.nanoTime() - t0 > budget) return PENDING;
                p.setPosition(col[0] + 0.5, col[1] + 1.0, col[2] + 0.5);
                Cand c = chooseBest(w, p, d);
                if (c != null && c.eHead >= minDmg) {
                    double sc = c.score() - 0.3 * col[3];
                    if (sc > standBestScore) {
                        Stand s = new Stand(); s.x = col[0] + 0.5; s.y = col[1] + 1.0; s.z = col[2] + 0.5; s.walk = col[3]; s.c = c;
                        standBestScore = sc; standBestSoFar = s;
                    }
                    if (standFirstWalk < 0) standFirstWalk = col[3];
                }
            }
        } finally {
            p.setPosition(orig.x, orig.y, orig.z);
        }
        Stand found = standBestSoFar;
        resetStandSearch();
        return found;
    }

    private static void reportStand(ServerWorld w, ServerPlayerEntity p, EnderDragonEntity d, Vec3d headC, int phNow, long now) {
        if (now - lastReport < DragonBedMod.cfg.standReportTicks) return;
        lastReport = now;
        Stand st = findStand(w, p, d, headC, DragonBedMod.cfg.reserveStandSearch);
        if (st == PENDING) { lastReport = now - DragonBedMod.cfg.standReportTicks; return; }
        JsonObject o = new JsonObject();
        o.addProperty("phase", phNow);
        o.add("head", Rec.arr(headC.x, headC.y, headC.z));
        String key;
        String ev;
        if (st == null) {
            ev = "skip"; key = "none";
            o.addProperty("reason", "nowhere_reaches");
        } else {
            ev = "stand";
            key = Math.round(st.x) + "," + Math.round(st.y) + "," + Math.round(st.z);
            o.addProperty("x", st.x); o.addProperty("y", st.y); o.addProperty("z", st.z);
            o.addProperty("walk", Rec.r(st.walk));
            o.addProperty("expectedHead", Rec.r(st.c.eHead));
            o.addProperty("expectedDragon", Rec.r(st.c.eDragon));
            o.addProperty("expectedSelf", Rec.r(st.c.eSelf));
        }
        if (key.equals(lastReportKey) && now - lastSent < 100) return;
        lastReportKey = key; lastSent = now;
        Rec.event("burst_" + ev, o);
        say(p, ev, o);
    }

    private static Cand chooseBest(ServerWorld w, ServerPlayerEntity p, EnderDragonEntity d) {
        EnderDragonPart[] parts = d.getBodyParts();
        Vec3d[] pf = new Vec3d[parts.length];
        for (int i = 0; i < parts.length; i++) pf[i] = parts[i].getEntityPos();
        Vec3d me = p.getEntityPos();
        Box pb = p.getBoundingBox();
        BlockPos base = p.getBlockPos();
        List<Cand> list = new ArrayList<>();
        BlockPos.Mutable g = new BlockPos.Mutable();
        for (int dx = -5; dx <= 5; dx++) for (int dy = -5; dy <= 5; dy++) for (int dz = -5; dz <= 5; dz++) {
            g.set(base.getX() + dx, base.getY() + dy, base.getZ() + dz);
            if (!p.canInteractWithBlockAt(g, 0.0)) continue;
            if (!w.getBlockState(g).isSideSolidFullSquare(w, g, Direction.UP)) continue;
            BlockPos f = g.up().toImmutable();
            if (!w.getBlockState(f).isReplaceable()) continue;
            if (!p.canInteractWithBlockAt(f, 0.0)) continue;
            Box fb = new Box(f);
            if (fb.intersects(pb)) continue;
            for (Direction dir : Direction.Type.HORIZONTAL) {
                BlockPos h = f.offset(dir);
                if (!w.getBlockState(h).isReplaceable()) continue;
                if (new Box(h).intersects(pb)) continue;
                Cand c = new Cand();
                c.g = g.toImmutable(); c.f = f; c.h = h; c.dir = dir;
                c.c = h.toCenterPos();
                for (int i = 0; i < pf.length; i++) {
                    double raw = blast(pf[i].distanceTo(c.c), 1.0);
                    if (raw <= 0) continue;
                    double a = partAmount(i, raw);
                    if (i == 0) c.aHead = a;
                    c.aDragon += a;
                }
                c.aSelf = blast(me.distanceTo(c.c), 1.0);
                if (c.aHead > 0) list.add(c);
            }
        }
        if (list.isEmpty()) return null;
        List<Cand> pick = new ArrayList<>();
        list.sort(Comparator.comparingDouble((Cand c) -> -(c.aHead + 0.25 * (c.aDragon - c.aHead) - 0.5 * c.aSelf)));
        for (int i = 0; i < Math.min(8, list.size()); i++) pick.add(list.get(i));
        list.sort(Comparator.comparingDouble((Cand c) -> -c.aHead));
        for (int i = 0; i < Math.min(4, list.size()); i++) if (!pick.contains(list.get(i))) pick.add(list.get(i));
        Cand best = null;
        for (Cand c : pick) {
            c.eHead = 0; c.eDragon = 0; c.eDragonSum = 0;
            for (int i = 0; i < parts.length; i++) {
                double dist = pf[i].distanceTo(c.c);
                if (dist / 10.0 > 1.0) continue;
                // 見通し（raycast の束）は部品の箱が大きいほど重い（胴だけで 1000 本を超える）。撃つかを決める頭だけ正確に数え、
                // ほかの部品は遮りなしで見込む（ほかの部品は raw/4+1 で、頭より小さい）。11/29 04:25 に立ち位置探しで 1 tick 60 秒かかりサーバーが落ちた。
                double seen = i == 0 ? ExplosionImpl.calculateReceivedDamage(c.c, parts[i]) : 1.0;
                double raw = blast(dist, seen);
                double a = partAmount(i, raw);
                c.ePart[i] = a;
                if (i == 0) c.eHead = a;
                c.eDragonSum += a;
                // 竜の体力の減りは部品の合計ではなく、最も大きい 1 つ（同じ tick の被ダメージは無敵時間で差分だけが入る）
                c.eDragon = Math.max(c.eDragon, a);
            }
            double ds = me.distanceTo(c.c);
            c.eSelf = ds / 10.0 > 1.0 ? 0 : blast(ds, ExplosionImpl.calculateReceivedDamage(c.c, p));
            if (c.eSelf > maxSelf) { maxHeadRejectedBySelf = Math.max(maxHeadRejectedBySelf, c.eHead); continue; }
            if (best == null || c.score() > best.score()) best = c;
        }
        return best;
    }

    private static void moveToStand(ServerWorld w, ServerPlayerEntity p, EnderDragonEntity d, Vec3d headC) {
        int R = DragonBedMod.cfg.standSearch;
        Vec3d orig = p.getEntityPos();
        double bx = orig.x, by = orig.y, bz = orig.z, bs = -1e9;
        BlockPos.Mutable m = new BlockPos.Mutable();
        for (int dx = -R; dx <= R; dx++) for (int dz = -R; dz <= R; dz++) {
            int x = (int) Math.floor(headC.x) + dx, z = (int) Math.floor(headC.z) + dz;
            int top = (int) Math.floor(headC.y) + 3;
            for (int y = top; y >= top - 8; y--) {
                m.set(x, y, z);
                if (!w.getBlockState(m).isSideSolidFullSquare(w, m, Direction.UP)) continue;
                if (!w.getBlockState(m.up()).isReplaceable() || !w.getBlockState(m.up(2)).isReplaceable()) break;
                p.refreshPositionAndAngles(x + 0.5, y + 1.0, z + 0.5, p.getYaw(), 0f);
                Cand c = chooseBest(w, p, d);
                if (c != null && c.eHead >= minDmg) {
                    double sc = c.score();
                    if (sc > bs) { bs = sc; bx = x + 0.5; by = y + 1.0; bz = z + 0.5; }
                }
                break;
            }
        }
        if (DragonBedMod.useFake) p.refreshPositionAndAngles(bx, by, bz, p.getYaw(), 0f);
        else p.teleport(w, bx, by, bz, java.util.Set.of(), p.getYaw(), 0f, true);
        standMoves++;
        JsonObject o = new JsonObject();
        o.add("from", Rec.arr(orig.x, orig.y, orig.z));
        o.add("to", Rec.arr(bx, by, bz));
        o.addProperty("score", bs < -1e8 ? -1 : Rec.r(bs));
        o.add("head", Rec.arr(headC.x, headC.y, headC.z));
        Rec.event("stand_move", o);
    }

    private static int findBed(PlayerInventory inv) {
        for (int i = 0; i < inv.size(); i++) {
            ItemStack st = inv.getStack(i);
            if (!st.isEmpty() && st.getItem() instanceof BlockItem bi && bi.getBlock() instanceof BedBlock) return i;
        }
        return -1;
    }

    private static void fire(MinecraftServer s, ServerWorld w, ServerPlayerEntity p, EnderDragonEntity d, Cand c, long now) {
        PlayerInventory inv = p.getInventory();
        int slot = findBed(inv);
        if (slot < 0) { finish(s, "no_bed"); return; }
        JsonObject r = new JsonObject();
        r.addProperty("tick", now);
        r.addProperty("ns", System.nanoTime());
        r.add("foot", Rec.arr(c.f.getX(), c.f.getY(), c.f.getZ()));
        r.add("head", Rec.arr(c.h.getX(), c.h.getY(), c.h.getZ()));
        r.add("centre", Rec.arr(c.c.x, c.c.y, c.c.z));
        r.addProperty("dir", c.dir.asString());
        r.addProperty("phase", d.getPhaseManager().getCurrent().getType().getTypeId());
        JsonObject exp = new JsonObject();
        exp.addProperty("head", Rec.r(c.eHead));
        exp.addProperty("dragon", Rec.r(c.eDragon));
        exp.addProperty("dragonSum", Rec.r(c.eDragonSum));
        exp.addProperty("self", Rec.r(c.eSelf));
        exp.add("parts", Rec.arr(c.ePart));
        r.add("expected", exp);
        EnderDragonPart[] parts = d.getBodyParts();
        JsonArray pb = new JsonArray();
        for (EnderDragonPart q : parts) {
            Box b = q.getBoundingBox();
            pb.add(Rec.arr(b.minX, b.minY, b.minZ, b.maxX, b.maxY, b.maxZ));
        }
        r.add("partBoxes", pb);
        Box hb = parts[0].getBoundingBox();
        r.addProperty("headDist", Rec.r(parts[0].getEntityPos().distanceTo(c.c)));
        r.addProperty("eyeToCentre", Rec.r(p.getEyePos().distanceTo(c.c)));

        // 1) ベッドを置く（プレイヤーの向きで頭側の向きが決まるので、一瞬だけ向きを合わせる）
        ItemStack orig = p.getMainHandStack();
        ItemStack src = inv.getStack(slot);
        Item bedItem = src.getItem();
        src.decrement(1);
        ItemStack one = new ItemStack(bedItem, 1);
        float oy = p.getYaw();
        p.setYaw(c.dir.getPositiveHorizontalDegrees());
        p.setStackInHand(Hand.MAIN_HAND, one);
        BlockHitResult hit = new BlockHitResult(new Vec3d(c.g.getX() + 0.5, c.g.getY() + 1.0, c.g.getZ() + 0.5), Direction.UP, c.g, false);
        ActionResult pr = p.interactionManager.interactBlock(p, w, one, Hand.MAIN_HAND, hit);
        ItemStack left = p.getMainHandStack();
        p.setStackInHand(Hand.MAIN_HAND, orig);
        p.setYaw(oy);
        if (!left.isEmpty()) inv.offerOrDrop(left);
        r.addProperty("placeResult", pr.toString());
        boolean placed = w.getBlockState(c.f).getBlock() instanceof BedBlock && w.getBlockState(c.h).getBlock() instanceof BedBlock;
        r.addProperty("placed", placed);
        if (!placed) {
            placeFails++;
            r.addProperty("event", "place_failed");
            results.add(r);
            Rec.event("bed_place_failed", r);
            nextTick = now + 1;
            if (placeFails >= 5) finish(s, "place_failed");
            return;
        }

        // 2) ベッドを使う（足側を触っても BedBlock#onUse が頭側の中心で爆発させる）
        if (DragonBedMod.cfg.healBeforeFire && !p.isDead()) { r.addProperty("playerHpBeforeHeal", Rec.r(p.getHealth())); p.setHealth(p.getMaxHealth()); }
        double dHp0 = d.getHealth();
        float pHp0 = p.getHealth() + p.getAbsorptionAmount();
        Vec3d before = d.getEntityPos();
        boolean sneak = p.isSneaking();
        ItemStack handBefore = p.getMainHandStack();
        p.setStackInHand(Hand.MAIN_HAND, ItemStack.EMPTY);
        p.setSneaking(false);
        BlockHitResult hit2 = new BlockHitResult(new Vec3d(c.f.getX() + 0.5, c.f.getY() + 0.5, c.f.getZ() + 0.5), Direction.UP, c.f, false);
        Capture.begin();
        long ns0 = System.nanoTime();
        ActionResult ur = p.interactionManager.interactBlock(p, w, ItemStack.EMPTY, Hand.MAIN_HAND, hit2);
        long ns1 = System.nanoTime();
        JsonArray hits = Capture.end();
        p.setSneaking(sneak);
        p.setStackInHand(Hand.MAIN_HAND, handBefore);
        r.addProperty("useResult", ur.toString());
        r.addProperty("explodeNs", ns1 - ns0);
        r.add("dragonHits", hits);
        r.addProperty("dragonHpBefore", Rec.r(dHp0));
        r.addProperty("dragonHpAfter", Rec.r(d.getHealth()));
        r.addProperty("dragonDamage", Rec.r(dHp0 - d.getHealth()));
        r.addProperty("playerHpBefore", Rec.r(pHp0));
        r.addProperty("playerHpAfter", Rec.r(p.getHealth() + p.getAbsorptionAmount()));
        r.addProperty("playerDamage", Rec.r(pHp0 - (p.getHealth() + p.getAbsorptionAmount())));
        r.addProperty("playerDead", p.isDead());
        r.addProperty("phaseAfter", d.getPhaseManager().getCurrent().getType().getTypeId());
        r.add("headBoxAtBlast", Rec.arr(hb.minX, hb.minY, hb.minZ, hb.maxX, hb.maxY, hb.maxZ));
        r.add("dragonPos", Rec.arr(before.x, before.y, before.z));
        r.addProperty("exploded", !(w.getBlockState(c.f).getBlock() instanceof BedBlock));
        fired++; landingFired++; lastFire = now;
        results.add(r);
        Vec3d pvAfter = p.getVelocity();
        r.add("playerVelAfter", Rec.arr(pvAfter.x, pvAfter.y, pvAfter.z));
        Rec.event("bed_fired", r);
        JsonObject brief = new JsonObject();
        brief.addProperty("n", fired);
        brief.addProperty("dragonDamage", r.get("dragonDamage").getAsDouble());
        brief.addProperty("playerDamage", r.get("playerDamage").getAsDouble());
        brief.addProperty("expectedHead", Rec.r(c.eHead));
        brief.addProperty("playerDead", p.isDead());
        brief.addProperty("phase", r.get("phase").getAsInt());
        brief.addProperty("count", count);
        brief.addProperty("dragonHp", Rec.r(d.getHealth()));
        brief.addProperty("playerHp", Rec.r(p.getHealth()));
        say(p, "bed", brief);
        nextTick = now + gap;
    }
}
