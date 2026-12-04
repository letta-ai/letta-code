import type { RuntimeContextSnapshot } from "@/runtime-context";

type McpOriginatorTokenResolver = (
  superRunId: string | null | undefined,
) => Promise<string | undefined>;

const RESOLVER_KEY = Symbol.for("@letta/mcpOriginatorTokenResolver");

type GlobalWithMcpOriginatorResolver = typeof globalThis & {
  [RESOLVER_KEY]?: {
    resolve: McpOriginatorTokenResolver;
    hasToken: (superRunId: string) => boolean;
  };
};

export function registerMcpOriginatorTokenResolver(
  resolve: McpOriginatorTokenResolver,
  hasToken: (superRunId: string) => boolean,
): void {
  (globalThis as GlobalWithMcpOriginatorResolver)[RESOLVER_KEY] = {
    resolve,
    hasToken,
  };
}

export function getMcpOriginatorRunId(
  context: RuntimeContextSnapshot | undefined,
) {
  return context?.resolveMcpOriginatorSuperRunId
    ? context.resolveMcpOriginatorSuperRunId()
    : context?.mcpOriginatorSuperRunId;
}

export function hasMcpOriginatorToken(superRunId: string): boolean {
  return (
    (globalThis as GlobalWithMcpOriginatorResolver)[RESOLVER_KEY]?.hasToken(
      superRunId,
    ) ?? false
  );
}

export async function resolveMcpOriginatorToken(
  superRunId: string | null | undefined,
): Promise<string | undefined> {
  return (globalThis as GlobalWithMcpOriginatorResolver)[RESOLVER_KEY]?.resolve(
    superRunId,
  );
}
