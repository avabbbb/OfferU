#!/bin/bash
# 演示闭环共用：定位工作树、校验演示数据目录（只允许临时目录，拒绝真实数据目录）。被 start.sh / o.sh / cli-trace.mjs 使用。
DEMO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP_ROOT="$(cd "${TMPDIR:-/tmp}" && pwd -P)"

# check_demo_dir <dir>：通过时把规范化路径写到 stdout，否则报错退出。
check_demo_dir() {
  local raw="$1"
  if [ -z "$raw" ]; then echo "拒绝：没给演示数据目录" >&2; return 1; fi
  case "$raw" in /*) ;; *) raw="$PWD/$raw" ;; esac
  local dir
  dir="$(python3 -c 'import os,sys; print(os.path.normpath(sys.argv[1]))' "$raw")"
  case "$dir" in
    *offeru-user*|*offeru-eval-data*) echo "拒绝：$dir 看起来是真实 / 评测用户数据目录" >&2; return 1 ;;
  esac
  case "$dir/" in
    "$TMP_ROOT"/?*|/tmp/?*) ;;
    *) echo "拒绝：$dir 不在临时目录（$TMP_ROOT$([ "$TMP_ROOT" = /tmp ] || echo " 或 /tmp")）下面" >&2; return 1 ;;
  esac
  if [ -e "$dir" ] && [ -n "$(ls -A "$dir" 2>/dev/null)" ] && [ ! -e "$dir/.offeru-demo" ] && [ ! -e "$dir/data/.offeru-demo" ]; then
    echo "拒绝：$dir 不是空目录，也没有演示标记 .offeru-demo" >&2; return 1
  fi
  echo "$dir"
}
