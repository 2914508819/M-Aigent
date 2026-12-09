#!/bin/sh
# M-Aigent 一键停止（Linux / macOS / Termux）。
cd "$(dirname "$0")" || exit 1
exec node scripts/launcher.mjs stop
