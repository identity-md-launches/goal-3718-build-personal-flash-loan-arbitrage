#!/usr/bin/env bash
set -eu
exec "${FLASHSCAN_SMOKE_REAL_FORGE:-/usr/local/bin/forge}" "$@" \
  --use test/scratch/episode-005/solc-0.8.30 \
  --out test/scratch/episode-005/out --cache-path test/scratch/episode-005/cache
