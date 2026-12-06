export function resolvePiRequestHeaders(input: {
  configuredHeaders: Record<string, string> | undefined;
  requestKind: "turn" | "compaction";
}): Record<string, string> {
  return {
    ...input.configuredHeaders,
    "x-letta-request-kind": input.requestKind,
  };
}
