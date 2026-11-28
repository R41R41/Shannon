package com.shannon.dragonbed;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.mojang.brigadier.CommandDispatcher;
import com.mojang.brigadier.arguments.DoubleArgumentType;
import com.mojang.brigadier.arguments.IntegerArgumentType;
import com.mojang.brigadier.arguments.StringArgumentType;
import java.nio.file.Path;
import net.fabricmc.api.ModInitializer;
import net.fabricmc.fabric.api.command.v2.CommandRegistrationCallback;
import net.fabricmc.fabric.api.entity.event.v1.ServerLivingEntityEvents;
import net.fabricmc.fabric.api.event.lifecycle.v1.ServerLifecycleEvents;
import net.fabricmc.fabric.api.event.lifecycle.v1.ServerTickEvents;
import net.fabricmc.loader.api.FabricLoader;
import net.minecraft.entity.Entity;
import net.minecraft.entity.boss.dragon.EnderDragonEntity;
import net.minecraft.entity.boss.dragon.EnderDragonPart;
import net.minecraft.entity.boss.dragon.phase.Phase;
import net.minecraft.entity.boss.dragon.phase.PhaseType;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.command.CommandManager;
import net.minecraft.server.command.ServerCommandSource;
import net.minecraft.server.network.ServerPlayerEntity;
import net.minecraft.server.world.ServerWorld;
import net.minecraft.text.Text;
import net.minecraft.util.math.Box;
import net.minecraft.util.math.Vec3d;
import net.minecraft.world.World;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * dragonbed: エンドラの頭の本物の位置の記録・予測、体の予約に沿ったベッド起爆の代行、リセット、自動の繰り返し。
 * サーバー専用。実験用（終わったら mods から外す）。
 */
public class DragonBedMod implements ModInitializer {
    public static final Logger LOGGER = LoggerFactory.getLogger("dragonbed");
    public static MinecraftServer server;
    public static Path dir;
    public static Cfg cfg = new Cfg();
    private static final int[] HORIZONS = {1, 2, 3, 5, 10, 20};

    public static EnderDragonEntity dragon(MinecraftServer s) {
        ServerWorld end = s.getWorld(World.END);
        if (end == null) return null;
        EnderDragonEntity found = null;
        for (Entity e : end.iterateEntities()) {
            if (e instanceof EnderDragonEntity d) {
                // 死にかけ（体力 0 以下・死の演出中）の古い竜より、生きている竜を優先する
                boolean good = !d.isRemoved() && d.getHealth() > 0 && d.ticksSinceDeath == 0;
                boolean foundGood = found != null && !found.isRemoved() && found.getHealth() > 0 && found.ticksSinceDeath == 0;
                if (found == null || (good && !foundGood) || (!foundGood && !good && !d.isRemoved() && found.isRemoved())) found = d;
            }
        }
        return found;
    }

    /** 動作確認用の仮のプレイヤー（体が入れない時だけ。本物の測りには使わない）。 */
    public static boolean useFake = false;
    public static TestActor fake = null;

    public static ServerPlayerEntity player(MinecraftServer s) {
        if (useFake) return fake;
        return s.getPlayerManager().getPlayer(cfg.player);
    }

    /** 仮のプレイヤーを作り直して End に出す（死んでいても新しく作る）。 */
    public static TestActor spawnFake(MinecraftServer s) {
        ServerWorld end = s.getWorld(World.END);
        if (fake != null && !fake.isRemoved()) fake.discard();
        com.mojang.authlib.GameProfile gp = new com.mojang.authlib.GameProfile(
            java.util.UUID.nameUUIDFromBytes(("dragonbed:" + cfg.player).getBytes()), cfg.player);
        fake = new TestActor(end, gp);
        fake.refreshPositionAndAngles(cfg.standX, 70, cfg.standZ, 0f, 0f);
        end.spawnEntity(fake);
        return fake;
    }

    /** The experiment commands (reset, phase, land, fake, bed, auto ...) change the world or the dragon: only an op, never the body. */
    private static boolean opOnly(ServerCommandSource src) {
        return CommandManager.requirePermissionLevel(CommandManager.MODERATORS_CHECK).test(src);
    }

    private static boolean allowed(ServerCommandSource src) {
        if (CommandManager.requirePermissionLevel(CommandManager.MODERATORS_CHECK).test(src)) return true;
        ServerPlayerEntity p = src.getPlayer();
        return p != null && p.getGameProfile().name().equals(cfg.player);
    }

    private static int reply(com.mojang.brigadier.context.CommandContext<ServerCommandSource> c, String ev, String dJson) {
        String msg = "[dragonbed] {\"ev\":\"" + ev + "\",\"d\":" + dJson + "}";
        c.getSource().sendFeedback(() -> Text.literal(msg), false);
        return 1;
    }

    private static int fb(com.mojang.brigadier.context.CommandContext<ServerCommandSource> c, String msg) {
        c.getSource().sendFeedback(() -> Text.literal(msg), false);
        return 1;
    }

    @Override
    public void onInitialize() {
        dir = FabricLoader.getInstance().getGameDir().resolve("dragonbed");
        cfg = Cfg.load();
        LOGGER.info("dragonbed 起動。記録の置き場 {}", dir);

        ServerLifecycleEvents.SERVER_STARTED.register(s -> server = s);
        ServerLifecycleEvents.SERVER_STOPPING.register(s -> { Auto.stop(s, "server_stopping"); Rec.stop(); });
        CommandRegistrationCallback.EVENT.register((dispatcher, registryAccess, environment) -> register(dispatcher));

        ServerTickEvents.END_SERVER_TICK.register(s -> {
            server = s;
            if (fake != null && !fake.isRemoved()) fake.softTick();
            try { tickRecord(s); } catch (Throwable t) { LOGGER.error("tickRecord", t); }
            if (cfg.keepAlive) { ServerPlayerEntity kp = player(s); if (kp != null && !kp.isDead() && kp.getHealth() < kp.getMaxHealth()) kp.setHealth(kp.getMaxHealth()); }
            Burst.tick(s);
            Auto.tick(s);
        });

        ServerLivingEntityEvents.AFTER_DAMAGE.register((entity, source, baseDamageTaken, damageTaken, blocked) -> {
            if (!Rec.on || !(entity instanceof ServerPlayerEntity p)) return;
            JsonObject o = new JsonObject();
            o.addProperty("player", p.getGameProfile().name());
            o.addProperty("src", source.getType().msgId());
            o.addProperty("base", Rec.r(baseDamageTaken));
            o.addProperty("taken", Rec.r(damageTaken));
            o.addProperty("blocked", blocked);
            o.addProperty("hp", Rec.r(p.getHealth()));
            Rec.event("player_damage", o);
        });
        ServerLivingEntityEvents.AFTER_DEATH.register((entity, source) -> {
            if (!Rec.on) return;
            if (entity instanceof ServerPlayerEntity p) {
                JsonObject o = new JsonObject();
                o.addProperty("player", p.getGameProfile().name());
                o.addProperty("src", source.getType().msgId());
                Rec.event("player_death", o);
            } else if (entity instanceof EnderDragonEntity) {
                Rec.event("dragon_death", "{}");
            }
        });
    }

    private static JsonObject boxJson(Box b) {
        JsonObject o = new JsonObject();
        o.add("b", Rec.arr(b.minX, b.minY, b.minZ, b.maxX, b.maxY, b.maxZ));
        return o;
    }

    private static void tickRecord(MinecraftServer s) {
        EnderDragonEntity d = dragon(s);
        PacketTap.dragonId = d == null || d.isRemoved() ? -1 : d.getId();
        if (d == null || d.isRemoved()) return;
        // 竜を死なせない（体力が下限を切ったら満タンに戻す。DYING になっていたら飛行へ戻す）
        if (cfg.dragonHealFloor > 0 && (d.getHealth() < cfg.dragonHealFloor || d.getPhaseManager().getCurrent().getType() == PhaseType.DYING)) {
            double hp = d.getHealth();
            if (d.getPhaseManager().getCurrent().getType() == PhaseType.DYING) d.getPhaseManager().setPhase(PhaseType.HOLDING_PATTERN);
            d.setHealth(d.getMaxHealth());
            Rec.event("dragon_heal", "{\"from\":" + Rec.r(hp) + "}");
        }
        if (!Rec.on) return;
        ServerWorld w = (ServerWorld) d.getEntityWorld();
        JsonObject o = new JsonObject();
        o.addProperty("k", "t");
        o.addProperty("tick", s.getTicks());
        o.addProperty("ns", System.nanoTime());
        o.addProperty("time", w.getTime());
        JsonObject dj = new JsonObject();
        dj.addProperty("id", d.getId());
        dj.add("pos", Rec.arr(d.getX(), d.getY(), d.getZ()));
        dj.addProperty("yaw", Rec.r(d.getYaw()));
        dj.addProperty("pitch", Rec.r(d.getPitch()));
        dj.addProperty("yRotA", Rec.r(d.yawAcceleration));
        Vec3d v = d.getVelocity();
        dj.add("vel", Rec.arr(v.x, v.y, v.z));
        Phase ph = d.getPhaseManager().getCurrent();
        dj.addProperty("phase", ph.getType().getTypeId());
        Vec3d tg = ph.getPathTarget();
        if (tg != null) dj.add("tgt", Rec.arr(tg.x, tg.y, tg.z));
        dj.addProperty("maxYAcc", Rec.r(ph.getMaxYAcceleration()));
        dj.addProperty("phaseYawAcc", Rec.r(ph.getYawAcceleration()));
        dj.addProperty("hp", Rec.r(d.getHealth()));
        dj.addProperty("slow", d.slowedDownByBlock);
        JsonArray fr = new JsonArray();
        for (int a : new int[]{0, 1, 5, 10, 12, 14, 16}) {
            var f = d.frameTracker.getFrame(a);
            fr.add(Rec.arr(f.y(), f.yRot()));
        }
        dj.add("frames", fr);
        o.add("d", dj);
        JsonArray parts = new JsonArray();
        EnderDragonPart[] ps = d.getBodyParts();
        for (int i = 0; i < ps.length; i++) {
            JsonObject po = new JsonObject();
            po.addProperty("n", Capture.PART_NAMES[i]);
            Vec3d pp = ps[i].getEntityPos();
            po.add("p", Rec.arr(pp.x, pp.y, pp.z));
            Box b = ps[i].getBoundingBox();
            po.add("b", Rec.arr(b.minX, b.minY, b.minZ, b.maxX, b.maxY, b.maxZ));
            parts.add(po);
        }
        o.add("parts", parts);
        // 予測（この tick の終わりの状態から k tick 先の頭）
        Sim.Step[] sim = Sim.run(w, d, cfg.predictMax);
        JsonObject pred = new JsonObject();
        for (int k : HORIZONS) {
            if (k > cfg.predictMax) continue;
            Sim.Step st = sim[k];
            JsonObject po = new JsonObject();
            po.add("p", Rec.arr(st.x, st.y, st.z));
            po.addProperty("yaw", Rec.r(st.yaw));
            po.addProperty("ph", st.phase);
            po.addProperty("ap", st.approx);
            po.add("h", Rec.arr(st.head.minX, st.head.minY, st.head.minZ, st.head.maxX, st.head.maxY, st.head.maxZ));
            pred.add(String.valueOf(k), po);
        }
        o.add("pred", pred);
        ServerPlayerEntity p = player(s);
        if (p != null) {
            JsonObject pj = new JsonObject();
            Vec3d pp = p.getEntityPos();
            pj.add("pos", Rec.arr(pp.x, pp.y, pp.z));
            Vec3d eye = p.getEyePos();
            pj.add("eye", Rec.arr(eye.x, eye.y, eye.z));
            pj.addProperty("hp", Rec.r(p.getHealth()));
            pj.addProperty("dead", p.isDead());
            o.add("pl", pj);
        }
        Rec.write(o);
    }

    private void register(CommandDispatcher<ServerCommandSource> dp) {
        var root = CommandManager.literal("dragonbed").requires(DragonBedMod::allowed);
        root.then(CommandManager.literal("status").executes(c -> {
            MinecraftServer s = c.getSource().getServer();
            EnderDragonEntity d = dragon(s);
            String ds = d == null ? "竜なし" : "竜 hp=" + Rec.r(d.getHealth()) + " phase=" + d.getPhaseManager().getCurrent().getType().getTypeId()
                + " pos=" + Rec.r(d.getX()) + "," + Rec.r(d.getY()) + "," + Rec.r(d.getZ());
            return fb(c, ds + " | 記録=" + (Rec.on ? Rec.file() : "停止") + " | 予約=" + (Burst.active ? "動作中" : "停止") + " | " + Auto.status()
                + " | 地形の写し=" + (Reset.hasSnapshot() ? "あり" : "未メモリ（reset で読む／取る）"));
        }));
        root.then(CommandManager.literal("record").requires(DragonBedMod::opOnly)
            .then(CommandManager.literal("start").executes(c -> { Rec.start(""); return fb(c, "記録開始 " + Rec.file()); })
                .then(CommandManager.argument("tag", StringArgumentType.word()).executes(c -> { Rec.start(StringArgumentType.getString(c, "tag")); return fb(c, "記録開始 " + Rec.file()); })))
            .then(CommandManager.literal("stop").executes(c -> { Rec.stop(); return fb(c, "記録停止"); })));
        root.then(CommandManager.literal("snapshot").requires(DragonBedMod::opOnly).executes(c -> {
            try { return fb(c, Reset.snapshot(c.getSource().getServer())); } catch (Exception e) { return fb(c, "失敗 " + e); }
        }));
        root.then(CommandManager.literal("reset").requires(DragonBedMod::opOnly)
            .executes(c -> fb(c, Reset.reset(c.getSource().getServer(), 0).toString()))
            .then(CommandManager.argument("trial", IntegerArgumentType.integer(0)).executes(c -> fb(c, Reset.reset(c.getSource().getServer(), IntegerArgumentType.getInteger(c, "trial")).toString()))));
        root.then(CommandManager.literal("land").requires(DragonBedMod::opOnly).executes(c -> {
            EnderDragonEntity d = dragon(c.getSource().getServer());
            if (d == null) return fb(c, "竜がいない");
            d.getPhaseManager().setPhase(PhaseType.LANDING_APPROACH);
            return fb(c, "着地接近（phase 2）にした");
        }));
        root.then(CommandManager.literal("phase").requires(DragonBedMod::opOnly).then(CommandManager.argument("id", IntegerArgumentType.integer(0, 10)).executes(c -> {
            EnderDragonEntity d = dragon(c.getSource().getServer());
            if (d == null) return fb(c, "竜がいない");
            d.getPhaseManager().setPhase(PhaseType.getFromId(IntegerArgumentType.getInteger(c, "id")));
            return fb(c, "phase を変えた");
        })));
        root.then(CommandManager.literal("bed").requires(DragonBedMod::opOnly)
            .then(CommandManager.literal("stop").executes(c -> { Burst.stop(c.getSource().getServer(), "stopped"); return fb(c, "予約を止めた"); }))
            .then(CommandManager.argument("count", IntegerArgumentType.integer(1, 20))
                .then(CommandManager.argument("seconds", IntegerArgumentType.integer(1, 600))
                    .executes(c -> bed(c, 25, 19))
                    .then(CommandManager.argument("minDamage", DoubleArgumentType.doubleArg(0))
                        .executes(c -> bed(c, DoubleArgumentType.getDouble(c, "minDamage"), 19))
                        .then(CommandManager.argument("maxSelf", DoubleArgumentType.doubleArg(0))
                            .executes(c -> bed(c, DoubleArgumentType.getDouble(c, "minDamage"), DoubleArgumentType.getDouble(c, "maxSelf"))))))));
        // 本番の口（体 I_am_Shannon と op だけ。allowed）。返事は「[dragonbed] {JSON}」の 1 行。
        root.then(CommandManager.literal("hello").executes(c -> reply(c, "hello", "{\"v\":1}")));
        root.then(CommandManager.literal("reserve")
            .then(CommandManager.argument("count", IntegerArgumentType.integer(1, 20))
                .then(CommandManager.argument("seconds", IntegerArgumentType.integer(1, 900)).executes(c -> {
                    String r = Burst.reserve(c.getSource().getServer(), IntegerArgumentType.getInteger(c, "count"), IntegerArgumentType.getInteger(c, "seconds"));
                    // 受け付けた時の返事は Burst が「reserved」で送る。断る時だけここで返す
                    return r.equals("ok") ? 1 : reply(c, "reserve_refused", "{\"reason\":\"" + r.replace("\"", "'") + "\"}");
                }))));
        root.then(CommandManager.literal("cancel").executes(c -> {
            boolean was = Burst.active;
            Burst.stop(c.getSource().getServer(), "cancelled");
            return was ? 1 : reply(c, "cancel_none", "{}");
        }));
        root.then(CommandManager.literal("auto").requires(DragonBedMod::opOnly)
            .then(CommandManager.literal("stop").executes(c -> { Auto.stop(c.getSource().getServer(), "stopped"); return fb(c, "自動を止めた"); }))
            .then(CommandManager.argument("trials", IntegerArgumentType.integer(1, 1000))
                .then(CommandManager.argument("seconds", IntegerArgumentType.integer(5, 600))
                    .then(CommandManager.argument("count", IntegerArgumentType.integer(1, 20))
                        .executes(c -> auto(c, 25, 19, false))
                        .then(CommandManager.argument("minDamage", DoubleArgumentType.doubleArg(0))
                            .executes(c -> auto(c, DoubleArgumentType.getDouble(c, "minDamage"), 19, false))
                            .then(CommandManager.argument("maxSelf", DoubleArgumentType.doubleArg(0))
                                .executes(c -> auto(c, DoubleArgumentType.getDouble(c, "minDamage"), DoubleArgumentType.getDouble(c, "maxSelf"), false))))))));
        root.then(CommandManager.literal("fake").requires(DragonBedMod::opOnly)
            .then(CommandManager.literal("on").executes(c -> { useFake = true; spawnFake(c.getSource().getServer()); return fb(c, "仮のプレイヤーを使う（動作確認用）"); }))
            .then(CommandManager.literal("off").executes(c -> { useFake = false; if (fake != null && !fake.isRemoved()) fake.discard(); fake = null; return fb(c, "仮のプレイヤーをやめた"); })));
        root.then(CommandManager.literal("config").requires(DragonBedMod::opOnly).then(CommandManager.literal("reload").executes(c -> { cfg = Cfg.load(); return fb(c, "config を読み直した"); })));
        root.then(CommandManager.literal("predict").requires(DragonBedMod::opOnly).executes(c -> {
            MinecraftServer s = c.getSource().getServer();
            EnderDragonEntity d = dragon(s);
            if (d == null) return fb(c, "竜がいない");
            Sim.Step[] sim = Sim.run((ServerWorld) d.getEntityWorld(), d, 20);
            StringBuilder sb = new StringBuilder("頭の足元 now=" + sim[0].headFeet);
            for (int k : HORIZONS) sb.append(" +").append(k).append("=").append(sim[k].headFeet);
            return fb(c, sb.toString());
        }));
        dp.register(root);
    }

    private static int bed(com.mojang.brigadier.context.CommandContext<ServerCommandSource> c, double minDamage, double maxSelf) {
        int cnt = IntegerArgumentType.getInteger(c, "count"), secs = IntegerArgumentType.getInteger(c, "seconds");
        String r = Burst.start(c.getSource().getServer(), cnt, secs, minDamage, maxSelf, "cmd");
        return fb(c, "予約: " + r);
    }

    private static int auto(com.mojang.brigadier.context.CommandContext<ServerCommandSource> c, double minDamage, double maxSelf, boolean natural) {
        String r = Auto.start(c.getSource().getServer(), IntegerArgumentType.getInteger(c, "trials"), IntegerArgumentType.getInteger(c, "seconds"),
            IntegerArgumentType.getInteger(c, "count"), minDamage, maxSelf, natural);
        return fb(c, "自動: " + r);
    }
}
