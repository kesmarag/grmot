#!/bin/bash
# Serve the GRMOT web app: http://<this machine>:8000
#
#   ./podman_run.sh        in the background; restarted if it stops
#                          (podman logs -f grmot-webapp  /  podman stop grmot-webapp)
#   ./podman_run.sh -f     in the foreground (stop with Ctrl-C)
#
# The computations run in the visitors' browsers: the server only sends static
# files, so the site can be open to everyone.  Open the port in the firewall:
#   sudo firewall-cmd --permanent --add-port=8000/tcp && sudo firewall-cmd --reload
# Only on this machine:  BIND=127.0.0.1 ./podman_run.sh      Another port:  PORT=8080 ./podman_run.sh
set -e
BIND="${BIND:-0.0.0.0}"
PORT="${PORT:-8000}"
if [ "$1" = "-f" ]; then
    podman run --replace -it --name grmot-webapp -p "${BIND}:${PORT}:80" grmot-webapp
else
    podman run --replace -d --restart=always --name grmot-webapp -p "${BIND}:${PORT}:80" grmot-webapp > /dev/null
    echo "GRMOT web app: http://$(hostname -I 2>/dev/null | awk '{print $1}'):${PORT}  (listening on ${BIND}:${PORT})"
    echo "  logs: podman logs -f grmot-webapp     stop: podman stop grmot-webapp"
fi
