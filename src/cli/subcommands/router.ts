import { COMMAND_POLICY_HOOK_SUBCOMMAND } from "@/permissions/command-policy-hook";
import { runAgentsSubcommand } from "./agents";
import { runBackendSubcommand } from "./backend";
import { runChannelsSubcommand } from "./channels";
import { runConnectSubcommand } from "./connect";
import { runCronSubcommand } from "./cron";
import { runEnvironmentsSubcommand } from "./environments";
import { runFeedbackSubcommand } from "./feedback";
import { runListenSubcommand } from "./listen.tsx";
import { runLocalBackendSubcommand } from "./local-backend";
import { runMcpSubcommand } from "./mcp";
import { runMemorySubcommand } from "./memory";
import { runMessagesSubcommand } from "./messages";
import { runModelSubcommand } from "./model";
import { runModsSubcommand } from "./mods";
import { runMonitorsSubcommand } from "./monitors";
import { isRouterSubcommand } from "./names";
import { runPermissionsSubcommand } from "./permissions";
import { runSandboxSubcommand } from "./sandbox";
import { runSecretSubcommand } from "./secret";
import { asLegacyAppServerCommand, runServerSubcommand } from "./server";
import { runSetupSubcommand } from "./setup";
import { runSharedMemorySubcommand } from "./shared-memory";
import { runInstallSubcommand, runSkillsSubcommand } from "./skills";
import { runStepsSubcommand } from "./steps";
import { runTeleportSubcommand } from "./teleport";
import { runTrajectoriesSubcommand } from "./trajectories";
import { runTrustSubcommand } from "./trust";
import { runUsageSubcommand } from "./usage";
import { runVariableSubcommand } from "./variable";

async function runUpdateSubcommand(): Promise<number> {
  const { manualUpdate } = await import("@/updater/auto-update");
  const result = await manualUpdate();
  console.log(result.message);
  return result.success ? 0 : 1;
}

async function runVersionSubcommand(): Promise<number> {
  const { getVersion } = await import("@/version");
  console.log(`${getVersion()} (Letta Code)`);
  return 0;
}

export function subcommandNeedsEarlyBackendMode(
  command: string | undefined,
): boolean {
  switch (command) {
    case "app-server":
    case "channel-gateway":
    case "agents":
    case "connect":
    case "computers":
    case "environments":
    case "envs":
    case "feedback":
    case "install":
    case "memfs":
    case "memory":
    case "messages":
    case "steps":
    case "mcp":
    case "model":
    case "models":
    case "mods":
    case "permissions":
    case "remote":
    case "sandbox":
    case "monitors":
    case "variable":
    case "secret":
    case "server":
    case "shared-memory":
    case "skills":
    case "teleport":
    case "usage":
      return true;
    default:
      return false;
  }
}

export async function runSubcommand(argv: string[]): Promise<number | null> {
  const [command, ...rest] = argv;

  if (command === COMMAND_POLICY_HOOK_SUBCOMMAND) {
    const { runCommandPolicyHook } = await import(
      "@/permissions/command-policy-hook"
    );
    return runCommandPolicyHook();
  }

  if (!isRouterSubcommand(command)) {
    return null;
  }

  switch (command) {
    case "trust":
      return runTrustSubcommand(rest);
    case "version":
      return runVersionSubcommand();
    case "update":
    case "upgrade":
      return runUpdateSubcommand();
    case "memory":
    case "memfs":
      return runMemorySubcommand(rest);
    case "agents":
      return runAgentsSubcommand(rest);
    case "model":
    case "models":
      return runModelSubcommand(rest);
    case "usage":
      return runUsageSubcommand(rest);
    case "permissions":
      return runPermissionsSubcommand(rest);
    case "app-server":
      console.error(
        "Warning: `letta app-server` is deprecated. Use `letta server --listen` instead.",
      );
      return runServerSubcommand(asLegacyAppServerCommand(rest));
    case "messages":
      return runMessagesSubcommand(rest);
    case "steps":
      return runStepsSubcommand(rest);
    case "mcp":
      if (rest[0] === "serve-browser") {
        const { runMcpServeBrowserSubcommand } = await import(
          "./mcp-serve-browser"
        );
        return runMcpServeBrowserSubcommand();
      }
      if (rest[0] === "serve") {
        const { runMcpServeSubcommand } = await import("./mcp-serve");
        return runMcpServeSubcommand();
      }
      return runMcpSubcommand(rest);
    case "computers":
    case "environments":
    case "envs":
      return runEnvironmentsSubcommand(rest);
    case "mods":
      return runModsSubcommand(rest);
    case "sandbox":
      return runSandboxSubcommand(rest);
    case "variable":
      return runVariableSubcommand(rest);
    case "secret":
      return runSecretSubcommand(rest);
    case "teleport":
      return runTeleportSubcommand(rest);
    case "server":
      return runServerSubcommand(rest);
    case "feedback":
      return runFeedbackSubcommand(rest);
    case "remote":
      return runListenSubcommand(rest);
    case "connect":
      return runConnectSubcommand(rest);
    case "backend":
      return runBackendSubcommand(rest);
    case "setup":
      return runSetupSubcommand(rest);
    case "install":
      return runInstallSubcommand(rest);
    case "shared-memory":
      return runSharedMemorySubcommand(rest);
    case "skills":
      return runSkillsSubcommand(rest);
    case "monitors":
      return runMonitorsSubcommand(rest);
    case "cron":
      return runCronSubcommand(rest);
    case "channels":
      return runChannelsSubcommand(rest);
    case "channel-gateway": {
      const { runChannelGatewaySubcommand } = await import("./channel-gateway");
      return runChannelGatewaySubcommand(rest);
    }
    case "local-backend":
      return runLocalBackendSubcommand(rest);
    case "trajectories":
    case "trajectory":
      return runTrajectoriesSubcommand(rest);
  }
}
