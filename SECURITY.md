# Security Policy

We do not accept AI-generated security reports. Reports must be written and
verified by a human researcher.

## Threat model

Letta Code is an agent harness that runs shell commands, edits files, and reaches
the network on behalf of a model. Assume that anything the host environment can
access is exposed to the agent, and to any content the agent reads, including
prompt injection in files, web pages, tool output, and memory.

Only run Letta Code in environments you trust with that level of access. If you
need hard isolation, run it inside an external boundary you control, such as a
dedicated VM, container, or disposable cloud machine, and scope its credentials
accordingly.

## Best-effort guardrails

Letta Code includes features that reduce the chance of accidental or unwanted
actions:

- permission modes and tool approval prompts
- destructive-command guards
- local OS sandboxes (for example, the bubblewrap and Seatbelt profiles used for
  subagents, memory confinement, and workspace sandboxes)

These are best-effort conveniences for the user, not security boundaries. They
can have gaps, and they do not attempt to contain a determined or adversarial
agent.

## Out of scope

The following are not treated as vulnerabilities:

- Bypassing a permission mode, approval prompt, or destructive-command guard.
- Escaping a local OS sandbox profile, including through files or state the
  sandboxed process can write and the host later reads.
- Prompt injection that causes the agent to take actions the host environment
  already permits.
- Issues that require an attacker who already controls the host, the user's
  account, or the agent's configuration.
- Behavior of external MCP servers, which are outside our trust boundary.
- Access to opt-in server or listener modes. Securing local or remote server
  deployments is the operator's responsibility.
- Malicious local config files. Users control their own configuration.
- How LLM providers handle data, which is governed by the configured
  provider's policies.

## Reporting a vulnerability

If you find an issue outside this scope, such as a flaw that exposes data or
credentials beyond the host Letta Code is running on, email
security@letta.com with the affected version or commit, a description of the
issue, steps to reproduce, and its impact. Please do not open a public issue
for security vulnerabilities.
