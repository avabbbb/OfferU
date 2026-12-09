#!/bin/bash
# 演示版 o.sh：和评测用的 o.sh 一样调 offeru CLI，但指向本工作树和演示临时目录（不碰真实 / 评测数据）。
# 用法: OFFERU_DEMO_DIR=/tmp/offeru-demo-cli bash scripts/demo/o.sh tool <name> '<json>'
# 每次调用记一行到 $OFFERU_DEMO_DIR/calls.log：时间、退出码、耗时、模型模式（mock / handoff / real）。
set -u
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
DIR="$(check_demo_dir "${OFFERU_DEMO_DIR:-$TMP_ROOT/offeru-demo-cli}")" || exit 2
D="$DIR/data"
unset OFFERU_DB_PATH
if [ "${OFFERU_DEMO_LLM:-}" = "mock" ]; then MODE=mock; elif [ -n "${OFFERU_LLM_BASE_URL:-}" ]; then MODE=real; else MODE=handoff; fi
s=$(date +%s%N)
out=$(OFFERU_DATA_DIR="$D" npm --prefix "$DEMO_ROOT/backend-ts" run --silent cli -- --data-dir "$D" --actor hark-demo "$@" 2>"$DIR/err.txt"); rc=$?
e=$(( ($(date +%s%N)-s)/1000000 ))
echo "$(date +%T) rc=$rc ${e}ms mode=$MODE :: $*" | cut -c1-220 >> "$DIR/calls.log"
echo "$out"; grep -v ExperimentalWarning "$DIR/err.txt" | grep -v trace-warnings >&2
exit $rc
