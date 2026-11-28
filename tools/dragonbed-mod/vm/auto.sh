#!/bin/bash
# VM: 自動の繰り返し。リセット→着地→ベッドの予約→記録→リセット を N 回。
# 使い方: bash ~/dragonbed-tools/auto.sh <回数> <1 回の秒数> <ベッドの数> [最小ダメージ=25] [自分の上限=19]
cd ~/minecraft/shannon-home
N=${1:?回数}; S=${2:?秒}; C=${3:?ベッドの数}; MIN=${4:-25}; SELF=${5:-19}
timeout 20 python3 -I rcon.py "dragonbed auto $N $S $C $MIN $SELF"
