package com.shannon.dragonbed;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import net.minecraft.entity.data.DataTracker;
import net.minecraft.network.packet.Packet;
import net.minecraft.network.packet.s2c.play.BundleS2CPacket;
import net.minecraft.network.packet.s2c.play.EntityPositionS2CPacket;
import net.minecraft.network.packet.s2c.play.EntityPositionSyncS2CPacket;
import net.minecraft.network.packet.s2c.play.EntityS2CPacket;
import net.minecraft.network.packet.s2c.play.EntitySetHeadYawS2CPacket;
import net.minecraft.network.packet.s2c.play.EntityTrackerUpdateS2CPacket;
import net.minecraft.network.packet.s2c.play.EntityVelocityUpdateS2CPacket;
import net.minecraft.server.network.ServerCommonNetworkHandler;
import net.minecraft.server.network.ServerPlayNetworkHandler;

/**
 * 体（mineflayer）が受け取る「竜の位置・向き・phase」の元の packet を、サーバーの時刻つきで記録する。
 * 体のコードは変えない。mineflayer の変換（位置は絶対/相対、yaw は 1.4 度刻み）は照合の台本で再現する。
 */
public final class PacketTap {
    public static volatile int dragonId = -1;

    public static void onSend(ServerCommonNetworkHandler h, Packet<?> p) {
        if (!Rec.on || dragonId < 0 || !(h instanceof ServerPlayNetworkHandler ph)) return;
        try {
            String who = ph.player.getGameProfile().name();
            String obs = DragonBedMod.cfg.observer;
            if (!"*".equals(obs) && !who.equals(obs)) return;
            if (p instanceof BundleS2CPacket b) {
                for (Packet<?> q : b.getPackets()) tap(who, ph, q);
            } else {
                tap(who, ph, p);
            }
        } catch (Throwable t) {
            DragonBedMod.LOGGER.error("PacketTap", t);
        }
    }

    private static void tap(String who, ServerPlayNetworkHandler ph, Packet<?> p) {
        JsonObject o = new JsonObject();
        if (p instanceof EntityPositionS2CPacket q) {
            if (q.entityId() != dragonId) return;
            o.addProperty("t", "teleport");
            var c = q.change();
            o.add("pos", Rec.arr(c.position().x, c.position().y, c.position().z));
            o.addProperty("yaw", Rec.r(c.yaw()));
            o.addProperty("pitch", Rec.r(c.pitch()));
            o.addProperty("rel", q.relatives().size());
        } else if (p instanceof EntityPositionSyncS2CPacket q) {
            if (q.id() != dragonId) return;
            o.addProperty("t", "sync");
            var c = q.values();
            o.add("pos", Rec.arr(c.position().x, c.position().y, c.position().z));
            o.addProperty("yaw", Rec.r(c.yaw()));
            o.addProperty("pitch", Rec.r(c.pitch()));
        } else if (p instanceof EntityS2CPacket q) {
            var e = q.getEntity(ph.player.getEntityWorld());
            if (e == null || e.getId() != dragonId) return;
            o.addProperty("t", "rel");
            o.addProperty("dx", q.getDeltaX());
            o.addProperty("dy", q.getDeltaY());
            o.addProperty("dz", q.getDeltaZ());
            o.addProperty("posChanged", q.isPositionChanged());
            o.addProperty("hasRot", q.hasRotation());
            if (q.hasRotation()) {
                o.addProperty("yaw", Rec.r(q.getYaw()));
                o.addProperty("pitch", Rec.r(q.getPitch()));
            }
        } else if (p instanceof EntityTrackerUpdateS2CPacket q) {
            if (q.id() != dragonId) return;
            o.addProperty("t", "meta");
            JsonArray a = new JsonArray();
            for (DataTracker.SerializedEntry<?> en : q.trackedValues()) {
                JsonObject x = new JsonObject();
                x.addProperty("i", en.id());
                x.addProperty("v", String.valueOf(en.value()));
                a.add(x);
            }
            o.add("vals", a);
        } else if (p instanceof EntityVelocityUpdateS2CPacket q) {
            if (q.getEntityId() != dragonId) return;
            o.addProperty("t", "vel");
            var v = q.getVelocity();
            o.add("vel", Rec.arr(v.x, v.y, v.z));
        } else if (p instanceof EntitySetHeadYawS2CPacket q) {
            var e = q.getEntity(ph.player.getEntityWorld());
            if (e == null || e.getId() != dragonId) return;
            o.addProperty("t", "headyaw");
            o.addProperty("yaw", Rec.r(q.getHeadYaw()));
        } else {
            return;
        }
        o.addProperty("k", "pkt");
        o.addProperty("to", who);
        o.addProperty("ns", System.nanoTime());
        o.addProperty("tick", DragonBedMod.server.getTicks());
        Rec.write(o);
    }
}
