import type { CodexAppServerClient } from "./codex-app-server-client";
import { asRecord, readString } from "./codex-app-server-payloads";

export async function readCodexModelCatalog(
  client: CodexAppServerClient,
  options: { includeHidden?: boolean; modelProvider?: string } = {},
): Promise<unknown[]> {
  const models: unknown[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.request("model/list", {
      ...options,
      cursor,
      limit: 100,
    });
    if (!Array.isArray(page.data))
      throw new Error("Codex did not return a model catalog");
    models.push(...page.data);
    cursor = readString(page, "nextCursor");
    if (cursor && cursors.has(cursor))
      throw new Error("Codex repeated a model catalog cursor");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return models;
}

const CODEX_REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
];

export function isKnownCodexReasoningEffort(effort: string): boolean {
  return CODEX_REASONING_EFFORTS.includes(effort);
}

interface CodexReasoningEfforts {
  model: string;
  supported: string[];
}

export async function readCodexReasoningEfforts(
  client: CodexAppServerClient,
  model?: string,
  modelProvider?: string,
): Promise<CodexReasoningEfforts> {
  const models = await readCodexModelCatalog(client, {
    includeHidden: true,
    modelProvider,
  });
  const entry = models.map(asRecord).find((item) => {
    if (!item) return false;
    return model === undefined
      ? item.isDefault === true
      : item.model === model || item.id === model;
  });
  return {
    model:
      model ??
      readString(entry, "model") ??
      readString(entry, "id") ??
      "default model",
    supported: Array.isArray(entry?.supportedReasoningEfforts)
      ? entry.supportedReasoningEfforts
          .map((option) => readString(option, "reasoningEffort"))
          .filter((effort) => effort !== undefined)
      : CODEX_REASONING_EFFORTS,
  };
}

export function assertCodexReasoningEffort(
  effort: string,
  { model, supported }: CodexReasoningEfforts,
): void {
  if (!supported.includes(effort))
    throw new Error(
      `Codex model ${model} does not support reasoning_effort ${JSON.stringify(effort)}. Supported values are ${supported.join(", ") || "(none)"}.`,
    );
}
