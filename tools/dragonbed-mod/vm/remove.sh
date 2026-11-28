#!/bin/bash
# VM: dragonbed の jar だけ mods から外す（友人の MOD・他の MOD は触らない）。止まっている時だけ。
set -eu
cd ~/minecraft/shannon-home
[ "$(systemctl is-active shannon-home)" = active ] && { echo "STOP: shannon-home が起動中"; exit 2; }
rm -f mods/dragonbed.jar
ls mods
