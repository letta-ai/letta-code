# Agent

Launch an agent for background work with a goal and a finish line you would hand to a teammate. Use Dispatch for errands such as searches, downloads, and recall. You'll be notified when the agent finishes. Relay its result to the user when relevant.

Scope each agent to one task, the one its `description` names, which the user sees as the session's title. A different task gets a new agent even when an earlier one is idle: a context full of the previous task degrades work on the next, and whatever carries over can go in the new prompt.

To steer an agent that is still working, call SendAgentMessage with the receipt's `Agent ID`, plus its `Conversation ID` when the receipt has one. For external harnesses, the Agent ID is the native session ID with a harness prefix (e.g. `claude_<session-id>`), and sending to it resumes that session. Do not call Agent again for the same task.

Progress and history:
- `Output file`: readable progress log.
- `Event log`: complete, untruncated JSONL record of tool calls, tool results, messages, and reasoning.
- Letta agents: `letta messages list --agent <agent_id> --conversation <conversation_id>` reads the full conversation, including later turns.
