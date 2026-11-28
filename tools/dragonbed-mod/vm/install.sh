#!/bin/bash
# VM: dragonbed の jar を mods に足す。サーバーは止まっている時だけ。使い方: bash install.sh <jar のパス>
set -eu
JAR=${1:?jar}
cd ~/minecraft/shannon-home
[ "$(systemctl is-active shannon-home)" = active ] && { echo "STOP: shannon-home が起動中。stop.sh で止めてから"; exit 2; }
AVAIL=$(df -BM / | tail -1 | awk '{print $4}' | tr -d M)
[ "$AVAIL" -lt 5000 ] && { echo "STOP: 空き ${AVAIL}MB"; exit 3; }
cp "$JAR" mods/dragonbed.jar
ls mods
echo installed
