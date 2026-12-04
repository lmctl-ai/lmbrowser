#!/usr/bin/env sh
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
sdk=${LMBROWSER_SDK_DIR:-"$HOME/repos/lmctl-ai/lmhtml/cpp"}
if [ ! -f "$sdk/dslvm.hpp" ]; then
  printf '%s\n' 'Set LMBROWSER_SDK_DIR to the lmhtml cpp directory with the pinned lmcode SDK.' >&2
  exit 2
fi
"${CXX:-c++}" -std=c++17 -O2 -Wall -Wextra -pthread -I "$sdk" "$here/host.cpp" -o "$here/host"
