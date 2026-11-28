#!/bin/bash
# VM: 実験の場を作る。占有の印→jar を足す→起動→End の周りを forceload（仮のプレイヤーの時は fake on）。
# 使い方: bash session-start.sh <jar> [fake]
set -u
JAR=${1:?jar}; MODE=${2:-real}
cd ~/minecraft/shannon-home
AVAIL=$(df -BM / | tail -1 | awk '{print $4}' | tr -d M)
[ "$AVAIL" -lt 10000 ] && { echo "STOP: 空き ${AVAIL}MB（10GB 未満）"; exit 3; }
./in-use.sh on "Claude の dragonbed 実験" "ベッド予測の検証" 3 | tail -1
if [ "$(systemctl is-active shannon-home)" = active ]; then ./stop.sh 2>&1 | tail -1; sleep 20; fi
if [ "$MODE" = fake ]; then
  # 仮のプレイヤーは人数に数えられず、無人だと 60 秒でサーバーが止まる。動作確認の間だけ止まらないようにする（終わったら session-end.sh が戻す）
  [ -f server.properties.before-dragonbed ] || cp -a server.properties server.properties.before-dragonbed
  sed -i "s/^pause-when-empty-seconds=.*/pause-when-empty-seconds=-1/" server.properties
elif [ -f server.properties.before-dragonbed ]; then
  cp -a server.properties.before-dragonbed server.properties; rm -f server.properties.before-dragonbed
fi
mkdir -p ~/dragonbed-tools; cp "$JAR" ~/dragonbed-tools/dragonbed.jar; cp "$JAR" mods/dragonbed.jar
for t in 1 2 3; do ./start.sh 2>&1 | tail -1; sleep 15; [ "$(systemctl is-active shannon-home)" = active ] && break; done
for i in $(seq 1 40); do timeout 5 python3 -I rcon.py list >/dev/null 2>&1 && break; sleep 5; done
sleep 8
timeout 8 python3 -I rcon.py "execute in minecraft:the_end run forceload add -80 -80 80 80" | tail -1
[ "$MODE" = fake ] && timeout 8 python3 -I rcon.py "dragonbed fake on" | tail -1
timeout 8 python3 -I rcon.py "dragonbed status" | tail -1
