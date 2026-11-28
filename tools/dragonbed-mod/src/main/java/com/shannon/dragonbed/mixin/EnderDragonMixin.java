package com.shannon.dragonbed.mixin;

import com.shannon.dragonbed.Capture;
import net.minecraft.entity.boss.dragon.EnderDragonEntity;
import net.minecraft.entity.boss.dragon.EnderDragonPart;
import net.minecraft.entity.damage.DamageSource;
import net.minecraft.server.world.ServerWorld;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

/** 竜がどの部品にどれだけのダメージを受けたかを横から見る（動きは変えない）。 */
@Mixin(EnderDragonEntity.class)
public abstract class EnderDragonMixin {
    @Inject(method = "damagePart", at = @At("HEAD"))
    private void dragonbed$onDamagePart(ServerWorld world, EnderDragonPart part, DamageSource source, float amount, CallbackInfoReturnable<Boolean> cir) {
        Capture.onDamagePart((EnderDragonEntity) (Object) this, part, source, amount);
    }
}
