import { parseArgs } from "node:util";
import { getRuntimeEnvironmentDeviceId } from "@/backend/api/client";
import {
  type EnvironmentConnection,
  listEnvironments,
} from "@/backend/api/environments";
import { settingsManager } from "@/settings-manager";
import { getVersion } from "@/version.ts";

type EnvironmentsSubcommandDeps = {
  initializeSettings?: () => Promise<void>;
  getDeviceId?: () => string;
  listEnvironments?: typeof listEnvironments;
};

type EnvironmentStatus = NonNullable<EnvironmentConnection["status"]>;

function printUsage(): void {
  console.log(
    `
Usage:
  letta computers list [options]
  letta computers current

Legacy aliases:
  letta environments list
  letta environments current
  letta envs list
  letta envs current

List options:
  --limit <n>       Max results (default: 50)
  --after <id>      The id of the last record from the previous page
  --online-only     Only include online computers

Notes:
  - Output is JSON only.
  - By default, list includes online and paused computers.
  - Pass nextCursor to --after to advance, including with --online-only.
  - Uses CLI auth; override with LETTA_API_KEY/LETTA_BASE_URL if needed.
  - Use letta computers current to get this computer's stable deviceId.
  - Prefer deviceId or connectionName for --computer and Agent(computer=...).
    connectionId is ephemeral; use it only to pin a specific listener.
  - Use --computer cloud to route through the target agent's cloud sandbox.
  - Use --computer <name|device-id|connection-id> with headless messaging
    to route a message through a specific registered computer.
`.trim(),
  );
}

function parseLimit(value: unknown, fallback: number): number {
  if (typeof value !== "string" || value.length === 0) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
}

function getEnvironmentStatus(
  environment: EnvironmentConnection,
): EnvironmentStatus {
  if (environment.status !== undefined) return environment.status;

  return environment.connectionId &&
    typeof environment.lastHeartbeat === "number" &&
    Date.now() - environment.lastHeartbeat < 120_000
    ? "online"
    : "offline";
}

function formatEnvironmentForCli(
  environment: EnvironmentConnection,
  status: "online" | "paused",
  options: {
    includeOnlineStatus?: boolean;
    currentConnectionId?: string | null;
  },
) {
  return {
    id: environment.id,
    deviceId: environment.deviceId,
    connectionName: environment.connectionName,
    connectionId: environment.connectionId ?? null,
    status,
    lettaCodeVersion: environment.metadata?.lettaCodeVersion ?? null,
    ...(options.includeOnlineStatus ? { isOnline: status === "online" } : {}),
    ...(environment.connectionId &&
    environment.connectionId === options.currentConnectionId
      ? { isCurrent: true }
      : {}),
  };
}

function findCurrentEnvironment(
  environments: EnvironmentConnection[],
  options: { deviceId: string; savedName?: string; currentVersion: string },
): EnvironmentConnection | null {
  return (
    environments
      .filter(
        (environment) =>
          environment.deviceId === options.deviceId &&
          getEnvironmentStatus(environment) === "online" &&
          environment.connectionId,
      )
      .sort(
        (a, b) =>
          scoreCurrentEnvironment(b, options) -
          scoreCurrentEnvironment(a, options),
      )[0] ?? null
  );
}

function scoreCurrentEnvironment(
  environment: EnvironmentConnection,
  options: { savedName?: string; currentVersion: string },
): number {
  let score = 0;
  if (environment.connectionName === options.savedName) score += 100;
  if (environment.metadata?.lettaCodeVersion === options.currentVersion) {
    score += 50;
  }
  if (environment.connectionId?.startsWith("local-")) score += 10;
  score += environment.lastHeartbeat ?? environment.lastSeenAt ?? 0;
  return score;
}

const ENVIRONMENTS_OPTIONS = {
  help: { type: "boolean", short: "h" },
  limit: { type: "string" },
  after: { type: "string" },
  "online-only": { type: "boolean" },
} as const;

function parseEnvironmentsArgs(argv: string[]) {
  return parseArgs({
    args: argv,
    options: ENVIRONMENTS_OPTIONS,
    strict: true,
    allowPositionals: true,
  });
}

export async function runEnvironmentsSubcommand(
  argv: string[],
  deps: EnvironmentsSubcommandDeps = {},
): Promise<number> {
  let parsed: ReturnType<typeof parseEnvironmentsArgs>;
  try {
    parsed = parseEnvironmentsArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: ${message}`);
    printUsage();
    return 1;
  }

  const [action] = parsed.positionals;
  if (parsed.values.help || !action || action === "help") {
    printUsage();
    return 0;
  }

  if (action !== "list" && action !== "current") {
    console.error(`Unknown action: ${action}`);
    printUsage();
    return 1;
  }

  await (deps.initializeSettings ?? (() => settingsManager.initialize()))();
  const list = deps.listEnvironments ?? listEnvironments;
  const deviceId = (deps.getDeviceId ?? getRuntimeEnvironmentDeviceId)();
  const savedName = settingsManager.getListenerEnvName();
  const currentVersion = getVersion();
  if (action === "current") {
    const result = await list({ limit: 100, onlineOnly: true });
    const current = findCurrentEnvironment(result.connections, {
      deviceId,
      savedName,
      currentVersion,
    });
    if (!current) {
      console.error(
        "No online computer found for this device. Start one with `letta server` and try again.",
      );
      return 1;
    }

    console.log(
      JSON.stringify(
        formatEnvironmentForCli(current, "online", {
          currentConnectionId: current.connectionId,
        }),
        null,
        2,
      ),
    );
    return 0;
  }

  const limit = parseLimit(parsed.values.limit, 50);
  const onlineOnly = parsed.values["online-only"] ?? false;
  const result = await list({
    limit,
    after: parsed.values.after,
    onlineOnly,
  });
  const current = findCurrentEnvironment(result.connections, {
    deviceId,
    savedName,
    currentVersion,
  });
  const currentConnectionId = current?.connectionId ?? null;

  const connections = result.connections
    .flatMap((environment) => {
      const status = getEnvironmentStatus(environment);
      if (status === "online" || (status === "paused" && !onlineOnly)) {
        return [
          formatEnvironmentForCli(environment, status, {
            includeOnlineStatus: true,
            currentConnectionId,
          }),
        ];
      }
      return [];
    })
    .slice(0, limit);

  console.log(
    JSON.stringify(
      {
        ...result,
        nextCursor: result.hasNextPage
          ? (result.connections.at(-1)?.id ?? null)
          : null,
        connections,
      },
      null,
      2,
    ),
  );
  return 0;
}
