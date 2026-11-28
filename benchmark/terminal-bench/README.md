# Terminal-Bench

## Overview

Terminal-Bench evaluates AI agents on realistic multi-step shell tasks in
isolated containers (software engineering, ML, security, data science, sysadmin).

Website: https://www.tbench.ai
Harness: https://github.com/harbor-framework/harbor (Terminal-Bench moved from
the old `tb`/`terminal_bench` package to Harbor; `terminal-bench-core==0.1.1`
is no longer the current dataset -- `terminal-bench/terminal-bench@4.1.0` is)

## Bahulam Agent Adapter

`bahulam_agent.py` is a Harbor `BaseInstalledAgent` that installs the
published `@bahulam/code` npm package into the task container and drives it
headlessly:

```
bahulam --headless --verbose --local -m <model> -p <instruction>
```

All model routing goes through the Bahulam Gateway, so unlike most Harbor
agent adapters there's no per-provider credential/base-url resolution --
just `B0_TOKEN` and a model slug.

This replaces the pre-rebrand `kepler_agent.py`, which drove a locally-spawned
"Kepler" SSE backend on a fixed port and targeted the old `tb` CLI's
`BaseAgent` interface (sync `perform_task`, not Harbor's async `run`).

## Setup

```bash
uv venv harbor-env --python 3.13   # must be arm64 on Apple Silicon -- an x86_64
                                    # interpreter fails building harbor's cryptography dep
uv pip install --python harbor-env/bin/python harbor
```

## Run

```bash
export B0_TOKEN=b0_...
HARBOR_VENV=./harbor-env ./run-bahulam-benchmark.sh --model deepseek/deepseek-v4-flash

# Smoke test on one trivial built-in task before a full run:
HARBOR_VENV=./harbor-env ./run-bahulam-benchmark.sh --task-id hello-world --n-tasks 1
```

## Runs

| Date | Config | Model | Harness | Notes |
|---|---|---|---|---|
| 2026-07 | tbench-v0.1.1-flash-10 | deepseek-v4-flash | tb (pre-Harbor, Kepler backend) | Historical, see suites/terminal-bench in bahulam-benchmarks |

## Leaderboard Submission

Must use the dataset version a given leaderboard round pins (e.g.
`terminal-bench/terminal-bench@4.1.0`) with default timeouts. See
https://harborframework.com/docs for current submission instructions.
