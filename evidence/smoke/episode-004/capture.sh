#!/usr/bin/env bash
set -u
label=$1
shift
folder=evidence/smoke/episode-004/logs
started=$(date -u +%FT%T.%3NZ)
{
  printf 'started=%s\ncommand=' "$started"
  printf '%q ' "$@"
  printf '\n'
} > "$folder/$label.meta"
"$@" > "$folder/$label.log" 2>&1
status=$?
printf 'exit=%s\nfinished=%s\n' "$status" "$(date -u +%FT%T.%3NZ)" >> "$folder/$label.meta"
exit "$status"
