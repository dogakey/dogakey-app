#!/bin/bash
# Summarise dogakey logs. Usage: stats.sh [date-glob e.g. 2026-11-2*]   (default: all days)
D=${DOGAKEY_LOGDIR:-$HOME/.local/state/dogakey}
[ -z "$DOGAKEY_LOGDIR" ] && [ -d "$HOME/Library/Logs/dogakey" ] && D=$HOME/Library/Logs/dogakey
case "${1:-}" in */*|*..*) echo "usage: stats.sh [date-glob, e.g. 2026-11-2*]" >&2; exit 1;; esac
cat "$D"/dogakey-${1:-*}.log 2>/dev/null | awk '
/app start/{c["app starts"]++}
/start loading/{c["page loads"]++}
/renderer gone/{c["renderer crashes"]++}
/unresponsive/{c["unresponsive"]++}
/load failed/{c["load failed"]++}
/\[guard\].*recovery #/{c["guard recoveries"]++; ev[++n]=$0}
/\[guard\].*(stopped for|not playing for|clock frozen)/{c["stall detections"]++; ev[++n]=$0}
/\[guard\].*(reloading page|opening http)/{c["page reloads by guard"]++; ev[++n]=$0}
/\[guard\].*network is down/{c["network drops"]++; ev[++n]=$0}
/\[guard\].*signed out/{c["signed out"]++; ev[++n]=$0}
/\[guard\].*(restore attempt|could not be restored|empty queue)/{c["restore problems"]++; ev[++n]=$0}
/\[guard\].*previews only/{c["preview-only fixes"]++; ev[++n]=$0}
/\[guard\].*removed .* unavailable/{c["unavailable songs removed"]++}
/\[guard\].*fast start.*(failed|not playable)/{c["fast start problems"]++; ev[++n]=$0}
END{ split("app starts|page loads|renderer crashes|unresponsive|load failed|guard recoveries|stall detections|page reloads by guard|network drops|signed out|restore problems|preview-only fixes|unavailable songs removed|fast start problems",k,"|");
 for(i=1;i<=14;i++) printf "%-28s %d\n", k[i], c[k[i]]+0;
 if(n){print "--- events ---"; for(i=1;i<=n&&i<=60;i++) print ev[i]} }'
