#!/bin/bash
# Start a shell in the image. The folder ./workspace (made if missing) is /workspace inside:
# put your scripts there, and the results you write there stay on the host.
set -e

mkdir -p workspace
podman run --replace -it --name grmot_dev -v ./workspace:/workspace:z -w /workspace grmot /bin/bash
