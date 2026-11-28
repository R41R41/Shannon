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
    private static int count, fired, gap, placeFails, heldTicks, ticksFar, ticksBelow;
    private static long startTick, endTick, nextTick;
    private static double minDmg, maxSelf;
    private static String tag = "";
    private static JsonArray results = new JsonArray();
    private static double dragonHp0, playerHp0;
    private static boolean notified;
    private static double maxHeadRejectedBySelf;

    public static String start(MinecraftServer s, int cnt, int seconds, double minDamage, double maxSelfRaw, String t) {
        if (active) return "すでに予約が動いている";
        ServerPlayerEntity p = DragonBedMod.player(s);
        if (p == null) return "プレイヤーがいない";
        EnderDragonEntity d = DragonBedMod.dragon(s);
        count = cnt; fired = 0; gap = DragonBedMod.cfg.bedGapTicks; placeFails = 0; heldTicks = 0; ticksFar = 0; ticksBelow = 0; maxHeadRejectedBySelf = 0;
        startTick = s.getTicks(); endTick = startTick + seconds * 20L; nextTick = startTick;
        minDmg = minDamage; maxSelf = maxSelfRaw; tag = t == null ? "" : t;
        results = new JsonArray();
        dragonHp0 = d == null ? -1 : d.getHealth(); playerHp0 = p.getHealth();
        active = true;
        JsonObject o = new JsonObject();
        o.addProperty("count", cnt); o.addProperty("seconds", seconds); o.addProperty("minDamage", minDamage);
        o.addProperty("maxSelf", maxSelfRaw); o.addProperty("tag", tag);
        o.addProperty("reach", p.getBlockInteractionRange());
        Rec.event("burst_start", o);
        say(p, "burst_start", o);
        return "ok";
    }

    public static void stop(MinecraftServer s, String reason) { if (active) finish(s, reason); }

    private static void say(ServerPlayerEntity p, String ev, JsonObject o) {
        try {
            JsonObject m = new JsonObject();
            m.addProperty("ev", ev);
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
        o.addProperty("maxHeadRejectedBySelf", Rec.r(maxHeadRejectedBySelf));
        o.addProperty("dragonHp0", Rec.r(dragonHp0));
        o.addProperty("dragonHp1", d == null ? -1 : Rec.r(d.getHealth()));
        o.addProperty("playerHp0", Rec.r(playerHp0));
        o.addProperty("playerHp1", p == null ? -1 : Rec.r(p.getHealth()));
        o.addProperty("playerDead", p == null || p.isDead());
        o.add("results", results);
        Rec.event("burst_end", o);
        say(p, "burst_end", o);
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
                double seen = ExplosionImpl.calculateReceivedDamage(c.c, parts[i]);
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
        fired++;
        results.add(r);
        Rec.event("bed_fired", r);
        JsonObject brief = new JsonObject();
        brief.addProperty("n", fired);
        brief.addProperty("dragonDamage", r.get("dragonDamage").getAsDouble());
        brief.addProperty("playerDamage", r.get("playerDamage").getAsDouble());
        brief.addProperty("expectedHead", Rec.r(c.eHead));
        brief.addProperty("playerDead", p.isDead());
        say(p, "bed", brief);
        nextTick = now + gap;
    }
}
