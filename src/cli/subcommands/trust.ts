import { readFile } from "node:fs/promises";
import { settingsManager } from "@/settings-manager";
import { resolveGlobalSettingsPath } from "@/utils/settings-path";
import { trustedWorkspacePaths, workspaceKey } from "@/utils/workspace-trust";

export async function runTrustSubcommand(args: string[]): Promise<number> {
  const remove = args[0] === "--remove";
  if (args.length > 1 || (args.length === 1 && !remove)) {
    console.log(`Usage: letta trust [--remove]

Enable project hooks and permissions in the current directory. A Git root also
covers directories in that repository. Only trust projects you have reviewed.
Use --remove to revoke the current directory's trust entry.`);
    return args.length === 1 && (args[0] === "--help" || args[0] === "-h")
      ? 0
      : 1;
  }

  const directory = workspaceKey(process.cwd());
  await settingsManager.initialize();
  const paths = trustedWorkspacePaths(
    settingsManager.getSettings().trustedWorkspaces,
  );
  const trustedWorkspaces = paths.filter((path) => path !== directory);
  if (!remove) trustedWorkspaces.push(directory);
  settingsManager.updateSettings({ trustedWorkspaces });
  await settingsManager.flush();

  const saved = JSON.parse(await readFile(resolveGlobalSettingsPath(), "utf8"));
  if (
    trustedWorkspacePaths(saved.trustedWorkspaces).includes(directory) ===
    remove
  ) {
    console.error("Could not save workspace trust in user settings.");
    return 1;
  }
  if (remove && settingsManager.isWorkspaceTrusted(directory)) {
    console.log("This directory still inherits trust from its Git root.");
  } else {
    console.log(`${remove ? "Removed trust for" : "Trusted"} ${directory}`);
  }
  return 0;
}
