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
    /** 実験用：竜の体力がこれ未満になったら満タンに戻す（竜を死なせない）。0 なら何もしない。本番と撮影は 0（27 回目は 40 が残っていて竜が 7 から全快した）。 */
    public double dragonHealFloor = 0;
    /** ベッドの間隔（tick）。竜の無敵時間に合わせて 11。 */
    public int bedGapTicks = 11;
    /** 起爆してよい phase（"" なら全部）。例 "5,6,7"。 */
    public String burstPhases = "";
    /** 実験用：撃つ直前にプレイヤーの体力を満タンにする（死なずに何発も測るため。撃った時の減りは別に測る）。 */
    public boolean healBeforeFire = false;
    /** 実験用：毎 tick プレイヤーの体力を満タンにする（竜の息で死なない）。 */
    public boolean keepAlive = false;
    /** 実験用：座っている間、頭に届く立ち位置へプレイヤーを動かす（本物の体は自分で歩く代わり）。 */
    public boolean autoStand = false;
    public int standSearch = 7;
    /** 本番の予約（/dragonbed reserve）：1 発の最小の見込み（頭への生のダメージ）と、自分への生のダメージの上限。 */
    public double reserveMinDamage = 22, reserveMaxSelf = 19;
    /** 本番の予約で、届かない時に立ち位置を知らせる間隔（tick）と、探す範囲（頭の周り何ブロック）。 */
    public int standReportTicks = 20, reserveStandSearch = 8;
    /** 立ち位置探しに 1 tick で使ってよい時間（ミリ秒）。越えたら次の tick に続きから探す（1 tick は 50 ミリ秒）。 */
    public int standBudgetMs = 20;
    /** 撃つ前に、サーバー側に溜まった本人の速さ（竜の翼の打ち上げ）がこれを越えていたら撃たない。上向き・横向き（ブロック／tick）。地面に立っている時の上向きは約 -0.08。 */
    public double fireMaxStoredUp = 0.25, fireMaxStoredSide = 0.6;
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
