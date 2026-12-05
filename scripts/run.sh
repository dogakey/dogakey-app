#!/bin/bash
# Start dogakey-app on Linux (X11).
# DOGAKEY_LINUX_COMPAT=1 adds --no-sandbox --no-zygote --in-process-gpu for machines where Chromium's GPU process
# or sandbox cannot start (for example older NVIDIA cards on nouveau). It turns Chromium's sandbox off.
export DISPLAY=${DISPLAY:-:0}
cd "$(dirname "$0")/.." || exit 1
flags=()
[ "${DOGAKEY_LINUX_COMPAT:-0}" = 1 ] && flags=(--no-sandbox --no-zygote --in-process-gpu)
exec node_modules/electron/dist/electron . "${flags[@]}" "$@"
