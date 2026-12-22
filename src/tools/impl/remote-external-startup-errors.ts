import { isCloudEnvironmentSelector } from "@/headless-environment-response";
import type { SubagentStartupErrorCode } from "@/types/subagent-protocol";
import { CODEX_CONNECTION_ERROR } from "./codex-catalog-recovery";
import type { ExternalCodingAgentType } from "./external-coding-agent";

const DISPLAY_NAMES: Record<ExternalCodingAgentType, string> = {
  antigravity: "Antigravity",
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  cursor: "Cursor",
};

const CLI_EXECUTABLES: Record<ExternalCodingAgentType, string | null> = {
  antigravity: "agy",
  "claude-code": "claude",
  codex: "codex",
  opencode: "opencode",
  cursor: null,
};

export function formatRemoteStartupError(
  type: ExternalCodingAgentType,
  computer: string,
  code: SubagentStartupErrorCode,
): string {
  const name = DISPLAY_NAMES[type];
  if (code === "not_installed") {
    const executable = CLI_EXECUTABLES[type];
    if (!executable) {
      return `The Letta process on ${computer} couldn't start ${name}. Check the Letta installation and restart the Letta listener.`;
    }
    return `The Letta process on ${computer} couldn't find or start ${name} (\`${executable}\`). Check the CLI installation and PATH on that computer. If you just installed the CLI, restart the Letta listener.`;
  }
  if (type === "codex" && isCloudEnvironmentSelector(computer))
    return CODEX_CONNECTION_ERROR;
  return `${name} is installed on ${computer} but not signed in. Ask the user to sign in there or choose another supported harness on that computer.`;
}

export function formatOutdatedComputerError(
  type: ExternalCodingAgentType,
  computer: string,
): string {
  return `${computer} is running an older Letta Code that can't run ${DISPLAY_NAMES[type]} subagents remotely. Update Letta Code on ${computer}.`;
}

export function formatOutdatedSteeringError(computer: string): string {
  return `${computer} is running an older Letta Code that can't steer Claude Code subagents remotely. Update Letta Code on ${computer}.`;
}

export function formatOutdatedNodeError(
  computer: string,
  version: string,
): string {
  return `${computer} is running Node.js ${version}. Upgrade to Node.js 22 or newer on ${computer} and restart the Letta listener.`;
}
