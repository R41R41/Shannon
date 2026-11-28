package com.shannon.dragonbed;

import net.minecraft.entity.boss.dragon.EnderDragonEntity;
import net.minecraft.entity.boss.dragon.phase.Phase;
import net.minecraft.entity.boss.dragon.phase.PhaseType;
import net.minecraft.server.world.ServerWorld;
import net.minecraft.util.math.BlockPos;
import net.minecraft.util.math.Box;
import net.minecraft.util.math.MathHelper;
import net.minecraft.util.math.Vec3d;
import net.minecraft.world.Heightmap;
import net.minecraft.world.gen.feature.EndPortalFeature;

/**
 * 頭の予測。EnderDragonEntity.tickMovement（1.21.11 のデコンパイル）の動きの式を、サーバーの本物の値から写して N tick 進める。
 * 入力は本物の値だけ：胴の位置・速度・yaw・yawAcceleration・過去の y/yaw の表（frameTracker）・phase の目標点。
 * 近似している所（予測に不確かさが入る所）：
 *  - phase 2（着地接近）の道筋の次の目標点は乱数＋道の節点なので分からない。目標に 10m 以内に入ったら止まり木の目標に切り替える（approx=true）。
 *  - phase 3（着地）→ 座る（phase 6）は、止まり木の目標まで 1m 未満で切り替える。座ると位置は動かない。
 *  - 飛行中の phase 0・1・8 の目標点の更新は、目標を保持する（approx=true の印は付けず、誤差は記録で測る）。
 *  - 地形との衝突は、竜が noClip なので無し。blocks に当たって遅くなる slowedDownByBlock は今の値を保つ。
 */
public final class Sim {
    public static final class Step {
        public double x, y, z; public float yaw; public int phase; public boolean approx;
        public Box head;
        public Vec3d headFeet;
    }

    private static final float DEG = 0.017453292F;

    public static Vec3d perchTarget(ServerWorld w, EnderDragonEntity d) {
        BlockPos o = d.getFightOrigin() != null ? d.getFightOrigin() : BlockPos.ORIGIN;
        return Vec3d.ofBottomCenter(w.getTopPosition(Heightmap.Type.MOTION_BLOCKING_NO_LEAVES, EndPortalFeature.offsetOrigin(o)));
    }

    public static Step[] run(ServerWorld w, EnderDragonEntity d, int n) {
        Step[] out = new Step[n + 1];
        double x = d.getX(), y = d.getY(), z = d.getZ();
        Vec3d v = d.getVelocity();
        double vx = v.x, vy = v.y, vz = v.z;
        float yaw = d.getYaw(), yawAcc = d.yawAcceleration;
        double[] fy = new double[40]; float[] fr = new float[40];
        for (int a = 0; a < 40; a++) { var f = d.frameTracker.getFrame(a); fy[a] = f.y(); fr[a] = f.yRot(); }
        Phase ph = d.getPhaseManager().getCurrent();
        int phase = ph.getType().getTypeId();
        Vec3d target = ph.getPathTarget();
        float maxYAcc = ph.getMaxYAcceleration();
        boolean slowed = d.slowedDownByBlock;
        Vec3d perch = null;
        boolean approx = false;

        // phase 6（座って探す）はプレイヤーの方へ向きを変える。動かす相手は設定のプレイヤー（無ければ竜に一番近い人）
        net.minecraft.entity.player.PlayerEntity target6 = null;
        if (phase == PhaseType.SITTING_SCANNING.getTypeId()) {
            target6 = DragonBedMod.server == null ? null : DragonBedMod.player(DragonBedMod.server);
            if (target6 == null || target6.isDead() || target6.getEntityWorld() != w) target6 = w.getClosestPlayer(x, y, z, 150.0, false);
        }
        out[0] = step(x, y, z, yaw, yawAcc, fy, fr, phase, false);
        Vec3d headNow = out[0].headFeet;
        for (int k = 1; k <= n; k++) {
            // frameTracker.tick(getY(), getYaw())
            for (int a = 39; a > 0; a--) { fy[a] = fy[a - 1]; fr[a] = fr[a - 1]; }
            yaw = MathHelper.wrapDegrees(yaw);
            fy[0] = y; fr[0] = yaw;
            // phase の切り替えの近似
            if (phase == PhaseType.LANDING_APPROACH.getTypeId() && target != null) {
                double dd = target.squaredDistanceTo(x, y, z);
                if (dd < 100.0) {
                    if (perch == null) perch = perchTarget(w, d);
                    target = perch; phase = PhaseType.LANDING.getTypeId(); maxYAcc = 1.5F; approx = true;
                }
            }
            if (phase == PhaseType.LANDING.getTypeId() && target != null && target.squaredDistanceTo(x, y, z) < 1.0) {
                phase = PhaseType.SITTING_SCANNING.getTypeId(); target = null;
            }
            boolean sitting = phase == PhaseType.SITTING_FLAMING.getTypeId() || phase == PhaseType.SITTING_SCANNING.getTypeId()
                || phase == PhaseType.SITTING_ATTACKING.getTypeId() || phase == PhaseType.HOVER.getTypeId();
            if (phase == PhaseType.SITTING_SCANNING.getTypeId() && target6 != null) {
                // SittingScanningPhase#serverTick の向きの式（記録 217 tick で 0 に一致）
                double px = target6.getX(), pz = target6.getZ();
                Vec3d to = new Vec3d(px - x, 0.0, pz - z).normalize();
                Vec3d fw = new Vec3d(MathHelper.sin(yaw * DEG), 0.0, -MathHelper.cos(yaw * DEG)).normalize();
                float cosA = (float) fw.dotProduct(to);
                float g = (float) (Math.acos(cosA) * 57.2957763671875) + 0.5F;
                if (g < 0.0F || g > 10.0F) {
                    double ddx = px - headNow.x, ddz = pz - headNow.z;
                    double hh = MathHelper.clamp(MathHelper.wrapDegrees(180.0 - MathHelper.atan2(ddx, ddz) * 57.2957763671875 - (double) yaw), -100.0, 100.0);
                    yawAcc *= 0.8F;
                    float ii = (float) Math.sqrt(ddx * ddx + ddz * ddz) + 1.0F;
                    float jj = Math.min(ii, 40.0F);
                    yawAcc = yawAcc + (float) hh * (0.7F / ii / jj);
                    yaw = yaw + yawAcc;
                }
            }
            if (target != null && !sitting) {
                double dx = target.x - x, dy = target.y - y, dz = target.z - z;
                double j = dx * dx + dy * dy + dz * dz;
                double l = Math.sqrt(dx * dx + dz * dz);
                if (l > 0.0) dy = MathHelper.clamp(dy / l, (double) (-maxYAcc), (double) maxYAcc);
                vy += dy * 0.01;
                yaw = MathHelper.wrapDegrees(yaw);
                Vec3d tv = new Vec3d(target.x - x, target.y - y, target.z - z).normalize();
                Vec3d fwd = new Vec3d(MathHelper.sin(yaw * DEG), vy, -MathHelper.cos(yaw * DEG)).normalize();
                float m = Math.max(((float) fwd.dotProduct(tv) + 0.5F) / 1.5F, 0.0F);
                if (Math.abs(dx) > 1.0E-5F || Math.abs(dz) > 1.0E-5F) {
                    float nn = MathHelper.clamp(MathHelper.wrapDegrees(180.0F - (float) MathHelper.atan2(dx, dz) * (180.0F / (float) Math.PI) - yaw), -50.0F, 50.0F);
                    yawAcc *= 0.8F;
                    float hv = (float) Math.sqrt(vx * vx + vz * vz) + 1.0F;
                    float yawAccPhase = phase == PhaseType.LANDING.getTypeId() ? landingYawAcc(hv) : stdYawAcc(hv);
                    yawAcc = yawAcc + nn * yawAccPhase;
                    yaw = yaw + yawAcc * 0.1F;
                }
                float nn2 = (float) (2.0 / (j + 1.0));
                float speed = 0.06F * (m * nn2 + (1.0F - nn2));
                // updateVelocity(speed, (0,0,-1)) （yaw はこの時点の値）
                float sn = MathHelper.sin(yaw * DEG), cs = MathHelper.cos(yaw * DEG);
                double ix = 0.0 * cs - (-speed) * sn, iz = (-speed) * cs + 0.0 * sn;
                vx += ix; vz += iz;
                if (slowed) { x += vx * 0.8F; y += vy * 0.8F; z += vz * 0.8F; } else { x += vx; y += vy; z += vz; }
                Vec3d vn = new Vec3d(vx, vy, vz).normalize();
                double p = 0.8 + 0.15 * (vn.dotProduct(fwd) + 1.0) / 2.0;
                vx *= p; vy *= 0.91F; vz *= p;
            }
            out[k] = step(x, y, z, yaw, yawAcc, fy, fr, phase, approx);
            headNow = out[k].headFeet;
        }
        return out;
    }

    // phase ごとの getYawAcceleration。AbstractPhase は 0.7/min(f,40)/f（f=水平速度+1）、LandingPhase は別の式（下）。
    private static float stdYawAcc(float f) { float g = Math.min(f, 40.0F); return 0.7F / g / f; }
    private static float landingYawAcc(float f) { float g = Math.min(f, 40.0F); return g / f; }

    private static Step step(double x, double y, double z, float yaw, float yawAcc, double[] fy, float[] fr, int phase, boolean approx) {
        boolean sitting = phase == PhaseType.SITTING_FLAMING.getTypeId() || phase == PhaseType.SITTING_SCANNING.getTypeId()
            || phase == PhaseType.SITTING_ATTACKING.getTypeId() || phase == PhaseType.HOVER.getTypeId();
        float r = (float) (fy[5] - fy[10]) * 10.0F * (float) (Math.PI / 180.0);
        float s = MathHelper.cos(r), t = MathHelper.sin(r);
        float xx = MathHelper.sin(yaw * DEG - yawAcc * 0.01F);
        float yy = MathHelper.cos(yaw * DEG - yawAcc * 0.01F);
        float zz = sitting ? -1.0F : (float) (fy[5] - fy[0]);
        double hx = x + xx * 6.5F * s, hy = y + zz + t * 6.5F, hz = z + -yy * 6.5F * s;
        Step st = new Step();
        st.x = x; st.y = y; st.z = z; st.yaw = yaw; st.phase = phase; st.approx = approx;
        st.headFeet = new Vec3d(hx, hy, hz);
        st.head = new Box(hx - 0.5, hy, hz - 0.5, hx + 0.5, hy + 1.0, hz + 0.5);
        return st;
    }
}
