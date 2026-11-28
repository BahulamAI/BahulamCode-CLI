#!/usr/bin/env bash
# Run Terminal-Bench (via Harbor) against the Bahulam Code CLI adapter
# (bahulam_agent.py). Replaces the old tb/kepler_agent.py flow -- Terminal-Bench
# itself moved from the "tb" CLI to Harbor (github.com/harbor-framework/harbor).
#
# Usage:
#   B0_TOKEN=b0_... ./run-bahulam-benchmark.sh --model deepseek/deepseek-v4-flash
#   B0_TOKEN=b0_... ./run-bahulam-benchmark.sh --task-id hello-world --n-tasks 1
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HARBOR_VENV=${HARBOR_VENV:?set HARBOR_VENV to a venv with harbor installed}

MODEL=${MODEL:-deepseek/deepseek-v4-flash}
DATASET=${DATASET:-terminal-bench/terminal-bench@4.1.0}
: "${B0_TOKEN:?B0_TOKEN required}"

cd "$SCRIPT_DIR"
exec "$HARBOR_VENV/bin/harbor" run \
    -d "$DATASET" \
    -a bahulam_agent:BahulamAgent \
    -m "$MODEL" \
    --ae "B0_TOKEN=$B0_TOKEN" \
    "$@"
