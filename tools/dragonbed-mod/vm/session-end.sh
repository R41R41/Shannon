#!/bin/bash
# VM: 実験の場を片付ける。forceload を外す→止める→dragonbed.jar だけ mods から外す→占有の印を消す。友人の MOD・他の MOD は触らない。
cd ~/minecraft/shannon-home
timeout 8 python3 -I rcon.py "execute in minecraft:the_end run forceload remove all" | tail -1
timeout 8 python3 -I rcon.py "dragonbed record stop" | tail -1
./stop.sh 2>&1 | tail -1
rm -f mods/dragonbed.jar
[ -f server.properties.before-dragonbed ] && { cp -a server.properties.before-dragonbed server.properties; rm -f server.properties.before-dragonbed; echo "server.properties を戻した"; }
ls mods
./in-use.sh off | tail -1
