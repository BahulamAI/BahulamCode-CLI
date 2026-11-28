"""Harbor integration for the Bahulam Code CLI (@bahulam/code).

Renamed from kepler_agent.py (the pre-rebrand "Kepler" backend adapter, which
drove a locally-spawned SSE backend on a fixed port). This version targets
Harbor (https://github.com/harbor-framework/harbor), the framework that
replaced the old `tb`/`terminal_bench` package used for Terminal-Bench 0.1.x,
and drives the current published CLI directly instead of a backend server:

    harbor run -d terminal-bench/terminal-bench@4.1.0 \
        -a bahulam_agent:BahulamAgent -m deepseek/deepseek-v4-flash \
        --ae B0_TOKEN=$B0_TOKEN

Model routing always goes through the Bahulam Gateway, which is itself a
proxy in front of every provider -- so unlike most Harbor installed-agent
adapters there is no per-provider credential/base-url resolution here. One
token (B0_TOKEN) and one model slug is all any run needs; we deliberately
don't declare a MODEL_CONNECTION spec for that reason.
"""

from __future__ import annotations

import json
import shlex
from typing import override

from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.agents.installed.node_install import nvm_node_install_snippet
from harbor.agents.options import InstalledAgentOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from harbor.models.trial.paths import EnvironmentPaths

# Pinned: has the turn-cap (999, was 50) and tool-schema-dedup fixes
# (local-agent.mjs). Bump this as newer versions are verified to still have
# them -- "latest" on npm has drifted ahead of "beta" before (0.2.6-beta.3 ->
# 0.2.7-beta.0, with the "beta" dist-tag briefly pointing at 0.2.6 instead).
_DEFAULT_CODE_VERSION = "0.2.7-beta.0"
_NODE_MAJOR = 22
_OUTPUT_FILENAME = "bahulam-run.jsonl"
_GATEWAY_URL = "https://gateway.bahulam.ai/v1"
# The CLI's own internal default (600s) is shorter than many Terminal-Bench
# tasks legitimately need -- same class of legacy hardcoded limit as the
# 50-turn cap (fixed earlier via BAHULAM_MAX_TURNS). --timeout overrides it;
# Harbor's own per-task agent_timeout_sec is still the real outer bound, so
# this only needs to be large enough to never be the thing that fires first.
_CLI_TIMEOUT_S = 3000

# nvm installs into $HOME/.nvm; load it so `npm`/`bahulam` resolve in every
# exec call without depending on login-shell rc files Harbor may not source.
_LOAD_NVM = 'export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && \\. "$NVM_DIR/nvm.sh" >/dev/null'


class BahulamAgentOptions(InstalledAgentOptions):
    pass


class BahulamAgent(BaseInstalledAgent):
    """Runs `bahulam --headless --local` non-interactively in a Harbor task container.

    Requires B0_TOKEN on the host (or passed with `--ae B0_TOKEN=...`); there
    is no other credential to resolve since every model routes through the
    same gateway.
    """

    capabilities = AgentCapabilities()
    options_model = BahulamAgentOptions
    options: BahulamAgentOptions

    @staticmethod
    @override
    def name() -> str:
        return "bahulam"

    @override
    def get_version_command(self) -> str | None:
        return f"{_LOAD_NVM}; bahulam --version"

    @override
    def parse_version(self, stdout: str) -> str:
        return stdout.strip().splitlines()[-1].strip() if stdout.strip() else ""

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        await self.ensure_system_dependencies(environment, ("curl", "ca_certificates"))
        version_spec = f"@{self._version}" if self._version else f"@{_DEFAULT_CODE_VERSION}"
        await self.exec_as_agent(
            environment,
            command=(
                "set -euo pipefail; "
                f"{nvm_node_install_snippet(_NODE_MAJOR)} && "
                f"npm install -g @bahulam/code{version_spec} && "
                "bahulam --version"
            ),
        )

    @override
    @with_prompt_template
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        token = self._get_env("B0_TOKEN", "BAHULAM_TOKEN")
        if not token:
            raise ValueError(
                "Bahulam requires B0_TOKEN. Pass it with "
                "`harbor run ... --ae B0_TOKEN=$B0_TOKEN`."
            )
        if not self.model_name:
            raise ValueError("Bahulam requires a model, e.g. -m deepseek/deepseek-v4-flash")

        output_path = (EnvironmentPaths.agent_dir / _OUTPUT_FILENAME).as_posix()
        env = {
            "B0_TOKEN": token,
            "BAHULAM_GATEWAY_URL": self._base_url or _GATEWAY_URL,
            "LLM_GATEWAY": "BahulamGateway",
            "BAHULAM_RUNTIME_MODE": "bundled",
        }
        command = (
            f"{_LOAD_NVM}; "
            "set -o pipefail; "
            "bahulam --headless --verbose --local "
            f"--timeout {_CLI_TIMEOUT_S} "
            f"-m {shlex.quote(self.model_name)} "
            f"-p {shlex.quote(instruction)} "
            # /dev/null on stdin: bahulam must never block on a TTY prompt.
            f"2>&1 </dev/null | stdbuf -oL tee {output_path}; "
            "bahulam_status=$?; "
            f"[ -s {output_path} ] || {{ echo 'bahulam produced no output' >&2; exit 1; }}; "
            "exit $bahulam_status"
        )
        await self.exec_as_agent(environment, command=command, env=env)

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        """Parse the --headless NDJSON stream's `complete` event for tokens/cost.

        Same event shape as the local and Railway pipelines
        (scripts/model-comparison/*): the last `type: "complete"` line carries
        `usage.input_tokens` / `usage.output_tokens` / `cost_usd`, when the
        provider reported them -- some providers return an empty usage object,
        in which case these stay unset rather than being guessed at.
        """
        run_path = self.logs_dir / _OUTPUT_FILENAME
        if not run_path.is_file():
            return
        complete_event: dict | None = None
        for line in run_path.read_text(errors="replace").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(event, dict) and event.get("type") == "complete":
                complete_event = event
        if complete_event is None:
            return
        usage = complete_event.get("usage") or {}
        if (value := usage.get("input_tokens")) is not None:
            context.n_input_tokens = int(value)
        if (value := usage.get("output_tokens")) is not None:
            context.n_output_tokens = int(value)
        if (cost := complete_event.get("cost_usd")) is not None:
            context.cost_usd = float(cost)
