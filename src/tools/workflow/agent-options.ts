import { isExternalCodingAgentType } from "@/tools/impl/external-coding-agent";
import { isRecord } from "@/utils/type-guards";
import type { AgentCallOptions } from "./types";

function nonempty(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !value.includes("\0");
}

export function validateAgentOptions(input: unknown): AgentCallOptions {
  if (input !== undefined && !isRecord(input)) {
    throw new Error("agent() options must be an object.");
  }
  const opts: AgentCallOptions = { ...input };
  const { harness, conversationId, cwd, env, worktree } = opts;
  const external = harness !== undefined && harness !== "letta";
  if (external && !isExternalCodingAgentType(harness)) {
    throw new Error(`Unknown agent() harness: ${harness}`);
  }
  if (conversationId !== undefined) {
    if (
      !nonempty(conversationId) ||
      (!external &&
        !/^(?:conv-|local-conv-)[A-Za-z0-9_-]+$/.test(conversationId))
    ) {
      throw new Error(
        external
          ? "agent() conversationId must be a non-empty session ID."
          : "agent() conversationId must be a conv-... or local-conv-... ID.",
      );
    }
  }
  if (cwd !== undefined && !nonempty(cwd))
    throw new Error("agent() cwd must be a directory path.");
  if (env !== undefined) {
    if (
      !isRecord(env) ||
      Object.entries(env).some(
        ([key, value]) =>
          !nonempty(key) ||
          key.includes("=") ||
          typeof value !== "string" ||
          value.includes("\0"),
      )
    ) {
      throw new Error("agent() env must contain string environment variables.");
    }
    opts.env = { ...env };
  }
  if (
    worktree !== undefined &&
    typeof worktree !== "boolean" &&
    (!nonempty(worktree) || !/^[\w][\w.-]*$/.test(worktree))
  ) {
    throw new Error("agent() worktree must be a boolean or branch name.");
  }
  if (
    opts.maxToolCalls !== undefined &&
    (!Number.isSafeInteger(opts.maxToolCalls) || opts.maxToolCalls <= 0)
  ) {
    throw new Error("agent() maxToolCalls must be a positive safe integer.");
  }
  if (
    opts.skills !== undefined &&
    (!Array.isArray(opts.skills) || !opts.skills.every(nonempty))
  ) {
    throw new Error("agent() skills must be an array of skill names.");
  }
  return opts;
}
