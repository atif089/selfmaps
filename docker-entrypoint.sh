#!/bin/sh
# MapLibre Native's GL context needs an X display; start a headless Xvfb
# (no access control inside the container) unless one is already provided.
set -e

if [ -z "${DISPLAY:-}" ]; then
  # A stopped container leaves a stale lock/socket behind; Xvfb refuses to
  # start while they exist, so clean them up first.
  rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
  Xvfb :99 -screen 0 1280x1024x24 -nolisten tcp &
  export DISPLAY=:99
  i=0
  while [ ! -S /tmp/.X11-unix/X99 ] && [ "$i" -lt 50 ]; do
    i=$((i + 1))
    sleep 0.1
  done
fi

exec node dist/index.js
