import { isRecord } from "@/utils/type-guards";
import { evaluateCommandPolicyWriteGuard } from "./command-policy-write-guard";
import { evaluateFilePolicyGuard } from "./file-policy-guard";
import {
  formatBlockedCommandMessage,
  getBlockedCommands,
  matchCommandInput,
} from "./org-command-policy";
import { FILE_POLICY_DENIAL } from "./org-file-policy";

export const COMMAND_POLICY_HOOK_SUBCOMMAND = "__command-policy-hook";

export interface ClaudePreToolUseDenyOutput {
  hookSpecificOutput: {
    hookEventName: "PreToolUse";
    permissionDecision: "deny";
    permissionDecisionReason: string;
  };
}

function denyOutput(reason: string): ClaudePreToolUseDenyOutput {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

export function evaluateCommandPolicyHook(
  rawInput: string,
): ClaudePreToolUseDenyOutput | null {
  let entries: ReturnType<typeof getBlockedCommands>;
  try {
    entries = getBlockedCommands();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return denyOutput(`Blocked by organization command policy: ${detail}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawInput);
  } catch {
    return denyOutput(
      "Blocked by organization command policy: invalid hook input",
    );
  }
  if (!isRecord(parsed)) {
    return denyOutput(
      "Blocked by organization command policy: invalid hook input",
    );
  }
  const toolInput = parsed.tool_input;
  if (!isRecord(toolInput)) return null;
  try {
    if (typeof parsed.tool_name === "string") {
      const cwd = typeof parsed.cwd === "string" ? parsed.cwd : process.cwd();
      const denied =
        evaluateFilePolicyGuard(parsed.tool_name, toolInput, cwd) ??
        evaluateCommandPolicyWriteGuard(parsed.tool_name, toolInput, cwd);
      if (denied) return denyOutput(denied.reason);
    }
  } catch {
    return denyOutput(FILE_POLICY_DENIAL);
  }
  const match = matchCommandInput(toolInput.command, entries);
  return match ? denyOutput(formatBlockedCommandMessage(match)) : null;
}

export async function runCommandPolicyHook(): Promise<number> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const rawInput = Buffer.concat(chunks).toString("utf8");
  const decision = evaluateCommandPolicyHook(rawInput);
  if (decision) {
    process.stdout.write(`${JSON.stringify(decision)}\n`);
  }
  return 0;
}
