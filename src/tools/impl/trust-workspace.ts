import { loadPermissions } from "@/permissions/loader";
import {
  saveWorkspaceTrust,
  TRUST_REQUIRES_APPROVAL,
  workspaceTrustPreview,
} from "@/permissions/workspace-trust";
import { getCurrentWorkingDirectory } from "@/runtime-context";
import { settingsManager } from "@/settings-manager";

export const APPROVED_WORKSPACE = Symbol("approvedWorkspace");

export async function trust_workspace(args: {
  [APPROVED_WORKSPACE]?: string;
  signal?: AbortSignal;
}) {
  const approved = args[APPROVED_WORKSPACE];
  if (!approved) return { status: "error", content: TRUST_REQUIRES_APPROVAL };
  await settingsManager.initialize();
  await settingsManager.flush();
  const preview = await workspaceTrustPreview(getCurrentWorkingDirectory());
  if (preview.status !== "ready")
    return {
      status: preview.status === "noop" ? "success" : "error",
      content: preview.description,
    };
  if (approved !== preview.description)
    return {
      status: "error",
      content: "Workspace or settings changed. Request approval again.",
    };
  const { directory } = preview;
  await Promise.all([
    settingsManager.loadProjectSettings(directory, true),
    settingsManager.loadLocalProjectSettings(directory, true),
  ]);
  args.signal?.throwIfAborted();
  await saveWorkspaceTrust(directory, true);
  await loadPermissions(directory);
  return {
    status: "success",
    content: "Workspace trusted. Project hooks and permissions are active.",
  };
}
