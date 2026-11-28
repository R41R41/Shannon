package com.shannon.dragonbed;

import com.mojang.authlib.GameProfile;
import net.fabricmc.fabric.api.entity.FakePlayer;
import net.minecraft.entity.damage.DamageSource;
import net.minecraft.server.world.ServerWorld;

/**
 * 動作確認用の仮のプレイヤー（接続なし）。本物の体（I_am_Shannon）が入れない時に、リセット→起爆→記録の流れを試すためだけに使う。
 * FakePlayer は無敵なので、ダメージを受けるように作り直している。tick は動かさない（重力・自然回復なし。立ち位置は動かない）。
 */
public final class TestActor extends FakePlayer {
    public TestActor(ServerWorld world, GameProfile profile) { super(world, profile); }

    @Override
    public boolean isInvulnerableTo(ServerWorld world, DamageSource source) { return false; }

    /** 無敵時間（本物のプレイヤーは tick で減る）を代わりに減らす。 */
    public void softTick() {
        if (timeUntilRegen > 0) timeUntilRegen--;
        if (hurtTime > 0) hurtTime--;
    }
}
