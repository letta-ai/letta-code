import { saveWorkspaceTrust } from "@/permissions/workspace-trust";
import { settingsManager } from "@/settings-manager";
import { workspaceKey } from "@/utils/workspace-trust";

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
  try {
    await saveWorkspaceTrust(directory, !remove);
  } catch {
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
