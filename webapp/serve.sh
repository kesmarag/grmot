#!/bin/bash
# Quick local test without a container: http://localhost:8000
# (The page must be served over http: browsers do not run modules and Web
#  Workers from file:// pages.)
cd "$(dirname "$0")/web"
echo "GRMOT web app: open http://localhost:${PORT:-8000}"
exec python3 -m http.server "${PORT:-8000}" --bind "${BIND:-127.0.0.1}"
