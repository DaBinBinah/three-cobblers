#!/bin/zsh
# 指挥终端里的反重力(agy)交互窗口。先设 AGY_PROJECT=项目绝对路径。
#   start | status | peek | send 提示词文件 秒数 | watch 秒数 | key 按键 | type 文字 | quota | clear | backup 名称 | diff
# 状态放 ~/.cache/agy-ctl/<项目名>/(不放 /tmp,重启会丢)。send/watch 请用后台方式运行。
export LANG=zh_CN.UTF-8 LC_ALL=zh_CN.UTF-8
P=${AGY_PROJECT:?先设 AGY_PROJECT=项目绝对路径}; P=${P%/}; [[ -d $P ]] || { echo "没有这个目录: $P"; exit 2; }
N=${AGY_SESSION:-agyctl}; D=$HOME/.cache/agy-ctl/${P:t}; mkdir -p $D/backups
BIN=${AGY_BIN:-$HOME/.local/bin/agy}; G=$HOME/.gemini/antigravity-cli; W=$D/w.txt
s(){ /usr/bin/screen -S $N -p 0 -X "$@"; }
alive(){ /usr/bin/screen -ls | grep -q "[.]${N}[[:space:]]"; }
need(){ alive || { echo "SESSION_GONE 没有名为 $N 的窗口,先 start"; exit 3; }; }
snap(){ s hardcopy $W; sleep 0.5; }
screen_text(){ snap; grep -av '^ *$' $W | tail -${1:-20}; }
# 最后一次弹权限框之后还没有"已回应"就输出那一行
pending(){ local L=$(readlink -f $G/cli.log); tail -n 4000 "$L" 2>/dev/null | awk '/Surfacing tool confirmation/{p=$0} /Responding to tool confirmation/{p=""} END{if(p!="")print p}'; }
differ(){ local b=$(cat $D/backup.path 2>/dev/null); [[ -d $b ]] || { echo "还没有备份"; return; }; echo "== 与备份 ${b:t} 的差异"; diff -rq -x node_modules -x .git -x shots -x .DS_Store $b $P; }
last(){ python3 -I - "$1" <<'Y'
import sys,json,glob,os
fs=glob.glob(os.path.expanduser('~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript.jsonl'))
f=max(fs,key=os.path.getmtime); R=[json.loads(l) for l in open(f,errors='replace') if l.strip()]
if sys.argv[1]: w=open(sys.argv[1]).read().strip(); print('提示词已送达:',any(w in str(r.get('content','')) for r in R))
r=R[-1]; print('最后一步:',r.get('type'),r.get('status'),'(不是 PLANNER_RESPONSE 就别当完工,先查权限框和额度)'); print(str(r.get('content',''))[:2500])
Y
}
watch(){ local idle=0 bg=0 ask=0 end=$((SECONDS+$1)) r=WATCH_TIMEOUT
  while (( SECONDS < end )); do
    s hardcopy $W >/dev/null 2>&1 || { r=SESSION_GONE; break; }; sleep 1
    if [[ -n "$(pending)" ]]; then ask=$((ask+1)); (( ask >= 2 )) && { r=PERMISSION_NEEDED; break; }; sleep 2; continue; fi; ask=0
    if grep -aqE "esc to cancel" $W; then idle=0; bg=0
    elif grep -aq "task(s)" $W; then idle=0; bg=$((bg+1)); (( bg >= 160 )) && { r=BG_TASK_STUCK; break; }
    else idle=$((idle+1)); fi
    (( idle >= 6 )) && { r=AGY_STOPPED; break; }; sleep 2
  done
  echo "$r $(date +%H:%M:%S)"
  if [[ $r == PERMISSION_NEEDED ]]; then osascript -e 'display notification "反重力在等确认权限" with title "agy 停住了" sound name "Glass"' >/dev/null 2>&1; pending; screen_text 20; return; fi
  [[ $r == SESSION_GONE ]] || screen_text 6; last "$2"; differ; }
case $1 in
  start) if alive; then print -r -- "#!/bin/zsh
export LANG=zh_CN.UTF-8 LC_ALL=zh_CN.UTF-8
exec /usr/bin/screen -U -d -r $N" > $D/open.command
    else print -l 'startup_message off' 'defutf8 on' 'defscrollback 5000' > $D/screenrc; print -r -- "#!/bin/zsh
export LANG=zh_CN.UTF-8 LC_ALL=zh_CN.UTF-8
cd ${(q)P} && exec /usr/bin/screen -U -c ${(q)D}/screenrc -S $N ${(q)BIN}" > $D/open.command; fi
    chmod +x $D/open.command; [[ -n $AGY_NO_OPEN ]] && echo $D/open.command || open -a Terminal $D/open.command;;
  status) alive && echo "窗口在" || echo "窗口不在"; [[ -n "$(pending)" ]] && { echo "有权限框在等:"; pending; }; alive && { snap; grep -aqE "esc to cancel" $W && echo "正在干活" || echo "空闲"; }; echo "状态目录 $D"; true;;
  peek) need; screen_text ${2:-25};;
  send) need; [[ -s $2 && -n $3 ]] || { echo "用法: send 提示词文件 秒数"; exit 2; }; (( $(wc -l < $2) > 1 )) && { echo "提示词要写成一行(换行会被当成提前发送),长内容写进任务书文件"; exit 2; }
    s readreg p $2; sleep 1; s paste p; sleep 3; s stuff $'\r'; sleep 12; watch $3 $2;;
  watch) need; watch ${2:-3600} "";;
  key) need; case $2 in enter) s stuff $'\r';; esc) s stuff $'\e';; up) s stuff $'\e[A';; down) s stuff $'\e[B';; *) s stuff "$2";; esac; sleep 1; screen_text 20;;
  type) need; s stuff "$2"; sleep 1; screen_text 8;;
  quota) need; s stuff /usage; sleep 1; s stuff $'\r'; sleep 5; screen_text 40 | LC_ALL=C sed -E 's#\[.*\]##' | LC_ALL=C grep -aE '%|Refreshes|Limit'; s stuff $'\e';;
  clear) need; s stuff /clear; sleep 1; s stuff $'\r'; sleep 2; screen_text 8;;
  backup) [[ $2 == [A-Za-z0-9._-]## || -n $2 && $2 != */* ]] || { echo "用法: backup 名称"; exit 2; }; b=$D/backups/$2; [[ -e $b ]] && { echo "已存在,换个名字: $b"; exit 2; }
    mkdir $b && rsync -a --exclude node_modules --exclude .git --exclude shots --exclude .DS_Store $P/ $b/ && echo $b > $D/backup.path && echo "已存 $b";;
  diff) differ;;
  *) sed -n 2,4p $0;;
esac
