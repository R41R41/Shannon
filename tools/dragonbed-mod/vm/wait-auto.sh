#!/bin/bash
# VM: 自動が終わるまで待つ（上限 <秒>）。終わったら印のファイル ~/dragonbed-tools/auto.done を書く。
cd ~/minecraft/shannon-home
LIM=${1:-1800}
rm -f ~/dragonbed-tools/auto.done
for i in $(seq 1 $((LIM/5))); do
  s=$(timeout 10 python3 -I rcon.py "dragonbed status" 2>/dev/null)
  echo "$s" | grep -q "auto 停止中" && break
  sleep 5
done
echo "$s" | tail -1 > ~/dragonbed-tools/auto.done
cat ~/dragonbed-tools/auto.done
