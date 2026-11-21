#!/bin/sh
set -eu

# worker-build 0.9 cannot compile the worker 0.8 API used by the gateway.
version=0.8.5
builder=worker-build
if [ "$(worker-build --version 2>/dev/null || true)" != "$version" ]; then
    tools_dir="${XDG_CACHE_HOME:-$HOME/.cache}/agent-worker/worker-build-$version"
    builder="$tools_dir/bin/worker-build"
    if [ ! -x "$builder" ]; then
        cargo install --locked --root "$tools_dir" --version "=$version" worker-build
    fi
fi
cd "$(dirname "$0")"
exec "$builder" --release
