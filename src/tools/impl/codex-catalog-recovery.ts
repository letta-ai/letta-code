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
  failure?: { error: unknown; resuming: boolean; upstream?: string },
) {
  const upstream = failure?.upstream;
  let restoreProvider: string | undefined;
  if (
    failure &&
    !errorMessage(failure.error).includes("No models are available")
  ) {
    const data = asRecord(asRecord(failure.error)?.data);
    if (!failure.resuming || data?.type !== "modelProviderNotConfigured")
      return;
    restoreProvider = readString(data, "modelProvider");
    if (!restoreProvider?.startsWith(BUNDLED_PREFIX)) return;
  }
  const result = await client.requestOptional("config/read", {
    includeLayers: false,
  });
  const config = asRecord(result?.config);
  const id = readString(config, "model_provider");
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
  const fallbackEnv = { ...env };
  const headerKeys = new Map<string, string>();
  for (const [name, value] of Object.entries(
    asRecord(provider.http_headers) ?? {},
  )) {
    if (typeof value !== "string") continue;
    headers.set(name, value);
    let variable = `LETTA_CODEX_HEADER_${headerKeys.size}`;
    while (variable in fallbackEnv) variable += "_";
    fallbackEnv[variable] = value;
    headerKeys.set(name, variable);
  }
  for (const [name, variable] of Object.entries(
    asRecord(provider.env_http_headers) ?? {},
  )) {
    if (typeof variable !== "string") continue;
    const value = env[variable];
    if (value) headers.set(name, value);
    headerKeys.set(name, variable);
  }
  if (
    !restoreProvider &&
    !(await shouldUseBundledCatalog(url, headers, signal))
  )
    return;

  const prefix = `model_providers.${selected}`;
  const configArgs = [
    "-c",
    `model_provider=${JSON.stringify(selected)}`,
    "-c",
    `${prefix}={}`,
  ];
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
  if (headerKeys.size) {
    const entries = Array.from(
      headerKeys,
      ([name, variable]) =>
        `${JSON.stringify(name)}=${JSON.stringify(variable)}`,
    );
    configArgs.push("-c", `${prefix}.env_http_headers={${entries.join(",")}}`);
  }
  return { configArgs, env: fallbackEnv, modelProvider: selected };
}
