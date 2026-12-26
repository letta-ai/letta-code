import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AgentState } from "@letta-ai/letta-client/resources/agents/agents";
import {
  isHiddenLocalAgentRecord,
  projectLocalAgentState,
} from "@/backend/local";
import type { LocalAgentRecord } from "@/backend/local/local-types";
import { getLocalBackendStorageDir } from "@/backend/local/paths";

export async function listLocalAgentsFromDisk(): Promise<AgentState[]> {
  const storageDir = getLocalBackendStorageDir();
  const agentsDir = join(storageDir, "agents");

  let files: string[];
  try {
    files = await readdir(agentsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const agents: { agent: AgentState; mtime: number }[] = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const filePath = join(agentsDir, file);
      const raw = await readFile(filePath, "utf8");
      const record = JSON.parse(raw) as LocalAgentRecord;
      if (isHiddenLocalAgentRecord(record)) continue;
      const mtime = (await stat(filePath)).mtimeMs;
      agents.push({
        agent: projectLocalAgentState(
          record,
          [],
          [],
          new Date(mtime).toISOString(),
        ),
        mtime,
      });
    } catch {}
  }

  agents.sort((a, b) => b.mtime - a.mtime);

  return agents.map((a) => a.agent);
}
