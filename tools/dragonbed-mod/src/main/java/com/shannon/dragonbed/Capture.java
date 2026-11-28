package com.shannon.dragonbed;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import net.minecraft.entity.boss.dragon.EnderDragonEntity;
import net.minecraft.entity.boss.dragon.EnderDragonPart;
import net.minecraft.entity.damage.DamageSource;

/** 竜の部品ごとのダメージの捕まえ口。起爆の間だけ list に貯め、記録が開いていればいつでも書く。 */
public final class Capture {
    public static final String[] PART_NAMES = {"head", "neck", "body", "tail1", "tail2", "tail3", "wing1", "wing2"};
    public static JsonArray list = null;

    public static void begin() { list = new JsonArray(); }

    public static JsonArray end() {
        JsonArray a = list == null ? new JsonArray() : list;
        list = null;
        return a;
    }

    public static int partIndex(EnderDragonEntity d, EnderDragonPart part) {
        EnderDragonPart[] ps = d.getBodyParts();
        for (int i = 0; i < ps.length; i++) if (ps[i] == part) return i;
        return -1;
    }

    public static void onDamagePart(EnderDragonEntity d, EnderDragonPart part, DamageSource source, float amount) {
        try {
            JsonObject o = new JsonObject();
            int i = partIndex(d, part);
            o.addProperty("part", i >= 0 ? PART_NAMES[i] : part.name);
            o.addProperty("amount", Rec.r(amount));
            o.addProperty("src", source.getType().msgId());
            if (list != null) list.add(o);
            if (Rec.on) {
                JsonObject e = new JsonObject();
                e.addProperty("k", "ev");
                e.addProperty("ev", "dragon_damage_part");
                e.addProperty("ns", System.nanoTime());
                if (DragonBedMod.server != null) e.addProperty("tick", DragonBedMod.server.getTicks());
                e.add("d", o);
                Rec.write(e);
            }
        } catch (Throwable t) {
            DragonBedMod.LOGGER.error("onDamagePart", t);
        }
    }
}
