#!/bin/bash
# VM: config/dragonbed.json の値を書き換えて読み直す。使い方: bash setcfg.sh key=value ...（value は JSON。文字列は "..."）
cd ~/minecraft/shannon-home
python3 -I - "$@" <<'PY'
import json,sys
p='config/dragonbed.json'
c=json.load(open(p))
for a in sys.argv[1:]:
    k,v=a.split('=',1); c[k]=json.loads(v)
json.dump(c,open(p,'w'),indent=2)
PY
timeout 8 python3 -I rcon.py "dragonbed config reload" | tail -1
