#!/bin/sh
# Invoke once per tick. Silence means idle. One JSON line means a claimed task.
set -eu
exec node "$(dirname "$0")/../src/cli.mjs" hook --ensure-running "$@"
