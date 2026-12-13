#!/bin/bash
# Build the image "grmot" from the Dockerfile (Rocky Linux 9). Run it from this folder.
set -e

# The CPU the code is compiled for:
#   ivybridge   the server (Xeon E5 v2: AVX, no AVX2)
#   znver4      AMD EPYC 9004 (Zen 4, e.g. EPYC 9654P: AVX-512)
#   x86-64-v3   newer CPUs (AVX2), e.g. the laptop
#   x86-64-v2   runs on every x86 CPU of the last 15 years (a little slower)
# Build on each machine with its own MARCH: an image for znver4 does not run on the Xeon E5 v2.
MARCH=znver4

# The tests run while the image is built, if this machine can run code built for MARCH
# (otherwise they are skipped with a message). RUN_TESTS=0 skips them always.
RUN_TESTS=1

podman rmi localhost/grmot || true
podman build --build-arg MARCH=$MARCH --build-arg RUN_TESTS=$RUN_TESTS -t grmot .
