import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClaudeSession } from "./claude-stream-session-types";

export async function stageClaudeRepositorySkills(
  roots: readonly string[],
): Promise<{ directories: string[]; cleanup: () => Promise<void> }> {
  const directories: string[] = [];
  let stagingRoot: string | undefined;
  const cleanup = async () => {
    if (stagingRoot) await rm(stagingRoot, { recursive: true, force: true });
  };
  try {
    for (const [index, skills] of roots.entries()) {
      const info = await stat(skills).catch((error) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR")
          return undefined;
        throw error;
      });
      if (info ? !info.isDirectory() : process.platform === "win32") continue;
      stagingRoot ??= await mkdtemp(join(tmpdir(), "letta-claude-skills-"));
      const directory = join(stagingRoot, String(index));
      const claudeDir = join(directory, ".claude");
      await mkdir(claudeDir, { recursive: true });
      await symlink(
        skills,
        join(claudeDir, "skills"),
        process.platform === "win32" ? "junction" : "dir",
      );
      directories.push(directory);
    }
    return { directories, cleanup };
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
}

export async function reloadClaudeSkills(
  session: ClaudeSession,
  writeControl: (data: string) => Promise<void>,
): Promise<boolean> {
  if (process.platform === "win32") return false;
  const requestId = randomUUID();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  session.pendingControls.set(requestId, { resolve, reject });
  const timeout = setTimeout(
    () => reject(new Error("Claude Code skill reload timed out")),
    session.controlResponseTimeoutMs,
  );
  timeout.unref();
  try {
    await Promise.all([
      promise,
      writeControl(
        `${JSON.stringify({ type: "control_request", request_id: requestId, request: { subtype: "reload_skills" } })}\n`,
      ),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
    session.pendingControls.delete(requestId);
  }
}
