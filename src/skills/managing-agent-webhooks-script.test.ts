import { describe, expect, test } from "bun:test";
import {
  parseAgentWebhookArgs,
  runAgentWebhookCli,
  safeAgentWebhook,
} from "@/skills/builtin/letta/managing-agent-webhooks/scripts/manage-agent-webhooks.mjs";

async function withWebhookEnvironment<T>(
  values: Record<string, string | undefined>,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = Object.fromEntries(
    Object.keys(values).map((key) => [key, process.env[key]]),
  );
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await operation();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("managing-agent-webhooks helper", () => {
  test("rejects management of another active agent", () => {
    expect(() =>
      parseAgentWebhookArgs(["list", "--agent-id", "agent-other"]),
    ).toThrow("Unsupported option --agent-id for list");
  });

  test("rejects unknown, duplicate, and payload-in-argv options", () => {
    expect(() =>
      parseAgentWebhookArgs([
        "create",
        "--name",
        "Build events",
        "--prepromt",
        "typo",
        "--public",
      ]),
    ).toThrow("Unsupported option --prepromt for create");
    expect(() =>
      parseAgentWebhookArgs([
        "create",
        "--name",
        "one",
        "--name",
        "two",
        "--public",
      ]),
    ).toThrow("Duplicate option --name");
    expect(() =>
      parseAgentWebhookArgs([
        "test",
        "--webhook-id",
        "webhook-agent-1",
        "--payload-json",
        "{}",
        "--confirm",
      ]),
    ).toThrow("Unsupported option --payload-json for test");
  });

  test("redacts one-time credentials and the internal slug", () => {
    expect(
      safeAgentWebhook({
        authorization_header: "Basic do-not-print",
        id: "webhook-agent-1",
        name: "Build events",
        safe_message: "must-not-pass-through",
        items: ["must-not-pass-through"],
        webhook_slug: "private-slug",
        webhook_url: "https://api.example.test/v1/agent-webhooks/private-slug",
      }),
    ).toEqual({
      id: "webhook-agent-1",
      name: "Build events",
      webhook_url: "https://api.example.test/v1/agent-webhooks/private-slug",
    });
  });

  test("requires confirmation before a test can make a request", async () => {
    await withWebhookEnvironment(
      {
        AGENT_ID: "agent-current",
        LETTA_API_KEY: "dummy-secret",
        LETTA_BASE_URL: "http://127.0.0.1:1",
      },
      async () => {
        await expect(
          runAgentWebhookCli(["test", "--webhook-id", "webhook-agent-1"]),
        ).rejects.toThrow("Testing a webhook requires --confirm");
      },
    );
  });

  test("requires credential output only for generated secure creation", async () => {
    await withWebhookEnvironment(
      {
        AGENT_ID: "agent-current",
        LETTA_API_KEY: "dummy-secret",
        LETTA_BASE_URL: "http://127.0.0.1:1",
      },
      async () => {
        await expect(
          runAgentWebhookCli([
            "create",
            "--name",
            "Secured events",
            "--secure",
          ]),
        ).rejects.toThrow(
          "Generated credentials require --credential-output <path>",
        );
        await expect(
          runAgentWebhookCli([
            "create",
            "--name",
            "Public events",
            "--public",
            "--credential-output",
            "/tmp/should-not-exist.json",
          ]),
        ).rejects.toThrow("--credential-output is valid only with --secure");
      },
    );
  });
});
