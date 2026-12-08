"""ContainerRunner: abstraction over 'run a command in an isolated container'.

DockerRunner uses the docker SDK through the host Docker socket mounted into the worker.
RISK: access to the Docker socket is root-equivalent on the host. Mitigations: the worker only
ever starts containers from the two configured images with fixed hardening flags
(network_mode=none, cap_drop=ALL, no-new-privileges, CPU/RAM/pids limits), and no user input
reaches the command line (only generated file names). For production prefer rootless Docker or
a socket proxy that only allows create/start/kill/remove/logs.
"""
from __future__ import annotations

import logging
import re
import threading
import time
from dataclasses import dataclass, field
from typing import Callable, Protocol

from .config import WorkerSettings, worker_settings

log = logging.getLogger("aerotunnel.runner")

MANAGED_LABEL = "aerotunnel.managed"
RUN_LABEL = "aerotunnel.run_id"
_NAME_RE = re.compile(r"^/?aerotunnel-([0-9a-f-]{36})-")
# HOME/TMPDIR point to tmpfs so tools that drop cache/config files work with a read-only rootfs.
TMPFS = {"/tmp": "rw,noexec,nosuid,size=1g", "/home/sandbox": "rw,noexec,nosuid,size=64m,uid=1000,gid=1000"}
SAFE_ENV = {"HOME": "/home/sandbox", "TMPDIR": "/tmp"}


def watchdog_loop(done: threading.Event, timeout_s: float, should_cancel: Callable[[], bool], kill: Callable[[], None],
                  state: dict, *, interval: float = 1.0, backoff_base: float = 2.0, max_backoff: float = 30.0, clock: Callable[[], float] = time.monotonic) -> None:
    """Kills the container on cancel or timeout. Hardened against the cancel-flag backend (Redis) failing:
    errors in should_cancel() are retried with exponential backoff and NEVER end the thread, and the deadline is
    checked on every tick independently of the cancel poll."""
    deadline = clock() + timeout_s
    failures, next_poll = 0, 0.0
    while not done.wait(interval):
        now = clock()
        if now > deadline:
            state["timed_out"] = True
        elif now >= next_poll:
            try:
                cancelled = bool(should_cancel())
            except Exception as exc:
                failures += 1
                delay = min(backoff_base ** failures, max_backoff)
                next_poll = now + delay
                log.warning("cancel-flag check failed (%d in a row, retry in %.0fs): %s", failures, delay, exc)
                continue
            failures, next_poll = 0, 0.0
            if not cancelled:
                continue
            state["cancelled"] = True
        else:
            continue
        for attempt in range(3):  # kill is retried too: a transient Docker API error must not leave the solver running
            try:
                kill()
                break
            except Exception as exc:
                log.warning("kill failed (attempt %d): %s", attempt + 1, exc)
                if done.wait(min(interval, 1.0)):
                    break
        return


@dataclass(frozen=True)
class ContainerSpec:
    name: str
    run_id: str
    image: str
    script: str  # executed with `bash -c`
    workdir: str  # inside the container, under the shared work volume
    timeout_s: float
    cpus: float = 4.0
    memory: str = "8g"
    user: str = "1000:1000"
    network_mode: str = "none"  # never anything else; DockerRunner enforces it
    env: dict[str, str] = field(default_factory=dict)
    read_only: bool = True  # read-only rootfs; scratch space comes from tmpfs mounts below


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
    def remove_orphans(self, keep_run_ids: set[str]) -> list[str]: ...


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

    def remove_orphans(self, keep_run_ids: set[str]) -> list[str]:
        """Force-remove every aerotunnel-* solver container whose run is not in `keep_run_ids`. Returns names."""
        removed: list[str] = []
        try:
            found = self._client.containers.list(all=True, filters={"name": "aerotunnel-"})
        except Exception as exc:
            log.warning("cannot list containers: %s", exc)
            return removed
        for c in found:
            labels = (c.labels or {}) if hasattr(c, "labels") else {}
            m = _NAME_RE.match(c.name or "")
            rid = labels.get(RUN_LABEL) or (m.group(1) if m else None)
            if rid is None or (labels.get(MANAGED_LABEL) != "1" and not m) or rid in keep_run_ids:
                continue
            try:
                c.remove(force=True)
                removed.append(c.name)
            except Exception as exc:
                log.warning("cannot remove %s: %s", c.name, exc)
        return removed

    def run(self, spec, on_line, should_cancel):
        if spec.network_mode != "none":
            raise ValueError("containers must run with network_mode=none")
        from docker.types import Mount

        # Mount ONLY this run's subdirectory of the shared volume at the same path (needs Docker >= 26 / API 1.45).
        mount = Mount(target=spec.workdir, source=self._cfg.work_volume, type="volume", read_only=False)
        mount["VolumeOptions"] = {"Subpath": spec.run_id}
        c = self._client.containers.run(
            spec.image,
            entrypoint=["/bin/bash", "-c"],
            command=[spec.script],
            name=spec.name,
            detach=True,
            working_dir=spec.workdir,
            user=spec.user,
            environment={**SAFE_ENV, **spec.env},
            labels={MANAGED_LABEL: "1", RUN_LABEL: spec.run_id},
            network_mode="none",
            nano_cpus=int(spec.cpus * 1e9),
            mem_limit=spec.memory,
            memswap_limit=spec.memory,  # no swap
            pids_limit=512,
            cap_drop=["ALL"],
            security_opt=["no-new-privileges"],
            read_only=spec.read_only,
            tmpfs=TMPFS,
            mounts=[mount],
        )
        state = {"timed_out": False, "cancelled": False}
        done = threading.Event()

        t = threading.Thread(target=watchdog_loop, args=(done, spec.timeout_s, should_cancel, c.kill, state), daemon=True)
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
