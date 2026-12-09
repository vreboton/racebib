#!/usr/bin/env bash
set -euo pipefail

source_tree="$(realpath "$1")"
output="$(realpath "$2")"
image="$(cat "$(dirname "$0")/build-image.txt")"

# Install and build in disposable container storage. The source mount is read-only.
docker run --rm --platform linux/amd64 --user "$(id -u):$(id -g)" \
  -e HOME=/tmp -e VITE_OFFLINE_PERMIT_PUBLIC_KEY \
  -v "$source_tree:/source:ro" -v "$output:/output" "$image" bash -euc '
    node /source/deploy/pwa/public-key.mjs > /output/key.sha256
    mkdir /tmp/checkpoint
    cp -R /source/race-day-pwa/. /tmp/checkpoint/
    cd /tmp/checkpoint
    npm ci
    npm test
    npm run build
    cp -R dist /output/
  '
