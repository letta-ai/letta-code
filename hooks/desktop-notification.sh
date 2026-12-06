#!/bin/bash

set -e

input=$(cat)
message=$(jq -er '.message | strings' <<< "$input")
level=$(jq -r '.level' <<< "$input")

if [ "$level" = "error" ]; then
  osascript -e "display notification \"$message\" with title \"Letta Code\" subtitle \"Error\""
elif [ "$level" = "warning" ]; then
  osascript -e "display notification \"$message\" with title \"Letta Code\" subtitle \"Warning\""
else
  osascript -e "display notification \"$message\" with title \"Letta Code\""
fi
