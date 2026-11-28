package com.shannon.dragonbed;

import com.google.gson.JsonObject;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.zip.GZIPInputStream;
import java.util.zip.GZIPOutputStream;
import net.minecraft.block.Block;
import net.minecraft.block.BlockState;
import net.minecraft.block.Blocks;
import net.minecraft.entity.Entity;
import net.minecraft.entity.EntityType;
import net.minecraft.entity.EquipmentSlot;
import net.minecraft.entity.LivingEntity;
import net.minecraft.entity.SpawnReason;
import net.minecraft.entity.boss.dragon.EnderDragonEntity;
import net.minecraft.entity.boss.dragon.EnderDragonFight;
import net.minecraft.entity.boss.dragon.phase.PhaseType;
import net.minecraft.entity.projectile.DragonFireballEntity;
import net.minecraft.entity.AreaEffectCloudEntity;
import net.minecraft.entity.ItemEntity;
import net.minecraft.entity.player.PlayerEntity;
import net.minecraft.item.ItemStack;
import net.minecraft.item.Items;
import net.minecraft.nbt.NbtCompound;
import net.minecraft.nbt.NbtHelper;
import net.minecraft.nbt.StringNbtReader;
import net.minecraft.registry.Registries;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.network.ServerPlayerEntity;
import net.minecraft.server.world.ServerWorld;
import net.minecraft.util.math.BlockPos;
import net.minecraft.util.math.Vec3d;
import net.minecraft.world.GameMode;
import net.minecraft.world.Heightmap;
import net.minecraft.world.World;
import net.minecraft.world.gen.feature.EndPortalFeature;

/** リセット（プレイヤー・竜・飛び道具・止まり木の周りの地形を最初の状態へ戻す）と、地形の写し。サーバーは起動し直さない。 */
public final class Reset {
    // 地形の写し
    private static int ox, oy, oz, w, h, l;
    private static List<BlockState> palette;
    private static short[] cells;

    private static Path snapPath() { return DragonBedMod.dir.resolve("terrain.snap"); }

    public static boolean hasSnapshot() { return cells != null; }

    public static BlockPos perchTop(ServerWorld end, EnderDragonEntity d) {
        BlockPos o = d != null && d.getFightOrigin() != null ? d.getFightOrigin() : BlockPos.ORIGIN;
        return end.getTopPosition(Heightmap.Type.MOTION_BLOCKING_NO_LEAVES, EndPortalFeature.offsetOrigin(o));
    }

    /** 今の地形を写す（爆発で壊れる前の状態のときに呼ぶ）。 */
    public static String snapshot(MinecraftServer s) throws IOException {
        ServerWorld end = s.getWorld(World.END);
        BlockPos top = perchTop(end, DragonBedMod.dragon(s));
        int R = DragonBedMod.cfg.snapRadius;
        ox = top.getX() - R; oz = top.getZ() - R; oy = top.getY() - DragonBedMod.cfg.snapDown;
        w = 2 * R + 1; l = 2 * R + 1; h = DragonBedMod.cfg.snapDown + DragonBedMod.cfg.snapUp + 1;
        palette = new ArrayList<>();
        Map<BlockState, Short> idx = new HashMap<>();
        cells = new short[w * h * l];
        BlockPos.Mutable m = new BlockPos.Mutable();
        for (int y = 0; y < h; y++) for (int z = 0; z < l; z++) for (int x = 0; x < w; x++) {
            BlockState st = end.getBlockState(m.set(ox + x, oy + y, oz + z));
            Short i = idx.get(st);
            if (i == null) { i = (short) palette.size(); palette.add(st); idx.put(st, i); }
            cells[(y * l + z) * w + x] = i;
        }
        Files.createDirectories(DragonBedMod.dir);
        try (DataOutputStream o = new DataOutputStream(new GZIPOutputStream(Files.newOutputStream(snapPath())))) {
            o.writeInt(ox); o.writeInt(oy); o.writeInt(oz); o.writeInt(w); o.writeInt(h); o.writeInt(l);
            o.writeInt(palette.size());
            for (BlockState st : palette) o.writeUTF(NbtHelper.fromBlockState(st).toString());
            for (short c : cells) o.writeShort(c);
        }
        String msg = "snapshot " + w + "x" + h + "x" + l + " palette=" + palette.size() + " origin=" + ox + "," + oy + "," + oz;
        Rec.event("snapshot", "{\"msg\":\"" + msg + "\"}");
        return msg;
    }

    private static boolean loadSnapshot(MinecraftServer s) {
        if (cells != null) return true;
        Path p = snapPath();
        if (!Files.exists(p)) return false;
        try (DataInputStream in = new DataInputStream(new GZIPInputStream(Files.newInputStream(p)))) {
            ox = in.readInt(); oy = in.readInt(); oz = in.readInt(); w = in.readInt(); h = in.readInt(); l = in.readInt();
            int n = in.readInt();
            palette = new ArrayList<>();
            for (int i = 0; i < n; i++) {
                NbtCompound c = StringNbtReader.readCompound(in.readUTF());
                palette.add(NbtHelper.toBlockState(Registries.BLOCK, c));
            }
            cells = new short[w * h * l];
            for (int i = 0; i < cells.length; i++) cells[i] = in.readShort();
            return true;
        } catch (Exception e) {
            DragonBedMod.LOGGER.error("地形の写しを読めない", e);
            cells = null;
            return false;
        }
    }

    private static int restoreTerrain(MinecraftServer s) {
        ServerWorld end = s.getWorld(World.END);
        if (!loadSnapshot(s)) return -1;
        int changed = 0;
        BlockPos.Mutable m = new BlockPos.Mutable();
        for (int y = 0; y < h; y++) for (int z = 0; z < l; z++) for (int x = 0; x < w; x++) {
            BlockState want = palette.get(cells[(y * l + z) * w + x]);
            m.set(ox + x, oy + y, oz + z);
            BlockState have = end.getBlockState(m);
            if (have != want) {
                end.setBlockState(m, want, Block.NOTIFY_LISTENERS | Block.FORCE_STATE);
                changed++;
            }
        }
        return changed;
    }

    private static boolean isFlyingLeftover(Entity e) {
        return e instanceof ItemEntity || e instanceof AreaEffectCloudEntity || e instanceof DragonFireballEntity
            || e instanceof net.minecraft.entity.projectile.PersistentProjectileEntity;
    }

    /**
     * リセット本体。何が起きたかを JSON で返す。
     * trial: 試行の番号（竜の開始位置の角度を変えるのに使う）
     */
    public static JsonObject reset(MinecraftServer s, int trial) {
        JsonObject out = new JsonObject();
        long t0 = System.nanoTime();
        ServerWorld end = s.getWorld(World.END);
        Cfg c = DragonBedMod.cfg;

        // 1) 飛び道具・落ちた物・周りの生き物を消す
        List<Entity> kill = new ArrayList<>();
        BlockPos top0 = perchTop(end, DragonBedMod.dragon(s));
        for (Entity e : end.iterateEntities()) {
            if (isFlyingLeftover(e)) kill.add(e);
            else if (c.clearMobs && e instanceof LivingEntity && !(e instanceof PlayerEntity) && !(e instanceof EnderDragonEntity)
                && Math.abs(e.getX() - top0.getX()) < 96 && Math.abs(e.getZ() - top0.getZ()) < 96) kill.add(e);
        }
        for (Entity e : kill) e.discard();
        out.addProperty("discarded", kill.size());

        // 2) 地形（初回は今の状態を写す。写しが無い時は「今が最初の状態」と見なす）
        int changed;
        if (!hasSnapshot() && !loadSnapshot(s)) {
            try { snapshot(s); } catch (IOException e) { DragonBedMod.LOGGER.error("snapshot", e); }
            changed = 0;
            out.addProperty("snapshotTaken", true);
        } else changed = restoreTerrain(s);
        out.addProperty("terrainRestored", changed);

        // 3) 竜（死の演出中の古い竜は消す）
        java.util.List<EnderDragonEntity> oldDragons = new ArrayList<>();
        for (Entity e : end.iterateEntities()) if (e instanceof EnderDragonEntity od && (od.getHealth() <= 0 || od.ticksSinceDeath > 0)) oldDragons.add(od);
        for (EnderDragonEntity od : oldDragons) od.discard();
        EnderDragonEntity d = DragonBedMod.dragon(s);
        boolean respawned = false;
        if (d == null || d.isRemoved() || d.getHealth() <= 0 || d.ticksSinceDeath > 0) {
            d = respawnDragon(end);
            respawned = d != null;
        }
        out.addProperty("dragonRespawned", respawned);
        if (d != null) {
            BlockPos top = perchTop(end, d);
            double ang = trial * 2.399963;
            double dx = Math.cos(ang) * c.startRadius, dz = Math.sin(ang) * c.startRadius;
            double x = top.getX() + dx, z = top.getZ() + dz, y = c.startY;
            // 頭が中心を向く向き（頭は (sin yaw, -cos yaw) の向きに伸びる）
            float yaw = (float) Math.toDegrees(Math.atan2(-dx, dz));
            d.ticksSinceDeath = 0;
            d.setHealth(d.getMaxHealth());
            d.getPhaseManager().setPhase(PhaseType.HOLDING_PATTERN);
            d.refreshPositionAndAngles(x, y, z, yaw, 0f);
            d.setVelocity(Vec3d.ZERO);
            d.yawAcceleration = 0f;
            d.slowedDownByBlock = false;
            for (int i = 0; i < 64; i++) d.frameTracker.tick(y, yaw);
            out.add("dragonStart", Rec.arr(x, y, z));
            out.addProperty("dragonHp", d.getHealth());
        }

        // 4) プレイヤー
        ServerPlayerEntity p = DragonBedMod.useFake ? DragonBedMod.spawnFake(s) : DragonBedMod.player(s);
        if (p == null) {
            out.addProperty("player", "offline");
        } else {
            if (!DragonBedMod.useFake && (p.isDead() || p.getHealth() <= 0)) {
                p = s.getPlayerManager().respawnPlayer(p, false, Entity.RemovalReason.KILLED);
                out.addProperty("playerRespawned", true);
            }
            BlockPos top = perchTop(end, d);
            BlockPos stand = end.getTopPosition(Heightmap.Type.MOTION_BLOCKING_NO_LEAVES, new BlockPos((int) Math.floor(c.standX), 0, (int) Math.floor(c.standZ)));
            // 立ち位置から止まり木の真ん中を見る
            double lx = top.getX() + 0.5 - c.standX, lz = top.getZ() + 0.5 - c.standZ;
            float pyaw = (float) Math.toDegrees(Math.atan2(-lx, lz));
            p.changeGameMode(GameMode.SURVIVAL);
            p.clearStatusEffects();
            p.extinguish();
            p.setFireTicks(0);
            p.setHealth(p.getMaxHealth());
            p.getHungerManager().setFoodLevel(20);
            p.getHungerManager().setSaturationLevel(20f);
            p.setVelocity(Vec3d.ZERO);
            if (DragonBedMod.useFake) p.refreshPositionAndAngles(c.standX, stand.getY(), c.standZ, pyaw, 0f);
            else p.teleport(end, c.standX, stand.getY(), c.standZ, Set.of(), pyaw, 0f, true);
            giveKit(p);
            out.add("playerPos", Rec.arr(c.standX, stand.getY(), c.standZ));
        }
        out.addProperty("ms", Rec.r((System.nanoTime() - t0) / 1e6));
        Rec.event("reset", out);
        return out;
    }

    private static void giveKit(ServerPlayerEntity p) {
        Cfg c = DragonBedMod.cfg;
        var inv = p.getInventory();
        inv.clear();
        inv.setStack(0, new ItemStack(Items.WHITE_BED, c.beds));
        inv.setStack(1, new ItemStack(Items.COOKED_BEEF, c.food));
        inv.setStack(2, new ItemStack(Items.END_STONE, c.endStone));
        if (c.armor) {
            p.equipStack(EquipmentSlot.HEAD, new ItemStack(Items.IRON_HELMET));
            p.equipStack(EquipmentSlot.CHEST, new ItemStack(Items.IRON_CHESTPLATE));
            p.equipStack(EquipmentSlot.LEGS, new ItemStack(Items.IRON_LEGGINGS));
            p.equipStack(EquipmentSlot.FEET, new ItemStack(Items.IRON_BOOTS));
        }
        p.playerScreenHandler.sendContentUpdates();
    }

    /** 竜が死んで消えた時の作り直し（EnderDragonFight#createDragon と同じ手順。試せていない・最後の手段）。 */
    private static EnderDragonEntity respawnDragon(ServerWorld end) {
        try {
            EnderDragonFight f = end.getEnderDragonFight();
            if (f == null) return null;
            EnderDragonEntity d = EntityType.ENDER_DRAGON.create(end, SpawnReason.EVENT);
            if (d == null) return null;
            BlockPos origin = BlockPos.ORIGIN;
            d.setFight(f);
            d.setFightOrigin(origin);
            d.getPhaseManager().setPhase(PhaseType.HOLDING_PATTERN);
            d.refreshPositionAndAngles(origin.getX(), 128, origin.getZ(), 0f, 0f);
            end.spawnEntity(d);
            f.updateFight(d);
            return d;
        } catch (Throwable t) {
            DragonBedMod.LOGGER.error("竜の作り直しに失敗", t);
            return null;
        }
    }
}
