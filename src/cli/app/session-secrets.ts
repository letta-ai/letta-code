import type { LettaCodeSession } from "@letta-ai/letta-agent-sdk";
import type { WireMessage } from "@/cli/app/terminal-snapshot";
import type {
  SecretApplyResponse,
  SecretListResponse,
} from "@/types/protocol_v2";

const SECRET_NAME = /^[A-Z_][A-Z0-9_]*$/;

const SECRET_HELP = `Secret management commands:

  /secret set KEY value   Set a secret (KEY is normalized to uppercase)
  /secret list            List available secret names
  /secret unset KEY       Unset a secret

Secrets are stored per agent. Cloud agent secrets are stored on the Letta server; local agent secrets are stored in your OS credential manager. Available secret names are shown to the agent via system reminders at session start and after secret changes.
The key must be all caps and can include underscores and numbers, but must start with a letter or underscore.
Your agent can use $SECRET_NAME in shell commands and the value will be substituted at runtime, without the secret value being leaked into agent context.`;

function agentOf(session: LettaCodeSession): string {
  if (!session.agentId) throw new Error("Secrets require an agent");
  return session.agentId;
}

async function secretNames(session: LettaCodeSession): Promise<string[]> {
  const result = await session.sendCommand<WireMessage<SecretListResponse>>(
    { type: "secret_list", agent_id: agentOf(session) },
    { responseType: "secret_list_response" },
  );
  if (!result.success)
    throw new Error(`Failed to list secrets: ${result.error ?? "unknown"}`);
  return result.secrets.map((secret) => secret.key);
}

async function applySecrets(
  session: LettaCodeSession,
  change: { set?: Record<string, string>; unset?: string[] },
): Promise<void> {
  const result = await session.sendCommand<WireMessage<SecretApplyResponse>>(
    {
      type: "secret_apply",
      agent_id: agentOf(session),
      set: change.set ?? {},
      unset: change.unset ?? [],
    },
    { responseType: "secret_apply_response" },
  );
  if (!result.success)
    throw new Error(`Failed to update secrets: ${result.error ?? "unknown"}`);
}

export async function runSecretCommand(
  session: LettaCodeSession,
  args = "",
): Promise<string> {
  const [, subcommand = "", key, value] =
    /^(\S*)(?:\s+(\S+))?(?:\s+([\s\S]+))?$/.exec(args.trim()) ?? [];
  const name = key?.toUpperCase();
  switch (subcommand.toLowerCase()) {
    case "":
    case "help":
      return SECRET_HELP;
    case "list": {
      const names = await secretNames(session);
      if (!names.length)
        return "No secrets stored.\nUse /secret set KEY value to add a secret.";
      const lines = names.map((secret) => `  $${secret}`).join("\n");
      return `Available secrets (${names.length}):\n${lines}\n\nUse $SECRET_NAME in shell commands to reference them.`;
    }
    case "set": {
      if (!name) return "Usage: /secret set KEY value";
      if (!value)
        return "Usage: /secret set KEY value\nProvide a value for the secret.";
      if (!SECRET_NAME.test(name))
        return `Invalid secret name '${key}'. Use uppercase letters, numbers, and underscores only. Must start with a letter or underscore.`;
      await applySecrets(session, { set: { [name]: value.trim() } });
      return `Secret '$${name}' set.`;
    }
    case "unset":
    case "delete":
    case "remove":
    case "rm": {
      if (!name) return "Usage: /secret unset KEY";
      if (!(await secretNames(session)).includes(name))
        return `Secret '$${name}' not found.\nUse /secret list to see available secrets.`;
      await applySecrets(session, { unset: [name] });
      return `Secret '$${name}' unset.`;
    }
    default:
      return `Unknown subcommand '${subcommand}'.\nUse /secret help for usage.`;
  }
}
