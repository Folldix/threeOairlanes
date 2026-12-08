import os


class WorkerSettings:
    foam_image: str = os.getenv("FOAM_IMAGE", "opencfd/openfoam-default:2406")
    foam_bashrc: str = os.getenv("FOAM_BASHRC", "/usr/lib/openfoam/openfoam2406/etc/bashrc")
    paraview_image: str = os.getenv("PARAVIEW_IMAGE", "aerotunnel/paraview:5.11")
    # Named Docker volume mounted into the worker at work_dir AND into each sibling container.
    work_volume: str = os.getenv("WORK_VOLUME", "aerotunnel_workdata")
    work_dir: str = os.getenv("WORK_DIR", "/work")
    container_cpus: float = float(os.getenv("CONTAINER_CPUS", "4"))
    container_memory: str = os.getenv("CONTAINER_MEMORY", "8g")
    container_user: str = os.getenv("CONTAINER_USER", "1000:1000")
    run_timeout_s: int = int(os.getenv("RUN_TIMEOUT_S", str(30 * 60)))  # whole pipeline, incl. all containers
    max_base_cells: int = int(os.getenv("MAX_BASE_CELLS", "20000000"))
    slice_max_resolution: int = int(os.getenv("SLICE_MAX_RESOLUTION", "512"))
    max_triangles: int = int(os.getenv("MAX_STL_TRIANGLES", "2000000"))
    heartbeat_interval_s: float = float(os.getenv("HEARTBEAT_INTERVAL_S", "20"))
    max_stl_bytes: int = int(os.getenv("MAX_STL_BYTES", str(100 * 1024 * 1024)))


worker_settings = WorkerSettings()
