import { expect, test } from "bun:test";
import { traceAntigravityLaunch } from "./external-llm-trace-launch";

test.each([
  [{}, "CLOUD_CODE_URL", "https://daily-cloudcode-pa.googleapis.com"],
  [
    {
      GEMINI_API_KEY: "",
      CLOUD_CODE_URL: "https://example.com",
      GOOGLE_GEMINI_BASE_URL: "https://example.org",
    },
    "CLOUD_CODE_URL",
    "https://example.com",
  ],
  [
    { GEMINI_API_KEY: "test", CLOUD_CODE_URL: "https://example.com" },
    "GOOGLE_GEMINI_BASE_URL",
    "https://generativelanguage.googleapis.com",
  ],
] as const)(
  "routes Antigravity through %s",
  async (originalEnv, key, upstream) => {
    const env = { ...originalEnv };
    const url = "http://127.0.0.1:1234/proxy";
    await traceAntigravityLaunch(
      {
        parent_agent_id: "agent",
        parent_conversation_id: "conversation",
        task_id: "task",
      },
      env,
      "session",
      async (_harness, _context, _env, target) => {
        expect(target).toBe(upstream);
        return {
          url,
          baseUrl: "https://api.letta.com",
          close: async () => {},
          setSessionId: () => {},
        };
      },
    );
    expect(env).toEqual({ ...originalEnv, [key]: url });
  },
);
