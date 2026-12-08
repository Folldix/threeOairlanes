"""ContainerRunner: abstraction over 'run a command in an isolated container'.

DockerRunner uses the docker SDK through the host Docker socket mounted into the worker.
RISK: access to the Docker socket is root-equivalent on the host. Mitigations: the worker only
ever starts containers from the two configured images with fixed hardening flags
(network_mode=none, cap_drop=ALL, no-new-privileges, CPU/RAM/pids limits), and no user input
reaches the command line (only generated file names). For production prefer rootless Docker or
a socket proxy that only allows create/start/kill/remove/logs.
"""
from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field
from typing import Callable, Protocol

from .config import WorkerSettings, worker_settings


@dataclass(frozen=True)
class ContainerSpec:
    name: str
    image: str
    script: str  # executed with `bash -c`
    workdir: str  # inside the container, under the shared work volume
    timeout_s: float
    cpus: float = 4.0
    memory: str = "8g"
    user: str = "1000:1000"
    network_mode: str = "none"  # never anything else; DockerRunner enforces it
    env: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class ContainerResult:
    exit_code: int
    timed_out: bool = False
    cancelled: bool = False

    @property
    def ok(self) -> bool:
        return self.exit_code == 0 and not self.timed_out and not self.cancelled


class ContainerRunner(Protocol):
    def run(self, spec: ContainerSpec, on_line: Callable[[str], None], should_cancel: Callable[[], bool]) -> ContainerResult: ...
    def stop(self, name: str) -> None: ...


class DockerRunner:
    def __init__(self, cfg: WorkerSettings = worker_settings, client=None) -> None:
        import docker

        self._cfg = cfg
        self._client = client or docker.from_env()

    def stop(self, name: str) -> None:
        try:
            self._client.containers.get(name).kill()
        except Exception:
            pass  # already gone

    def run(self, spec, on_line, should_cancel):
        if spec.network_mode != "none":
            raise ValueError("containers must run with network_mode=none")
        c = self._client.containers.run(
            spec.image,
            entrypoint=["/bin/bash", "-c"],
            command=[spec.script],
            name=spec.name,
            detach=True,
            working_dir=spec.workdir,
            user=spec.user,
            environment=spec.env,
            network_mode="none",
            nano_cpus=int(spec.cpus * 1e9),
            mem_limit=spec.memory,
            memswap_limit=spec.memory,  # no swap
            pids_limit=512,
            cap_drop=["ALL"],
            security_opt=["no-new-privileges"],
            volumes={self._cfg.work_volume: {"bind": self._cfg.work_dir, "mode": "rw"}},
        )
        state = {"timed_out": False, "cancelled": False}
        done = threading.Event()

        def watchdog() -> None:
            deadline = time.monotonic() + spec.timeout_s
            while not done.wait(1.0):
                if should_cancel():
                    state["cancelled"] = True
                elif time.monotonic() > deadline:
                    state["timed_out"] = True
                else:
                    continue
                try:
                    c.kill()
                except Exception:
                    pass
                return

        t = threading.Thread(target=watchdog, daemon=True)
        t.start()
        try:
            buf = ""
            for chunk in c.logs(stream=True, follow=True, stdout=True, stderr=True):
                buf += chunk.decode("utf-8", "replace")
                *lines, buf = buf.split("\n")
                for ln in lines:
                    on_line(ln)
            if buf:
                on_line(buf)
            code = int(c.wait().get("StatusCode", 1))
        finally:
            done.set()
            try:
                c.remove(force=True)
            except Exception:
                pass
        return ContainerResult(exit_code=code, timed_out=state["timed_out"], cancelled=state["cancelled"])
