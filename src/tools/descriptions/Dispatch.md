# Dispatch

Send a Letta Code helper on a background errand on this computer. Use it for work that takes more than one or two tool calls but isn't really a task, such as a search, a download, parsing a file, pulling a number, or recalling a past conversation. The helper runs on this machine, so it can read local files such as Slack downloads, and it starts fast. Use Agent for work with a goal and a finish line you would hand to a teammate, such as coding, an investigation, or an analysis.

The helper starts from a copy of this conversation unless you set `fork_context` to false, so it already knows what you know. It works in its own context window and returns only its result, which keeps the errand's tool output out of yours.

You'll receive a task notification when the helper finishes or times out. The time limit is a hard cap: a timed-out errand is stopped along with anything it launched, and the notification includes its partial output. An errand that times out was usually a task, so send it again with Agent. The user does not see the result unless you relay it. Use SendAgentMessage to steer the helper and TaskStop to stop it.
