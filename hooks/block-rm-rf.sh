#!/bin/bash

input=$(cat)
tool_name=$(printf '%s' "$input" | jq -r '.tool_name')

if [ "$tool_name" != "Bash" ]; then
  exit 0
fi

command=$(printf '%s' "$input" | jq -r '.tool_input.command')

node "$(dirname "$0")/block-rm-rf.mjs" <<< "$command" || exit 2
