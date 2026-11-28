package com.shannon.dragonbed;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import java.nio.file.Files;
import java.nio.file.Path;
import net.fabricmc.loader.api.FabricLoader;

/** config/dragonbed.json。無ければ既定値で作る。 */
public final class Cfg {
    /** 実験の対象のプレイヤー（体）。 */
    public String player = "I_am_Shannon";
    /** 竜の動き方を記録する時に、受け取る packet も記録する相手（"*" なら全員）。 */
    public String observer = "I_am_Shannon";
    /** リセットの時にプレイヤーを置く場所（y は止まり木の上面から求める）。止まり木の真ん中が (0,0) 付近。 */
    public double standX = -8.5, standZ = 0.5;
    /** 竜を飛ばし始める場所の半径と高さ。試行ごとに角度を変える。 */
    public double startRadius = 64, startY = 96;
    /** 持ち物。 */
    public int beds = 10, food = 16, endStone = 64;
    public boolean armor = true;
    /** 周りの生き物（エンダーマンなど）をリセットのたびに消す。 */
    public boolean clearMobs = true;
    /** 地形の写しの範囲（止まり木の中心から水平の半径、上と下の高さ）。 */
    public int snapRadius = 16, snapDown = 8, snapUp = 22;
    /** 試行の準備（竜を置いてから着地を起こすまで）と、試行の間の待ち（tick）。 */
    public int settleTicks = 30, cooldownTicks = 30;
    /** 竜の体力がこれ未満になったら満タンに戻す（竜を死なせない）。0 なら何もしない。 */
    public double dragonHealFloor = 40;
    /** ベッドの間隔（tick）。竜の無敵時間に合わせて 11。 */
    public int bedGapTicks = 11;
    /** 頭の予測を何 tick 先まで記録するか。 */
    public int predictMax = 20;

    private static final Gson GSON = new GsonBuilder().setPrettyPrinting().create();

    public static Cfg load() {
        Path p = FabricLoader.getInstance().getConfigDir().resolve("dragonbed.json");
        try {
            if (Files.exists(p)) return GSON.fromJson(Files.readString(p), Cfg.class);
            Cfg c = new Cfg();
            Files.writeString(p, GSON.toJson(c));
            return c;
        } catch (Exception e) {
            DragonBedMod.LOGGER.error("config 読み込み失敗。既定値を使う", e);
            return new Cfg();
        }
    }
}
