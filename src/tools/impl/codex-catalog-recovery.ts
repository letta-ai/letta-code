import type { CodexAppServerClient } from "./codex-app-server-client";
import {
  asRecord,
  errorMessage,
  readString,
} from "./codex-app-server-payloads";

export const CODEX_CONNECTION_ERROR =
  "Connect or reconnect ChatGPT in Letta, then retry Codex.";

async function shouldUseBundledCatalog(
  url: URL,
  headers: Headers,
  signal?: AbortSignal,
): Promise<boolean> {
  const timeout = AbortSignal.timeout(3000);
  let response: Response;
  try {
    response = await fetch(url, {
      headers,
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    signal?.throwIfAborted();
    return true;
  }
  if (response.ok || response.status < 400) {
    await response.body?.cancel();
    return false;
  }
  const body = asRecord(await response.json().catch(() => undefined));
  signal?.throwIfAborted();
  const code = readString(body?.error, "code") ?? readString(body, "code");
  if (code === "chatgpt_not_connected" || code === "chatgpt_reconnect_required")
    throw new Error(CODEX_CONNECTION_ERROR);
  return (
    response.status >= 500 ||
    code === "codex_api_key_catalog_unsupported" ||
    code === "chatgpt_catalog_unavailable"
  );
}

const BUNDLED_PREFIX = "letta_bundled_";

export function bundledProviderId(id: string): string {
  return BUNDLED_PREFIX + id;
}

export async function codexCatalogFallback(
  client: CodexAppServerClient,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  failure?: { error: unknown; resumeThreadId?: string; upstream?: string },
) {
  const upstream = failure?.upstream;
  let restoreProvider: string | undefined;
  if (
    failure &&
    !errorMessage(failure.error).includes("No models are available")
  ) {
    const data = asRecord(asRecord(failure.error)?.data);
    if (!failure.resumeThreadId || data?.type !== "modelProviderNotConfigured")
      return;
    restoreProvider = readString(data, "modelProvider");
    if (!restoreProvider?.startsWith(BUNDLED_PREFIX)) return;
  }
  const result = await client.requestOptional("config/read", {
    includeLayers: false,
  });
  const config = asRecord(result?.config);
  const resumed =
    config && failure?.resumeThreadId && !restoreProvider
      ? await client.requestOptional("thread/read", {
          threadId: failure.resumeThreadId,
          includeTurns: false,
        })
      : undefined;
  const id =
    readString(resumed?.thread, "modelProvider") ??
    readString(config, "model_provider");
  if (!id || !/^[\w-]+$/.test(id)) return;
  const providers = asRecord(config?.model_providers);
  const provider = asRecord(providers?.[id]);
  const catalog = readString(provider, "model_catalog_url");
  const base = readString(provider, "base_url");
  if (
    !provider ||
    !catalog ||
    !base ||
    !URL.canParse(catalog) ||
    !URL.canParse(upstream ?? base)
  )
    return;
  const url = new URL(catalog);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.origin !== new URL(upstream ?? base).origin
  )
    return;

  const origin = asRecord(
    asRecord(result?.origins)?.[`model_providers.${id}.model_catalog_url`],
  );
  const alias = bundledProviderId(id);
  if (restoreProvider && restoreProvider !== alias) return;
  const selected =
    !restoreProvider && readString(origin?.name, "type") === "sessionFlags"
      ? id
      : alias;
  if (selected !== id && providers?.[selected]) return;

  const headers = new Headers();
  const key = readString(provider, "env_key");
  if (key && env[key]) headers.set("Authorization", `Bearer ${env[key]}`);
  const prefix = `model_providers.${selected}`;
  const configArgs = [
    "-c",
    `model_provider=${JSON.stringify(selected)}`,
    "-c",
    `${prefix}={}`,
  ];
  for (const field of ["http_headers", "env_http_headers"]) {
    const entries: string[] = [];
    for (const [name, value] of Object.entries(
      asRecord(provider[field]) ?? {},
    )) {
      if (typeof value !== "string") continue;
      const resolved = field === "http_headers" ? value : env[value];
      if (resolved !== undefined) headers.set(name, resolved);
      entries.push(`${JSON.stringify(name)}=${JSON.stringify(value)}`);
    }
    if (entries.length)
      configArgs.push("-c", `${prefix}.${field}={${entries.join(",")}}`);
  }
  if (
    !restoreProvider &&
    !(await shouldUseBundledCatalog(url, headers, signal))
  )
    return;

  for (const [field, value] of Object.entries({
    name: provider.name ?? id,
    base_url: base,
    env_key: key,
    wire_api: provider.wire_api,
    requires_openai_auth: provider.requires_openai_auth,
    supports_websockets: provider.supports_websockets,
  })) {
    if (typeof value === "string" || typeof value === "boolean")
      configArgs.push("-c", `${prefix}.${field}=${JSON.stringify(value)}`);
  }
  return {
    configArgs,
    savedModel: readString(resumed?.thread, "model"),
    needsResumeModel:
      !!failure?.resumeThreadId && selected !== id && !restoreProvider,
  };
}
