package com.shannon.dragonbed.mixin;

import com.shannon.dragonbed.PacketTap;
import io.netty.channel.ChannelFutureListener;
import net.minecraft.network.packet.Packet;
import net.minecraft.server.network.ServerCommonNetworkHandler;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/** 体（観測するプレイヤー）に送る、竜に関する packet を横から記録する。 */
@Mixin(ServerCommonNetworkHandler.class)
public abstract class PacketMixin {
    @Inject(method = "send", at = @At("HEAD"))
    private void dragonbed$onSend(Packet<?> packet, ChannelFutureListener listener, CallbackInfo ci) {
        PacketTap.onSend((ServerCommonNetworkHandler) (Object) this, packet);
    }
}
