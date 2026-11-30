"""Run the Linux OwO CLI as a non-root agent in a WorkBuddy Bench trial."""

from __future__ import annotations

import base64
import json
import shlex
from pathlib import Path
from urllib.parse import urlsplit

from harbor.agents.installed.base import BaseInstalledAgent
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

from workbuddy_bench.agents._agent_user import ensure_agent_user


WORKSPACE = "/workspace"
LOG_NAME = "owo-turn.jsonl"


class OwOAgent(BaseInstalledAgent):
    """Leave task verification to the pinned WorkBuddy Bench verifier."""

    def __init__(
        self,
        logs_dir: Path,
        *args,
        mount_path: str = "/opt/owo",
        connection: dict | None = None,
        token_budget: int | None = None,
        **kwargs,
    ):
        super().__init__(logs_dir, *args, **kwargs)
        self._executable = f"{mount_path.rstrip('/')}/bin/owo-agent"
        self._connection = connection or {}
        self._token_budget = token_budget
        if token_budget is not None and (type(token_budget) is not int or token_budget <= 0):
            raise ValueError("token_budget must be a positive integer")

    @staticmethod
    def name() -> str:
        return "owo-cli"

    def get_version_command(self) -> str:
        return f"{shlex.quote(self._executable)} --version"

    async def install(self, environment: BaseEnvironment) -> None:
        if getattr(environment, "default_user", None) in (None, "", "root", 0, "0"):
            raise RuntimeError("The OwO trial requires a non-root agent user")
        await ensure_agent_user(self, environment)
        await self.exec_as_agent(environment, command=self.get_version_command(), cwd=WORKSPACE)

    def _agent_environment(self) -> dict[str, str]:
        if not self.model_name:
            raise ValueError("A WorkBuddy Bench model route is required")
        if self._connection.get("mode") != "local_proxy":
            raise ValueError("The OwO adapter requires a job-local WorkBuddy Bench model proxy")
        endpoint = str(self._connection.get("proxy_url", "")).rstrip("/")
        url = urlsplit(endpoint)
        if (
            url.scheme not in {"http", "https"}
            or not url.hostname
            or url.username is not None
            or url.query
            or url.fragment
            or url.path not in {"", "/v1"}
        ):
            raise ValueError("Expected a WorkBuddy Bench proxy URL ending in the host or /v1")
        route = self._connection.get("model_route")
        if route != self.model_name:
            raise ValueError("The OwO model and WorkBuddy Bench proxy route must match")
        env = {
            "OPENAI_BASE_URL": endpoint if url.path == "/v1" else f"{endpoint}/v1",
            "OPENAI_MODEL": self.model_name,
            "OPENAI_API_KEY": f"{self.logs_dir.parent.name}::{route}",
            "OWO_CLOUD_ENABLED": "true",
        }
        if self._token_budget is not None:
            env["OWO_USAGE_TOKEN_BUDGET"] = str(self._token_budget)
        return env

    async def run(
        self, instruction: str, environment: BaseEnvironment, context: AgentContext
    ) -> None:
        encoded_prompt = base64.b64encode(self.render_instruction(instruction).encode()).decode()
        exe = shlex.quote(self._executable)
        stop_daemon = f'{exe} daemon stop --data-dir "$data_dir" >>/logs/agent/owo-daemon-stop.log 2>&1 || true'
        command = (
            "set -e; umask 077; "
            'data_dir=$(mktemp -d /tmp/workbuddy-owo.XXXXXXXX); '
            f"trap {shlex.quote(stop_daemon)} EXIT; "
            f"printf '%s' {shlex.quote(encoded_prompt)} | base64 -d > \"$data_dir/instruction\"; "
            f'{exe} --output jsonl --permissions default turn --workspace {WORKSPACE} '
            '--data-dir "$data_dir" --approve-writes --prompt - '
            f'< "$data_dir/instruction" >/logs/agent/{LOG_NAME} 2>/logs/agent/owo-stderr.log'
        )
        result = await environment.exec(command=command, env=self._agent_environment(), cwd=WORKSPACE)
        context.metadata = {**(context.metadata or {}), "owo_exit_code": result.return_code}
        # A candidate may still satisfy the independent verifier.
        if result.return_code not in (0, 2, 4):
            raise RuntimeError(f"OwO CLI exited with status {result.return_code}; see trial agent logs")

    def populate_context_post_run(self, context: AgentContext) -> None:
        path = self.logs_dir / LOG_NAME
        if not path.is_file():
            return
        terminal = None
        with path.open(encoding="utf-8") as handle:
            for line in handle:
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(event, dict) and event.get("type") == "turn_result":
                    terminal = event
        if terminal is None:
            return
        context.metadata = {
            **(context.metadata or {}),
            "owo_completion_status": terminal.get("completion_status"),
        }
        stats = terminal.get("stats")
        if not isinstance(stats, dict):
            return
        calls = stats.get("model_calls")
        if not isinstance(calls, list) or not calls:
            return
        usage = [call.get("usage") if isinstance(call, dict) else None for call in calls]
        if not all(
            isinstance(item, dict)
            and all(type(item.get(name)) is int and item[name] >= 0
                    for name in ("prompt_tokens", "completion_tokens"))
            for item in usage
        ):
            return
        context.n_input_tokens = sum(item["prompt_tokens"] for item in usage)
        context.n_output_tokens = sum(item["completion_tokens"] for item in usage)
