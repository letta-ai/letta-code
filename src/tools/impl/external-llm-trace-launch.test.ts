import { expect, test } from "bun:test";
import { traceAntigravityLaunch } from "./external-llm-trace-launch";

test.each([
  {},
  { GEMINI_API_KEY: "", GOOGLE_GEMINI_BASE_URL: "https://example.com" },
])(
  "skips Antigravity tracing in personal OAuth mode with env %j",
  async (originalEnv) => {
    const env = { ...originalEnv };
    const trace = await traceAntigravityLaunch(
      {
        parent_agent_id: "agent",
        parent_conversation_id: "conversation",
        task_id: "task",
      },
      env,
      "session",
      async () => {
        throw new Error("Personal OAuth attempted to start a trace proxy");
      },
    );
    expect(trace).toBeUndefined();
    expect(env).toEqual(originalEnv);
  },
);
