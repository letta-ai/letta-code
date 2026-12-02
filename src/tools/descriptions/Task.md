# Agent

Launch a background agent for a task with a goal and a finish line. Use Dispatch for short errands such as search, download, or recall.

Use SendAgentMessage to steer the worker. Continue your own work until the result arrives, then relay it to the user. Report pending work as still running.

For a Letta worker, `letta messages list --agent <agent_id> --conversation <conversation_id>` reads its full conversation, including later turns.
