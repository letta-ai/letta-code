import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isCloudRepositoryName } from "@/utils/cloud-repository-roots";
import { resolveGlobalConfigDir } from "@/utils/settings-path";

type NativeSessionSource =
  | "claude_code"
  | "codex"
  | "antigravity"
  | "cursor"
  | "opencode";
export interface NativeSessionOwner {
  agentId: string;
  conversationId: string;
  actingUserId?: string | null;
  cloudSkillRepositories?: string[];
  forwardedSkillsId?: string;
  cwd?: string;
  model?: string;
  reasoningEffort?: string;
  description?: string;
  restoredByteOffset?: number;
  restoredChunkIndex?: number;
}

function validRestorePosition(value: number | undefined): boolean {
  return value === undefined || (Number.isSafeInteger(value) && value >= 0);
}

function ownerPath(source: NativeSessionSource, sessionId: string): string {
  const id = createHash("sha256")
    .update(`${source}:${sessionId}`)
    .digest("hex");
  return join(resolveGlobalConfigDir(), "native-session-owners", `${id}.json`);
}

export function readNativeSessionOwner(
  source: NativeSessionSource,
  sessionId: string,
): NativeSessionOwner | undefined {
  try {
    const owner = JSON.parse(
      readFileSync(ownerPath(source, sessionId), "utf8"),
    );
    if (
      typeof owner.agentId === "string" &&
      typeof owner.conversationId === "string" &&
      validRestorePosition(owner.restoredByteOffset) &&
      validRestorePosition(owner.restoredChunkIndex) &&
      (owner.forwardedSkillsId === undefined ||
        (typeof owner.forwardedSkillsId === "string" &&
          /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(
            owner.forwardedSkillsId,
          ))) &&
      (owner.cloudSkillRepositories === undefined ||
        (Array.isArray(owner.cloudSkillRepositories) &&
          owner.cloudSkillRepositories.every(isCloudRepositoryName)))
    )
      return owner;
    throw new Error("Invalid native session owner record");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return undefined;
}

export function persistNativeSessionOwner(
  source: NativeSessionSource,
  sessionId: string,
  scope: NativeSessionOwner,
): void {
  const path = ownerPath(source, sessionId);
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(path, JSON.stringify(scope), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export function clearNativeSessionOwnersForTests(): void {
  rmSync(join(resolveGlobalConfigDir(), "native-session-owners"), {
    recursive: true,
    force: true,
  });
}
