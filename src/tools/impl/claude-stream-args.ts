export function buildClaudeStreamArgs(options: {
  model?: string;
  reasoningEffort?: string;
  mcpReminder?: string;
  mcpServers?: Record<
    string,
    { command: string; args?: string[]; env?: Record<string, string> }
  >;
  resumeSessionId?: string;
  sessionId?: string;
  sessionName?: string;
  skillDirectories?: string[];
}): string[] {
  const args = [
    "--print",
    "--verbose",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--replay-user-messages",
    "--permission-mode",
    "bypassPermissions",
  ];
  if (options.mcpServers && Object.keys(options.mcpServers).length)
    args.push(
      "--mcp-config",
      JSON.stringify({ mcpServers: options.mcpServers }),
    );
  if (options.model) args.push("--model", options.model);
  if (options.reasoningEffort !== undefined)
    args.push("--effort", options.reasoningEffort);
  if (options.resumeSessionId) args.push("--resume", options.resumeSessionId);
  else if (options.sessionId) args.push("--session-id", options.sessionId);
  if (options.sessionName && !options.resumeSessionId)
    args.push("--name", options.sessionName);
  if (options.mcpReminder)
    args.push("--append-system-prompt", options.mcpReminder);
  if (options.skillDirectories?.length)
    args.push("--add-dir", ...options.skillDirectories);
  return args;
}
