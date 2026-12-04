import type { RuntimeContextSnapshot } from "@/runtime-context";

type McpOriginatorTokenResolver = (
  superRunId: string | null | undefined,
) => Promise<string | undefined>;

const RESOLVER_KEY = Symbol.for("@letta/mcpOriginatorTokenResolver");

type GlobalWithMcpOriginatorResolver = typeof globalThis & {
  [RESOLVER_KEY]?: McpOriginatorTokenResolver;
};

export function registerMcpOriginatorTokenResolver(
  resolver: McpOriginatorTokenResolver,
): void {
  (globalThis as GlobalWithMcpOriginatorResolver)[RESOLVER_KEY] = resolver;
}

export function getMcpOriginatorRunId(
  context: RuntimeContextSnapshot | undefined,
) {
  return context?.resolveMcpOriginatorSuperRunId
    ? context.resolveMcpOriginatorSuperRunId()
    : context?.mcpOriginatorSuperRunId;
}

export async function resolveMcpOriginatorToken(
  superRunId: string | null | undefined,
): Promise<string | undefined> {
  return (globalThis as GlobalWithMcpOriginatorResolver)[RESOLVER_KEY]?.(
    superRunId,
  );
}
