import type {
  ListenerRuntime,
  StartListenerOptions,
  StartupIngressOwner,
} from "./types";

export function resolveStartupLineageId(
  runtime: ListenerRuntime,
  opts: Pick<StartListenerOptions, "connectionId" | "replacement">,
): string {
  return (
    runtime.connections.get(opts.connectionId)?.startupOwner.lineageId ??
    opts.replacement?.lineageId ??
    opts.connectionId
  );
}

export function reserveStartupIngressOwner(
  runtime: ListenerRuntime,
  opts: Pick<
    StartListenerOptions,
    "connectionId" | "replacement" | "connectionIdCanResume"
  >,
): StartupIngressOwner {
  const lineageId = resolveStartupLineageId(runtime, opts);
  const generation =
    (runtime.startupGenerationByLineage.get(lineageId) ??
      opts.replacement?.generation ??
      0) + 1;
  runtime.startupGenerationByLineage.set(lineageId, generation);
  return {
    lineageId,
    generation,
    handoffEnabled: opts.connectionIdCanResume !== false,
  };
}
