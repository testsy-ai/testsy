#!/bin/sh
# Builds qa-simkit next to its source (bin/qa-simkit), for trying it by hand; the engine builds its own copy on first use
# (src/device/simkit.ts).
set -e; cd "$(dirname "$0")"; mkdir -p bin
clang -fobjc-arc -O2 -w -framework Foundation -framework CoreGraphics simkit.m -o bin/qa-simkit
echo "built $(pwd)/bin/qa-simkit"
