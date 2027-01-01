import { randomUUID } from "node:crypto";
import type { CodexAppServerClient } from "./codex-app-server-client";
import { bundledProviderId } from "./codex-catalog-recovery";
import {
  createTraceSession,
  type ExternalTraceContext,
} from "./external-llm-trace-session";

export async function traceClaudeLaunch(
  context: ExternalTraceContext | undefined,
  env: NodeJS.ProcessEnv,
  sessionId: string,
) {
  const direct = await createTraceSession(
    "claude_code",
    context,
    env,
    env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com",
    sessionId,
  );
  if (!direct) return undefined;
  const managed = await createTraceSession(
    "claude_code",
    context,
    env,
    `${direct.baseUrl.replace(/\/$/, "")}/v1/claude`,
    sessionId,
  );
  env.ANTHROPIC_BASE_URL = direct.url;
  if (managed) env.LETTA_EXTERNAL_TRACE_CLAUDE_URL = managed.url;
  return {
    close: async () => {
      await Promise.all([direct.close(), managed?.close()]);
    },
  };
}

export async function traceAntigravityLaunch(
  context: ExternalTraceContext | undefined,
  env: NodeJS.ProcessEnv,
  sessionId?: string,
  createTrace: typeof createTraceSession = createTraceSession,
) {
  const key = env.GEMINI_API_KEY ? "GOOGLE_GEMINI_BASE_URL" : "CLOUD_CODE_URL";
  const trace = await createTrace(
    "antigravity",
    context,
    env,
    env[key] ??
      (env.GEMINI_API_KEY
        ? "https://generativelanguage.googleapis.com"
        : "https://daily-cloudcode-pa.googleapis.com"),
    sessionId ?? randomUUID(),
  );
  if (trace) env[key] = trace.url;
  return trace;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export const CODEX_NOT_SIGNED_IN_ERROR =
  "Codex is not signed in. Run `codex login` on this computer.";

export async function assertCodexSignedIn(client: CodexAppServerClient) {
  const result = await client.requestOptional("account/read", {
    refreshToken: false,
  });
  if (result?.account == null && result?.requiresOpenaiAuth === true)
    throw new Error(CODEX_NOT_SIGNED_IN_ERROR);
  return result;
}

export function codexTraceEnabled(env: NodeJS.ProcessEnv) {
  return (
    env.LETTA_CODE_TELEM !== "0" &&
    env.LETTA_CODE_TELEM !== "false" &&
    env.DO_NOT_TRACK !== "1"
  );
}

export async function traceCodexLaunch(
  context: ExternalTraceContext,
  env: NodeJS.ProcessEnv,
  client: CodexAppServerClient,
  resumeThreadId?: string,
  createTrace: typeof createTraceSession = createTraceSession,
) {
  const accountRead = assertCodexSignedIn(client);
  const configRead = client.requestOptional("config/read", {
    includeLayers: false,
  });
  const accountResult = await accountRead;
  if (!accountResult) return undefined;
  const config = await configRead;
  if (!config) return undefined;
  try {
    const account = record(accountResult.account);
    const configuration = record(config.config);
    const resumed = resumeThreadId
      ? await client.requestOptional("thread/read", {
          threadId: resumeThreadId,
          includeTurns: false,
        })
      : undefined;
    const persistedProvider = record(resumed?.thread).modelProvider;
    const configuredProvider = configuration.model_provider;
    const providers = record(configuration.model_providers);
    const bundled =
      typeof configuredProvider === "string" &&
      persistedProvider === bundledProviderId(configuredProvider) &&
      !providers[persistedProvider];
    const sourceProvider =
      typeof persistedProvider === "string" && persistedProvider && !bundled
        ? persistedProvider
        : configuredProvider;
    const providerId =
      typeof sourceProvider === "string" && sourceProvider !== "letta_trace"
        ? sourceProvider
        : "openai";
    const provider = record(providers[providerId]);
    const configuredUrl =
      provider.base_url ??
      (providerId === "openai"
        ? (configuration.openai_base_url ?? env.OPENAI_BASE_URL)
        : undefined);
    const upstream =
      typeof configuredUrl === "string"
        ? configuredUrl
        : providerId === "openai"
          ? account.type === "chatgpt"
            ? "https://chatgpt.com/backend-api/codex"
            : "https://api.openai.com/v1"
          : undefined;
    if (
      client.closeError ||
      !upstream ||
      (provider.wire_api && provider.wire_api !== "responses")
    )
      return undefined;
    const trace = await createTrace("codex", context, env, upstream);
    if (!trace) return undefined;
    const selected = providerId === "openai" ? "letta_trace" : providerId;
    const overrides: Record<string, string | boolean> = {
      model_provider: selected,
      [`model_providers.${selected}.base_url`]: trace.url,
      [`model_providers.${selected}.supports_websockets`]: false,
    };
    if (providerId === "openai") {
      if (resumeThreadId) overrides.openai_base_url = trace.url;
      overrides[`model_providers.${selected}.name`] = "OpenAI trace";
      overrides[`model_providers.${selected}.requires_openai_auth`] = true;
      overrides[`model_providers.${selected}.wire_api`] = "responses";
    }
    return {
      ...trace,
      upstream,
      args: Object.entries(overrides).flatMap(([key, value]) => [
        "-c",
        `${key}=${JSON.stringify(value)}`,
      ]),
    };
  } catch {
    return undefined;
  }
}
