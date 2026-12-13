#!/bin/bash
# Build the image "grmot-webapp": GRMOT compiled to WebAssembly (in a Rust
# container) + the static site, served by nginx.
#
# The new grmot.wasm is also copied to web/, so that the folder web/ can be put
# on any static host (GitHub Pages, a university web server) as it is.
set -e
cd "$(dirname "$0")/.."            # the repository root is the build context
podman build -f webapp/Dockerfile -t grmot-webapp .
cid=$(podman create grmot-webapp)
podman cp "$cid":/usr/share/nginx/html/grmot.wasm webapp/web/grmot.wasm
podman rm "$cid" > /dev/null
ls -l webapp/web/grmot.wasm
