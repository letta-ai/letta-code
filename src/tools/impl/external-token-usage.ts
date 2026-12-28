import { isRecord } from "@/utils/type-guards";

export function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

export function claudeTotalTokens(usage: unknown): number | undefined {
  if (!isRecord(usage)) return;
  const total = tokenCount(usage.total_tokens);
  if (total !== undefined) return total;
  const input = tokenCount(usage.input_tokens);
  const output = tokenCount(usage.output_tokens);
  if (input === undefined || output === undefined) return;
  return tokenCount(
    input +
      output +
      (tokenCount(usage.cache_read_input_tokens) ?? 0) +
      (tokenCount(usage.cache_creation_input_tokens) ?? 0),
  );
}
