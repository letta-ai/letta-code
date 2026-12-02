import { realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { getTranscriptRoot } from "@/utils/transcript-paths";

export interface ReflectionTranscriptPaths {
  rootDir: string;
  transcriptPath: string;
  statePath: string;
}

function sanitizePathSegment(segment: string): string {
  const sanitized = segment.replace(/[^a-zA-Z0-9._-]/g, "_").trim();
  return sanitized.length > 0 ? sanitized : "unknown";
}

export function buildPayloadPath(
  rootDir: string,
  kind: "auto" | "candidates" | "multi" | "slice",
): string {
  const nonce = Math.random().toString(36).slice(2, 8);
  return join(rootDir, `payload-${kind}-${nonce}.json`);
}

export function getAgentTranscriptRoot(agentId: string): string {
  return join(getTranscriptRoot(), sanitizePathSegment(agentId));
}

export function getReflectionTranscriptPaths(
  agentId: string,
  conversationId: string,
): ReflectionTranscriptPaths {
  const rootDir = join(
    getTranscriptRoot(),
    sanitizePathSegment(agentId),
    sanitizePathSegment(conversationId),
  );
  return {
    rootDir,
    transcriptPath: join(rootDir, "transcript.jsonl"),
    statePath: join(rootDir, "state.json"),
  };
}

export async function removeAutoReflectionPayload(
  agentId: string,
  conversationId: string,
  payloadPath: string,
): Promise<void> {
  try {
    const { rootDir } = getReflectionTranscriptPaths(agentId, conversationId);
    const name = basename(payloadPath);
    const directory = resolve(rootDir);
    const transcriptRoot = resolve(getTranscriptRoot());
    if (
      !/^payload-auto-[a-z0-9]{0,6}\.json$/.test(name) ||
      resolve(payloadPath) !== join(directory, name) ||
      dirname(dirname(directory)) !== transcriptRoot
    ) {
      return;
    }

    const canonicalRoot = await realpath(transcriptRoot);
    const expectedDirectory = join(
      canonicalRoot,
      basename(dirname(directory)),
      basename(directory),
    );
    if ((await realpath(directory)) === expectedDirectory) {
      await rm(join(expectedDirectory, name), { force: true });
    }
  } catch {}
}
