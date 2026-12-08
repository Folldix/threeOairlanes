# ParaView image used ONLY for post-processing (pvpython), always started with network_mode=none.
# Build: docker build -t aerotunnel/paraview:5.11 -f server/worker/paraview.Dockerfile server/worker
FROM ubuntu:24.04
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends paraview python3-paraview python3-numpy \
 && rm -rf /var/lib/apt/lists/*
# Headless rendering is not needed: the script only uses data filters (no OpenGL).
ENV PYTHONUNBUFFERED=1
USER 1000:1000
CMD ["pvpython", "--version"]
