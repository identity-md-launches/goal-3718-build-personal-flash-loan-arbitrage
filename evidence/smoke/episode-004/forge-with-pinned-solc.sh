#!/usr/bin/env bash
set -eu
exec "${FLASHSCAN_SMOKE_REAL_FORGE:-/usr/local/bin/forge}" "$@" \
  --use test/scratch/solc-0.8.30 --out test/scratch/out --cache-path test/scratch/cache
