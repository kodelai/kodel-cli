#!/bin/sh
# Print Sandbox denials of the last N seconds (default 60), from the unified log; needs no privileges on macOS.
# usage: sh denials.sh <seconds> [grep-pattern]
S="${1:-60}"
log show --last "${S}s" --style compact --predicate 'sender == "Sandbox"' 2>/dev/null | grep -i deny | grep -E "${2:-.}"
