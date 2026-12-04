import {
  parseAppServerCliArgs,
  runAppServerSubcommand,
} from "@/cli/subcommands/app-server";
import { runListenSubcommand } from "@/cli/subcommands/listen.tsx";

type ServerCommand =
  | { kind: "remote"; argv: string[] }
  | { kind: "app-server"; argv: string[] }
  | { kind: "registered-app-server"; argv: string[]; appServerArgv: string[] };

const REGISTRATION_OPTIONS = new Set([
  "--computer-name",
  "--env-name",
  "--org",
  "--token",
]);

function printServerHelp(): void {
  console.log(`Usage:
  letta server [remote options]
  letta server --export-listener-state
  letta server --listen [url] [App Server options]
  letta server --listen [url] --computer-name <name> [--org <id>] [App Server options]

Run the local agent server as a remote computer, with messaging channels, or as an App Server.
With --listen plus --computer-name, --org or --token, the App Server also registers this machine as a computer, so Cloud delivers its conversations' queued messages here.

State maintenance:
  --export-listener-state  Export the stopped listener journal to legacy files for rollback

Remote computer options:
  --computer-name <name>  Friendly name for this computer (uses hostname if not provided)
  --org <id>  Register this computer in a specific organization, signing in just for it
  --channels <list>  Comma-separated channel names to enable (e.g. telegram)
  --install-channel-runtimes  Install missing runtime dependencies for selected channels
  --debug  Log WebSocket events instead of showing the interactive status UI
  --lifecycle-output jsonl  Emit payload-free JSON lifecycle transitions

App Server options:
  --listen [url]  Accept App Server connections. If URL is omitted, binds to an available loopback port
  --openai-api  Serve OpenAI-compatible /v1/models, /v1/chat/completions, and /v1/responses routes (each agent is a model)
  --ws-auth <mode>  Authentication for non-loopback listeners and Origin-bearing native clients: capability-token or signed-bearer-token
  --ws-token-file <path>  Absolute path to the capability-token file
  --ws-token-sha256 <hex>  Hex-encoded SHA-256 digest of the capability token
  --ws-shared-secret-file <path>  Absolute path to the shared secret file for signed JWT bearer tokens
  --ws-issuer <issuer>  Expected issuer for signed JWT bearer tokens
  --ws-audience <audience>  Expected audience for signed JWT bearer tokens
  --ws-max-clock-skew-seconds <seconds>  Maximum signed-token clock skew

Common options:
  -h, --help  Show this help message

Examples:
  letta server
  letta server --computer-name "work-laptop"
  letta server --org org-123
  letta server --channels telegram
  letta server --listen
  letta server --listen ws://127.0.0.1:4500
  letta server --listen ws://0.0.0.0:4500 --ws-auth capability-token --ws-token-file /path/to/token
  letta server --listen --computer-name "gpu-box"`);
}

function isListenOption(arg: string): boolean {
  return arg === "--listen" || arg.startsWith("--listen=");
}

export function resolveServerCommand(argv: string[]): ServerCommand {
  const appServerArgv: string[] = [];
  const registrationArgv: string[] = [];
  let foundListen = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) break;

    const optionName = arg.split("=")[0] ?? arg;
    if (REGISTRATION_OPTIONS.has(optionName)) {
      registrationArgv.push(arg);
      const value = argv[index + 1];
      if (!arg.includes("=") && value !== undefined) {
        registrationArgv.push(value);
        index += 1;
      }
      continue;
    }

    if (!isListenOption(arg)) {
      appServerArgv.push(arg);
      continue;
    }

    if (foundListen) {
      throw new Error("--listen may only be specified once");
    }
    foundListen = true;

    if (arg.startsWith("--listen=")) {
      const listenUrl = arg.slice("--listen=".length);
      if (!listenUrl) {
        throw new Error(
          "--listen= requires a URL; use bare --listen for an available loopback port",
        );
      }
      appServerArgv.push("--listen", listenUrl);
      continue;
    }

    const possibleUrl = argv[index + 1];
    if (possibleUrl && !possibleUrl.startsWith("-")) {
      appServerArgv.push("--listen", possibleUrl);
      index += 1;
    }
  }

  if (foundListen) {
    const conflictingOption = argv.find(
      (arg) =>
        arg === "--channels" ||
        arg.startsWith("--channels=") ||
        arg === "--lifecycle-output" ||
        arg.startsWith("--lifecycle-output="),
    );
    if (conflictingOption) {
      throw new Error(
        `${conflictingOption.split("=")[0]} cannot be used with --listen`,
      );
    }
    if (registrationArgv.length > 0) {
      return {
        kind: "registered-app-server",
        argv: registrationArgv,
        appServerArgv,
      };
    }
    return { kind: "app-server", argv: appServerArgv };
  }

  return { kind: "remote", argv };
}

export function asLegacyAppServerCommand(argv: string[]): string[] {
  return argv.some(isListenOption) ? argv : ["--listen", ...argv];
}

export async function runServerSubcommand(argv: string[]): Promise<number> {
  if (
    (argv.includes("--help") || argv.includes("-h")) &&
    !argv.some(
      (arg) =>
        arg === "--lifecycle-output" || arg.startsWith("--lifecycle-output="),
    )
  ) {
    printServerHelp();
    return 0;
  }

  if (argv.includes("--export-listener-state")) {
    try {
      if (argv.length !== 1)
        throw new Error("--export-listener-state must run alone");
      const { settingsManager } = await import("@/settings-manager");
      const { getServerUrl } = await import("@/backend/api/server-url");
      const { resolveGlobalConfigDir } = await import("@/utils/settings-path");
      const { getCronFilePath } = await import("@/cron/cron-task-data");
      const { exportListenerState } = await import(
        "@/websocket/listener/state/legacy-export"
      );
      await settingsManager.initialize();
      const result = await exportListenerState({
        configRoot: resolveGlobalConfigDir(),
        serverUrl: getServerUrl(),
        cronPath: getCronFilePath(),
      });
      console.log(JSON.stringify(result));
      return 0;
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      return 1;
    }
  }

  let command: ServerCommand;
  try {
    command = resolveServerCommand(argv);
  } catch (error) {
    console.error(error instanceof Error ? `Error: ${error.message}` : error);
    return 1;
  }

  if (command.kind === "app-server") {
    return runAppServerSubcommand(command.argv);
  }

  if (command.kind === "registered-app-server") {
    let appServer: ReturnType<typeof parseAppServerCliArgs>;
    try {
      appServer = parseAppServerCliArgs(command.appServerArgv);
    } catch (error) {
      console.error(error instanceof Error ? `Error: ${error.message}` : error);
      return 1;
    }
    if (appServer.help) {
      printServerHelp();
      return 0;
    }
    return runListenSubcommand(command.argv, appServer);
  }

  return runListenSubcommand(command.argv);
}
