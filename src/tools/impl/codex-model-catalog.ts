import { asRecord, readString } from "./codex-app-server-payloads";

type ModelCatalogClient = {
  request(
    method: "model/list",
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
};

export async function readCodexModelCatalog(
  client: ModelCatalogClient,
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

export async function resolveCodexReasoningEffort(
  client: ModelCatalogClient,
  model: string | undefined,
  requested: string | undefined,
  modelProvider: string | undefined,
): Promise<string | undefined> {
  if (!model) return requested;
  const models = await readCodexModelCatalog(client, {
    includeHidden: true,
    modelProvider,
  }).catch(() => []);
  const entry = models
    .map(asRecord)
    .find((item) => item?.model === model || item?.id === model);
  if (!Array.isArray(entry?.supportedReasoningEfforts)) return requested;
  const supported = entry.supportedReasoningEfforts.map((option) =>
    readString(option, "reasoningEffort"),
  );
  if (requested && !supported.includes(requested)) {
    throw new Error(
      `Codex model ${model} does not support reasoning_effort "${requested}".`,
    );
  }
  return requested ?? (supported.includes("high") ? "high" : undefined);
}
