#!/bin/bash

if ! input=$(cat) || ! tool_name=$(jq -ers 'select(length == 1) | .[0].tool_name | strings | select(length > 0)' <<< "$input"); then
  printf '%s\n' "Blocked: could not read a valid tool name." >&2
  exit 2
fi

if [ "$tool_name" != "Bash" ]; then
  exit 0
fi

if ! command=$(jq -er '.tool_input.command | strings' <<< "$input"); then
  printf '%s\n' "Blocked: could not read a valid Bash command." >&2
  exit 2
fi

if grep -qE 'rm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)' <<< "$command"; then
  echo "Blocked: rm -rf commands must be ran manually, use rm and rmdir instead." >&2
  exit 2
elif [ "$?" -ne 1 ]; then
  printf '%s\n' "Blocked: could not inspect the Bash command." >&2
  exit 2
fi

exit 0
