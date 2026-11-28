#!/bin/bash
# VM: リセットの 1 行。シャノン（または仮のプレイヤー）・竜・飛び道具・止まり木の周りの地形を最初の状態へ。サーバーは起動し直さない（数秒）。
# 使い方: bash ~/dragonbed-tools/reset.sh [試行番号]
cd ~/minecraft/shannon-home && timeout 20 python3 -I rcon.py "dragonbed reset ${1:-0}"
