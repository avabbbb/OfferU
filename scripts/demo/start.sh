#!/bin/bash
# 【DEMO】一键启动招聘线索主路径演示：隔离的临时数据目录 + 合成人设「张测试」+ 演示种子 + mock 模型 + 前后端。
#
#   bash scripts/demo/start.sh            启动（已装过就直接复用，幂等；已在跑就只打印地址）
#   bash scripts/demo/start.sh --reset    清空演示目录重新装种子再启动
#   bash scripts/demo/start.sh stop       停掉本脚本起的前后端
#   bash scripts/demo/start.sh status     看是否在跑
#
# 环境变量（可选）：
#   OFFERU_DEMO_DIR    演示目录，默认 ${TMPDIR:-/tmp}/offeru-demo；必须在临时目录下，拒绝真实数据目录
#   OFFERU_DEMO_LEADS  预装的线索，默认 stale,old_only,evidence_gap（主线索 ali_demo 留给现场录入）；all / none
#   DEMO_API_PORT      后端端口，默认 8766（前端默认连 127.0.0.1:8766）
#   DEMO_WEB_PORT      前端端口，默认 7410
#
# 只用 OFFERU_DEMO_LLM=mock 的脚本模型，不调用任何外部模型；不投递、不发信、不部署。
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

CMD="start"; RESET=0
for a in "$@"; do
  case "$a" in
    stop|status|start) CMD="$a" ;;
    --reset) RESET=1 ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "不认识的参数：$a" >&2; exit 2 ;;
  esac
done

DIR="$(check_demo_dir "${OFFERU_DEMO_DIR:-$TMP_ROOT/offeru-demo}")"
DATA="$DIR/data"
API_PORT="${DEMO_API_PORT:-8766}"
WEB_PORT="${DEMO_WEB_PORT:-7410}"
API="http://127.0.0.1:$API_PORT"
WEB="http://127.0.0.1:$WEB_PORT"

alive() { [ -f "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null; }
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
stop_one() {
  local pidfile="$1"
  if alive "$pidfile"; then
    local pid; pid="$(cat "$pidfile")"
    kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done
  fi
  rm -f "$pidfile"
}

if [ "$CMD" = "stop" ]; then
  stop_one "$DIR/api.pid"; stop_one "$DIR/web.pid"
  echo "已停止（演示数据留在 $DIR；要清空用 --reset 重启或直接删掉这个目录）"
  exit 0
fi
if [ "$CMD" = "status" ]; then
  alive "$DIR/api.pid" && echo "后端在跑：$API（pid $(cat "$DIR/api.pid")）" || echo "后端没在跑"
  alive "$DIR/web.pid" && echo "前端在跑：$WEB（pid $(cat "$DIR/web.pid")）" || echo "前端没在跑"
  exit 0
fi

for d in backend-ts frontend; do
  if [ ! -d "$DEMO_ROOT/$d/node_modules" ]; then
    echo "缺依赖：先在 $DEMO_ROOT/$d 下跑 npm ci" >&2; exit 2
  fi
done

if [ "$RESET" = 1 ]; then
  stop_one "$DIR/api.pid"; stop_one "$DIR/web.pid"
  if [ -e "$DATA/.offeru-demo" ] || [ ! -e "$DATA" ]; then rm -rf "$DIR"; else echo "拒绝清空：$DATA 没有演示标记" >&2; exit 2; fi
fi
mkdir -p "$DIR"

# 1) 种子：没装过才装（幂等）
if [ ! -e "$DATA/.offeru-demo" ]; then
  LEADS="${OFFERU_DEMO_LEADS:-stale,old_only,evidence_gap}"
  echo "装入合成人设「张测试」和演示种子（$LEADS）→ $DATA"
  ( cd "$DEMO_ROOT/backend-ts" && env -u OFFERU_DB_PATH OFFERU_DATA_DIR="$DATA" npx tsx scripts/demo-seed.ts --data-dir "$DATA" --leads "$LEADS" ) > "$DIR/seed.json" 2> "$DIR/seed.err" \
    || { cat "$DIR/seed.err" >&2; exit 1; }
else
  echo "演示数据已存在，直接复用：$DATA（要重装加 --reset）"
fi

# 2) 后端：本机 Node/SQLite companion，数据只在演示目录，模型是 mock
if alive "$DIR/api.pid"; then
  echo "后端已在跑（pid $(cat "$DIR/api.pid")）"
else
  if port_busy "$API_PORT"; then echo "拒绝：端口 $API_PORT 被别的进程占着（可能是你真实的 OfferU）。先关掉它，或设 DEMO_API_PORT（前端默认连 8766）" >&2; exit 2; fi
  ( cd "$DEMO_ROOT/backend-ts" && exec setsid env -u OFFERU_DB_PATH OFFERU_DATA_DIR="$DATA" OFFERU_DEMO_LLM=mock OFFERU_TS_PORT="$API_PORT" \
      npx tsx src/server.ts > "$DIR/api.log" 2>&1 ) &
  echo $! > "$DIR/api.pid"
fi
for _ in $(seq 1 60); do
  curl -sf -X POST "$API/api/tools/overview" -H 'content-type: application/json' -d '{}' >/dev/null 2>&1 && break; sleep 0.5
done
curl -sf -X POST "$API/api/tools/overview" -H 'content-type: application/json' -d '{}' >/dev/null || { echo "后端没起来，看 $DIR/api.log" >&2; tail -20 "$DIR/api.log" >&2; exit 1; }
grep -q "$DATA/offeru.db" "$DIR/api.log" || { echo "后端用的不是演示库，已拒绝；看 $DIR/api.log" >&2; stop_one "$DIR/api.pid"; exit 1; }

# 3) 前端：Vite 开发服务器
if alive "$DIR/web.pid"; then
  echo "前端已在跑（pid $(cat "$DIR/web.pid")）"
else
  if port_busy "$WEB_PORT"; then echo "拒绝：端口 $WEB_PORT 被占用，设 DEMO_WEB_PORT 换一个" >&2; exit 2; fi
  ( cd "$DEMO_ROOT/frontend" && exec setsid npx vite --port "$WEB_PORT" --strictPort --host 127.0.0.1 > "$DIR/web.log" 2>&1 ) &
  echo $! > "$DIR/web.pid"
fi
for _ in $(seq 1 60); do curl -sf "$WEB/" >/dev/null 2>&1 && break; sleep 0.5; done
curl -sf "$WEB/" >/dev/null || { echo "前端没起来，看 $DIR/web.log" >&2; tail -20 "$DIR/web.log" >&2; exit 1; }

cat <<MSG

OfferU 演示已就绪（DEMO / 合成数据，模型 = mock：OFFERU_DEMO_LLM=mock，非真实模型）
  工作台：  $WEB/#/jobs
  后端 API：$API
  演示目录：$DIR（库 $DATA/offeru.db；日志 api.log / web.log）
  停止：    bash scripts/demo/start.sh stop      重装：bash scripts/demo/start.sh --reset

现场录入的主线索（岗位 › 添加岗位 → 贴下面整段 → 点开「来源与核验选项（可选）」按下面填写，并把「演示种子」打开）：
MSG
python3 - "$DEMO_ROOT/backend-ts/test/fixtures/demo/recruit-loop.demo-seed.json" <<'PY'
import json, sys
lead = json.load(open(sys.argv[1]))["leads"]["ali_demo"]
print("  来源链接：" + lead["source_url"])
print("  发现时间：" + lead["discovered_at"][:16].replace("T", " "))
print("  核验级别：未核验（unverified）")
print("  JD 文字：\n" + "\n".join("    " + l for l in lead["text"].split("\n")))
PY
