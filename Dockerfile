# GRMOT in a container (Rust core, parallel with Rayon), Rocky Linux 9.
#
#   ./podman_build.sh        build the image "grmot" (set MARCH at the top of that script)
#   ./podman_run.sh          start a shell in it; ./workspace on the host is /workspace inside
#
# Inside the container the package is in /grmot (examples, tests) and is installed,
# so "import grmot" works everywhere. Run e.g.
#   python /grmot/examples/bouchon_1979.py
# from /workspace: the results (figures, .npz files) are written there, so you find them in
# ./workspace on the host.

FROM docker.io/rockylinux/rockylinux:9

RUN dnf install -y epel-release dnf-plugins-core && \
    crb enable && \
    dnf update -y

RUN dnf install -y gcc gcc-c++ make git which curl-minimal \
                   python3.12 python3.12-pip python3.12-devel && \
    dnf clean all

# python / pip = 3.12
RUN ln -sf /usr/bin/python3.12 /usr/local/bin/python3 && \
    ln -sf /usr/bin/python3.12 /usr/local/bin/python && \
    ln -sf /usr/bin/pip3.12 /usr/local/bin/pip3 && \
    ln -sf /usr/bin/pip3.12 /usr/local/bin/pip && \
    python3 --version

# ---- Rust (fixed version, so that every image is built with the same compiler)
ARG RUST_VERSION=1.97.0
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo
ENV PATH="/opt/cargo/bin:${PATH}"
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | \
    sh -s -- -y --profile minimal --default-toolchain ${RUST_VERSION} --no-modify-path && \
    rustc --version

# The CPU the code is compiled for (podman_build.sh passes it):
#   ivybridge (Xeon E5 v2, no AVX2)   znver4 (AMD EPYC 9004)   x86-64-v3 (newer CPUs)   x86-64-v2 (runs everywhere)
ARG MARCH=x86-64-v2
ENV RUSTFLAGS="-C target-cpu=${MARCH}"
# With an explicit target, cargo applies RUSTFLAGS only to GRMOT itself and not to the small
# helper programs (build scripts, macros) that it compiles and RUNS during the build. Without
# it they would also be built for MARCH and stop with "Illegal instruction" (SIGILL) when this
# machine is older than MARCH (e.g. znver4 built on the Xeon E5 v2 or on an Intel laptop).
ENV CARGO_BUILD_TARGET=x86_64-unknown-linux-gnu

# ---- Python packages (matplotlib: the examples use it; pytest: the tests)
RUN pip3 install "numpy==2.4.2" "scipy==1.17.1" "matplotlib==3.10.8" "pyproj==3.7.2" \
                 "pytest==8.4.2" "maturin==1.9.6"

# ---- GRMOT
WORKDIR /grmot
COPY . .

# remove anything built on the host (it may be for another CPU or another Python)
RUN rm -rf target build *.egg-info workspace && \
    find . -name '*.so' -delete && \
    find . -name '__pycache__' -prune -exec rm -rf {} +

# Build the Rust extension for MARCH and install the package (maturin is the build backend;
# Cargo.lock fixes the versions of the Rust libraries).
RUN pip3 install --no-build-isolation -v .

# Check the installed package ("import grmot" loads the compiled core) and run the test suite
# (about 15 s) - only if this machine can execute code built for MARCH: the instruction sets
# MARCH needs are compared with those of this CPU. When it cannot (e.g. znver4 built on an
# older Intel machine) both are skipped and the image is still built; it runs on MARCH CPUs.
# They run from /tmp: in /grmot, "import grmot" would find the source folder grmot/ (which has
# no compiled core) before the installed package.  RUN_TESTS=0 skips only the tests.
ARG RUN_TESTS=1
RUN rustc --print cfg -C target-cpu=${MARCH} | grep target_feature | sort > /tmp/need && \
    rustc --print cfg -C target-cpu=native   | grep target_feature | sort > /tmp/have && \
    missing=$(comm -23 /tmp/need /tmp/have | sed 's/target_feature=//; s/"//g' | tr '\n' ' ') && \
    rm -f /tmp/need /tmp/have && \
    if [ -n "$missing" ]; then \
        echo "NOTE: this CPU cannot run code built for ${MARCH} (missing: $missing)."; \
        echo "      Import check and tests skipped. On a ${MARCH} machine run: pytest /grmot/tests"; \
    else \
        cd /tmp && python3 -c "import grmot; print('grmot', grmot.__version__)" && \
        if [ "${RUN_TESTS}" = "1" ]; then \
            python3 -m pytest -q -p no:cacheprovider /grmot/tests; \
        fi; \
    fi

# No display in the container: figures are saved to files (plt.show() does nothing).
ENV MPLBACKEND=Agg
# GRMOT uses all the cores it sees; e.g. RAYON_NUM_THREADS=8 limits it to 8 threads.

RUN echo "alias ll='ls -lah --color=auto'" >> /root/.bashrc && \
    echo "alias ls='ls --color=auto'" >> /root/.bashrc && \
    echo "export PS1='\[\e[1;36m\]🌍 grmot \[\e[1;32m\]\w\[\e[0m\] \$ '" >> /root/.bashrc

WORKDIR /workspace

CMD ["/bin/bash"]
