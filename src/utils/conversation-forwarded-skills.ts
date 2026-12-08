import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { replaceFile } from "./durable-lock-async";
import { withFileLock } from "./file-lock";
import {
  type ForwardedSkillFile,
  stageForwardedSkills,
} from "./forwarded-skill-files";
import { resolveGlobalConfigDir } from "./settings-path";

function conversationSkillsDirectory(
  conversationId: string,
  agentId: string | null | undefined,
): string {
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        conversationId,
        conversationId === "default" || conversationId.startsWith("local-conv-")
          ? agentId
          : null,
      ]),
    )
    .digest("hex");
  return join(resolveGlobalConfigDir(), "conversation-skills", key);
}

const STAGED_ID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export async function getConversationForwardedSkillRoot(
  conversationId: string | null | undefined,
  agentId?: string | null,
): Promise<string | undefined> {
  if (!conversationId || (conversationId === "default" && !agentId))
    return undefined;
  const directory = conversationSkillsDirectory(conversationId, agentId);
  const id = await readFile(join(directory, "current"), "utf8").catch(
    (error) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    },
  );
  return STAGED_ID.test(id) ? join(directory, id) : undefined;
}

export async function installConversationForwardedSkills(
  conversationId: string,
  agentId: string | null,
  files: ForwardedSkillFile[] | undefined,
): Promise<void> {
  if (!files?.length) return;
  const directory = conversationSkillsDirectory(conversationId, agentId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await withFileLock(join(directory, "install.lock"), async () => {
    await using staged = await stageForwardedSkills(files, directory);
    if (!staged) return;
    await replaceFile(join(directory, "current"), staged.id);
    staged.retain();
    await Promise.all(
      (await readdir(directory))
        .filter((id) => id !== staged.id && STAGED_ID.test(id))
        .map((id) => rm(join(directory, id), { recursive: true, force: true })),
    );
  });
}
