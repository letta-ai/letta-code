# Agent

Delegate a specific task with a verifiable finish line to a worker that can run on another computer. External harnesses use their own sessions and memory.

Use SendAgentMessage to steer the worker. Continue your own work until the result arrives, then relay it to the user. Report pending work as still running.

For a Letta worker, `letta messages list --agent <agent_id> --conversation <conversation_id>` reads its full conversation, including later turns.
