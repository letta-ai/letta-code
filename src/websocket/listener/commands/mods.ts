import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { handleModsCommand } from "@/cli/commands/mods";
import { parseModCommandArgv } from "@/cli/mods/command-runtime";
import { settingsManager } from "@/settings-manager";
import { resolveLettaCliLauncher } from "@/utils/letta-cli-launcher";
import { getConversationWorkingDirectory } from "@/websocket/listener/cwd";
import type { ConversationRuntime } from "@/websocket/listener/types";
import { getCurrentModelScopeSnapshot } from "./model-toolset";

const runCli = promisify(execFile);
let pendingManagement: Promise<unknown> = Promise.resolve();

const management = new Set([
  "list",
  "package",
  "update",
  "enable",
  "disable",
  "remove",
]);

export async function manageMods(runtime: ConversationRuntime, args: string) {
  const argv = parseModCommandArgv(args);
  const action = argv[0];
  const cwd = getConversationWorkingDirectory(
    runtime.listener,
    runtime.agentId,
    runtime.conversationId,
  );
  if (action && management.has(action)) {
    if (
      action === "list" &&
      argv.length === 1 &&
      runtime.agentId &&
      settingsManager.isMemfsEnabled(runtime.agentId)
    ) {
      argv.push("--agent", runtime.agentId);
    }
    const operation = pendingManagement.then(async () => {
      const { command, args } = resolveLettaCliLauncher(["mods", ...argv]);
      try {
        const { stdout } = await runCli(command, args, {
          cwd,
          maxBuffer: 1024 * 1024,
        });
        return { output: stdout.trim(), success: true };
      } catch (error) {
        const output =
          error &&
          typeof error === "object" &&
          "stderr" in error &&
          typeof error.stderr === "string"
            ? error.stderr.trim()
            : "";
        return {
          output:
            output || (error instanceof Error ? error.message : String(error)),
          success: false,
        };
      }
    });
    pendingManagement = operation.catch(() => undefined);
    return operation;
  }

  const input = `/mods ${args}`.trimEnd();
  const needsModel =
    action === "learn" &&
    !argv.some((arg) => ["help", "--help", "-h"].includes(arg));
  const { modelHandle } = needsModel
    ? await getCurrentModelScopeSnapshot({
        agentId: runtime.agentId,
        conversationId: runtime.conversationId,
      })
    : { modelHandle: null };
  let result = { output: "", success: false };
  const command = handleModsCommand(input, {
    cwd,
    currentModelId: modelHandle,
    commandRunner: {
      start: (input, output) => {
        result.output = output;
        return {
          id: input,
          input,
          update: () => {},
          finish: (output, success = true) => {
            result = { output, success };
          },
          fail: (output) => {
            result = { output, success: false };
          },
        };
      },
    },
  });
  if (command.handled) await command.done;
  return result;
}
