import { readFile, stat } from "node:fs/promises";
import { settingsManager } from "@/settings-manager";
import { resolveGlobalSettingsPath } from "@/utils/settings-path";
import { isRecord } from "@/utils/type-guards";
import { trustedWorkspacePaths, workspaceKey } from "@/utils/workspace-trust";
import { parseSettings } from "./loader";
import {
  allowedProjectSettingsPath,
  assertPathAllowed,
  FILE_POLICY_DENIAL,
  isPathBlocked,
} from "./org-file-policy";

export const TRUST_REQUIRES_APPROVAL =
  "TrustWorkspace requires human approval. Review the project and run `letta trust` in that directory.";

function quoted(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export async function workspaceTrustPreview(workingDirectory: string) {
  const directory = workspaceKey(workingDirectory);
  if (isPathBlocked(workingDirectory))
    return { directory, status: "error", description: FILE_POLICY_DENIAL };
  if (settingsManager.isWorkspaceTrusted(directory)) {
    return {
      directory,
      status: "noop",
      description: "This workspace is already trusted.",
    };
  }

  const lines: string[] = [];
  for (const scope of ["project", "local"] as const) {
    const file = allowedProjectSettingsPath(directory, scope);
    if (!file) continue;
    try {
      if (!(await stat(file)).isFile()) throw new Error();
      const data = parseSettings(await readFile(file, "utf8"), file);
      const entries = ["hooks", "permissions"].flatMap((key) => {
        const section = data[key];
        if (!isRecord(section)) return [];
        return Object.entries(section).map(
          ([name, value]) => `${key}.${quoted(name)} = ${quoted(value)}`,
        );
      });
      if (entries.length) {
        lines.push(
          scope === "project"
            ? ".letta/settings.json"
            : ".letta/settings.local.json",
          ...entries,
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        return {
          directory,
          status: "error",
          description:
            "Cannot safely preview project settings. Check both .letta settings files.",
        };
    }
  }
  if (!lines.length)
    return {
      directory,
      status: "noop",
      description: "No project hooks or permissions to enable.",
    };
  const description = [
    `Trust ${quoted(directory)}?`,
    "This permanently enables project hooks and permissions, including future changes. Hooks can run shell commands. Trusting a Git root covers its checkout.",
    ...lines,
  ].join("\n");
  return { directory, status: "ready", description };
}

export async function saveWorkspaceTrust(
  directory: string,
  trusted: boolean,
): Promise<void> {
  if (trusted) assertPathAllowed(directory);
  const paths = trustedWorkspacePaths(
    settingsManager.getSettings().trustedWorkspaces,
  );
  const trustedWorkspaces = paths.filter((path) => path !== directory);
  if (trusted) trustedWorkspaces.push(directory);
  settingsManager.updateSettings({ trustedWorkspaces });
  try {
    await settingsManager.flush();
    const saved = JSON.parse(
      await readFile(resolveGlobalSettingsPath(), "utf8"),
    );
    if (
      trustedWorkspacePaths(saved.trustedWorkspaces).includes(directory) !==
      trusted
    )
      throw new Error("Could not save workspace trust in user settings.");
  } catch (error) {
    settingsManager.updateSettings({ trustedWorkspaces: paths });
    await settingsManager.flush();
    throw error;
  }
}
