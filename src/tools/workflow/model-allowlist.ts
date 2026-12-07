export const WORKFLOW_ALLOWED_MODELS_ENV = "LETTA_WORKFLOW_ALLOWED_MODELS";

export async function resolveWorkflowModelAllowlist(
  raw: string | undefined,
  orchestratorModel: () => Promise<string | null>,
  resolveModel: (identifier: string) => string | null,
): Promise<string[] | undefined> {
  if (raw === undefined) return undefined;
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    const model = await orchestratorModel();
    if (!model) {
      throw new Error(
        "Could not resolve the orchestrator model for the worker model allowlist.",
      );
    }
    return [model];
  }
  return entries.map((entry) => {
    const handle = resolveModel(entry);
    if (!handle) {
      throw new Error(
        `Unknown allowed worker model "${entry}". Run \`letta model list\` for valid handles.`,
      );
    }
    return handle;
  });
}

export function assertWorkflowModelAllowed(
  model: string,
  allowedModels: readonly string[] | undefined,
  requested?: string,
): void {
  if (!allowedModels || allowedModels.includes(model)) return;
  const name =
    requested && requested !== model ? `${requested} (${model})` : model;
  throw new Error(
    `Worker model "${name}" is not allowed. Allowed worker models: ${allowedModels.join(", ")}.`,
  );
}
