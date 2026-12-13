# GRMOT web app: the GRMOT core compiled to WebAssembly + the static site, served by nginx.
# The computations run in each visitor's browser; the server only sends files.
#
# Build context = the repository root (the core is in ../src):
#   ./podman_build.sh          (= podman build -f webapp/Dockerfile -t grmot-webapp ..)
#   ./podman_run.sh            (serves it on port 8000)
#
# WebAssembly is the same for every CPU: there is no MARCH here.

# ---- 1. GRMOT -> WebAssembly
ARG RUST_IMAGE=docker.io/library/rust:1-slim
ARG NGINX_IMAGE=docker.io/library/nginx:stable-alpine
FROM ${RUST_IMAGE} AS wasm
RUN rustup target add wasm32-unknown-unknown
WORKDIR /src
# only what the core needs (Cargo.toml, src/) and the WebAssembly layer
COPY Cargo.toml ./
COPY src ./src
COPY webapp/wasm ./webapp/wasm
RUN cd webapp/wasm && cargo build --release --locked --target wasm32-unknown-unknown

# ---- 2. the site
FROM ${NGINX_IMAGE}
COPY webapp/nginx.conf /etc/nginx/conf.d/default.conf
COPY webapp/web /usr/share/nginx/html
COPY --from=wasm /src/webapp/wasm/target/wasm32-unknown-unknown/release/grmot_wasm.wasm /usr/share/nginx/html/grmot.wasm
EXPOSE 80
