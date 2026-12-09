#!/bin/sh
# M-Aigent 一键启动（Linux / macOS / Termux）：已运行则直接打开页面。
cd "$(dirname "$0")" || exit 1
exec node scripts/launcher.mjs start
