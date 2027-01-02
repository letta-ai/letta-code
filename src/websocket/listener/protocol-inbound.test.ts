import { describe, expect, test } from "bun:test";
import { buildCompanionResults } from "@/agent/approval-execution";
import { normalizeApprovalResultsForPersistence } from "@/agent/approval-result-normalization";
import { executeExternalTool } from "@/tools/manager";
import {
  isCronPauseCommand,
  isCronResumeCommand,
} from "@/websocket/listener/cron-protocol-inbound";
import {
  isChannelAccountCreateCommand,
  isConnectProviderCommand,
  isUpdateModelCommand,
  parseServerMessage,
} from "@/websocket/listener/protocol-inbound";
import { validateResponseFormat } from "@/websocket/listener/structured-output";

describe("connect provider protocol", () => {
  test("rejects incomplete ChatGPT OAuth credentials", () => {
    expect(
      isConnectProviderCommand({
        type: "connect_provider",
        request_id: "request-1",
        target: "local",
        provider_id: "openai-codex-oauth",
        fields: {},
        oauth_config: {
          access_token: "access-token",
          id_token: "id-token",
          expires_at: 1_800_000_000_000,
        },
      }),
    ).toBe(false);
  });

  test("rejects subscription OAuth tokens that cannot be refreshed", () => {
    expect(
      isConnectProviderCommand({
        type: "connect_provider",
        request_id: "request-1",
        target: "local",
        provider_id: "xai",
        fields: {},
        oauth_config: {
          type: "oauth",
          access: "access-token",
          expires: 2_000_000_000_000,
        },
      }),
    ).toBe(false);
  });
});

describe("input protocol-inbound validators", () => {
  test("turn recovery ownership is an optional input envelope field", () => {
    const parse = (recovery_owner?: unknown) =>
      parseServerMessage(
        Buffer.from(
          JSON.stringify({
            type: "input",
            runtime: { agent_id: "agent-a", conversation_id: "conv-a" },
            recovery_owner,
            payload: { kind: "create_message", messages: [] },
          }),
        ),
      );
    expect(parse()?.type).toBe("input");
    for (const owner of ["listener", "sync"])
      expect(parse(owner)).toMatchObject({
        type: "input",
        recovery_owner: owner,
      });
    for (const invalid of [null, "other", true, {}])
      expect(parse(invalid)?.type).toBe("__invalid_input");
  });

  test("only explicit resume accepts a valid terminal consumer", () => {
    const sync = {
      type: "sync",
      runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
      terminal_consumer_id: "consumer-1",
    };
    const parse = (command: unknown) =>
      parseServerMessage(Buffer.from(JSON.stringify(command)));
    expect(parse(sync)).toBeNull();
    const resume = { ...sync, resume_interrupted_turn: true };
    expect(parse(resume)).toMatchObject(resume);
    expect(parse({ ...resume, terminal_consumer_id: "" })).toBeNull();
  });

  test("rejects invalid inline definitions on both input and interrupted-turn sync", () => {
    const runtime = { agent_id: "agent-1", conversation_id: "conv-1" };
    const parse = (command: unknown) =>
      parseServerMessage(Buffer.from(JSON.stringify(command)));
    for (const external_tools of [
      { tools: [] },
      { hash: " ", tools: [] },
      { hash: "v1", tools: [{ name: "missing_schema" }] },
      {
        hash: "v1",
        tools: [],
        capabilities: { external_tool_call_cancel: "yes" },
      },
    ]) {
      expect(
        parse({
          type: "input",
          runtime,
          payload: { kind: "create_message", messages: [], external_tools },
        })?.type,
      ).toBe("__invalid_input");
      expect(
        parse({
          type: "sync",
          runtime,
          resume_interrupted_turn: true,
          external_tools,
        }),
      ).toBeNull();
    }
    expect(
      parse({
        type: "sync",
        runtime,
        external_tools: { hash: "v1", tools: [] },
      }),
    ).toBeNull();
  });

  test("validates request-scoped response format contracts", () => {
    expect(validateResponseFormat(undefined)).toBeNull();
    expect(validateResponseFormat("json")).toBe(
      "response_format must be an object",
    );
    expect(validateResponseFormat({ type: "text" })).toBe(
      "response_format.type must be json_schema",
    );
    expect(
      validateResponseFormat({
        type: "json_schema",
        json_schema: { schema: { type: "object" } },
      }),
    ).toBeNull();
  });

  test("rejects a teleport continuation without source identity", () => {
    const parsed = parseServerMessage(
      Buffer.from(
        JSON.stringify({
          type: "input",
          runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
          payload: {
            kind: "teleport_continue",
            teleport_id: "teleport-1",
          },
        }),
      ),
    );

    expect(parsed?.type).toBe("__invalid_input");
  });

  test("accepts stored audio and inline video in a teleport continuation", async () => {
    const media = [
      {
        type: "audio",
        source: {
          type: "letta",
          media_type: "audio/ogg",
          message_media_key: "clip",
        },
      },
      {
        type: "video",
        source: { type: "base64", media_type: "video/mp4", data: "AA==" },
      },
    ];
    const result = await executeExternalTool(
      "call-1",
      "media",
      {},
      async () => ({ isError: false, content: media }),
    );
    const approvals = buildCompanionResults(
      [{ toolCallId: "call-1", result }],
      [],
    );
    const continuation = {
      approvals: normalizeApprovalResultsForPersistence(approvals),
    };
    const parsed = parseServerMessage(
      Buffer.from(
        JSON.stringify({
          type: "input",
          runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
          payload: {
            kind: "teleport_continue",
            teleport_id: "teleport-1",
            source: { device_id: "source", connection_name: "Source" },
            continuation,
          },
        }),
      ),
    );
    expect(parsed).toMatchObject({
      type: "input",
      payload: { continuation: { approvals: [{ tool_return: media }] } },
    });
  });

  test.each([
    {
      name: "audio missing base64 data",
      continuation: {
        approvals: [
          {
            tool_call_id: "call-1",
            status: "success",
            tool_return: [
              {
                type: "audio",
                source: { type: "base64", media_type: "audio/wav" },
              },
            ],
          },
        ],
      },
    },
    { name: "missing approvals", continuation: {} },
    { name: "non-array approvals", continuation: { approvals: {} } },
    {
      name: "malformed approval",
      continuation: { approvals: [{ status: "success", tool_return: "ok" }] },
    },
    {
      name: "malformed text content",
      continuation: {
        approvals: [
          {
            tool_call_id: "call-1",
            status: "success",
            tool_return: [{ type: "text", text: 42 }],
          },
        ],
      },
    },
    {
      name: "malformed image content",
      continuation: {
        approvals: [
          {
            tool_call_id: "call-1",
            status: "success",
            tool_return: [
              {
                type: "image",
                source: { type: "base64", media_type: "image/png" },
              },
            ],
          },
        ],
      },
    },
    {
      name: "approval with tool discriminant",
      continuation: {
        approvals: [{ tool_call_id: "call-1", approve: true, type: "tool" }],
      },
    },
    {
      name: "ToolReturn with approval discriminant",
      continuation: {
        approvals: [
          {
            tool_call_id: "call-1",
            type: "approval",
            status: "success",
            tool_return: "ok",
          },
        ],
      },
    },
    {
      name: "approval with malformed reason",
      continuation: {
        approvals: [{ tool_call_id: "call-1", approve: true, reason: 42 }],
      },
    },
    {
      name: "ToolReturn with malformed stdout",
      continuation: {
        approvals: [
          {
            tool_call_id: "call-1",
            status: "success",
            tool_return: "ok",
            stdout: ["line", 42],
          },
        ],
      },
    },
    {
      name: "ToolReturn with malformed stderr",
      continuation: {
        approvals: [
          {
            tool_call_id: "call-1",
            status: "success",
            tool_return: "ok",
            stderr: "not-an-array",
          },
        ],
      },
    },
    {
      name: "mixed approval and ToolReturn fields",
      continuation: {
        approvals: [
          {
            tool_call_id: "call-1",
            approve: true,
            status: "success",
            tool_return: "ok",
          },
        ],
      },
    },
    {
      name: "malformed transferred terminal consumer",
      continuation: {
        approvals: [],
        terminal_consumer_ids: ["consumer with spaces"],
      },
    },
  ])("rejects $name in a teleport continuation", ({ continuation }) => {
    const parsed = parseServerMessage(
      Buffer.from(
        JSON.stringify({
          type: "input",
          runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
          payload: {
            kind: "teleport_continue",
            teleport_id: "teleport-1",
            source: { device_id: "source", connection_name: "Source" },
            continuation,
          },
        }),
      ),
    );
    expect(parsed?.type).toBe("__invalid_input");
  });
});

describe("resume_queue protocol-inbound validators", () => {
  test("rejects resume_queue without a runtime scope", () => {
    expect(
      parseServerMessage(
        Buffer.from(
          JSON.stringify({ type: "resume_queue", request_id: "resume-1" }),
        ),
      ),
    ).toBeNull();
  });
});

describe("cron pause protocol-inbound validators", () => {
  test("rejects malformed pause and resume commands", () => {
    expect(
      isCronPauseCommand({
        type: "cron_pause",
        request_id: "pause-1",
      }),
    ).toBe(false);
    expect(
      isCronResumeCommand({
        type: "cron_resume",
        request_id: "resume-1",
        task_id: "task-1",
        scheduled_for: null,
      }),
    ).toBe(false);
  });
});

describe("update model protocol-inbound validator", () => {
  const base = {
    type: "update_model",
    request_id: "model-1",
    runtime: { agent_id: "agent-1", conversation_id: "default" },
  };

  test("rejects unknown effort values", () => {
    expect(
      isUpdateModelCommand({
        ...base,
        payload: { model_handle: "proxy/model", reasoning_effort: "ultra" },
      }),
    ).toBe(false);
  });
});

describe("agent/conversation management protocol-inbound validators", () => {
  test.each([
    {
      type: "agent_picker_page",
      request_id: "picker",
      collection: "shared",
      after: "cursor",
      query: "test",
    },
    {
      type: "list_memory",
      request_id: "memory",
      agent_id: "agent-1",
      include_frontmatter: true,
    },
    { type: "agent_picker_page", request_id: "picker", collection: "local" },
    { type: "agent_picker_unpin", request_id: "unpin", agent_id: "agent-1" },
  ])("accepts $type", (message) => {
    const parsed = parseServerMessage(Buffer.from(JSON.stringify(message)));
    expect(parsed).toEqual(message);
  });

  test.each([
    { type: "runtime_start", request_id: "r0", create_agent: { body: [] } },
    {
      type: "runtime_start",
      request_id: "r0",
      agent_id: "agent-1",
      create_conversation: [],
    },
    {
      type: "runtime_start",
      request_id: "r0",
      agent_id: "agent-1",
      conversation_source_tags: ["channel:slack", 42],
    },
    {
      type: "runtime_start",
      request_id: "r0",
      agent_id: "agent-1",
      mode: "bad",
    },
    {
      type: "runtime_start",
      request_id: "r0",
      agent_id: "agent-1",
      skill_sources: ["bundled", "invalid"],
    },
    {
      type: "runtime_start",
      request_id: "r0",
      agent_id: "agent-1",
      preserve_skill_sources: "yes",
    },
    {
      type: "runtime_start",
      request_id: "r0",
      agent_id: "agent-1",
      preserve_external_tools: "yes",
    },
    {
      type: "runtime_start",
      request_id: "r0",
      agent_id: "agent-1",
      client_info: { title: "missing name" },
    },
    {
      type: "runtime_start",
      request_id: "r0",
      agent_id: "agent-1",
      external_tools: [{ tools: [{ name: "bad" }] }],
    },
    {
      type: "runtime_start",
      request_id: "r0",
      agent_id: "agent-1",
      tool_policy: { toolset: { base: "bad" }, allowlist: ["Read", 42] },
    },
    {
      type: "runtime_start",
      request_id: "r0",
      agent_id: "agent-1",
      tool_policy: { foreground_yield_ms: "5000" },
    },
    {
      type: "runtime_start",
      request_id: "r0",
      agent_id: "agent-1",
      tool_policy: { foreground_yield_ms: -1 },
    },
    {
      type: "external_tool_call_response",
      request_id: "ext-1",
      result: { content: "not-array" },
    },
    {
      type: "runtime_external_tools_update",
      request_id: "tools-empty-runtime-list",
      updates: [{ runtimes: [], external_tools: [] }],
    },
    {
      type: "runtime_external_tools_update",
      request_id: "tools-duplicate-runtime",
      updates: [
        {
          runtimes: [{ agent_id: "agent-1", conversation_id: "conv-1" }],
          external_tools: [],
        },
        {
          runtimes: [{ agent_id: "agent-1", conversation_id: "conv-1" }],
          external_tools: [],
        },
      ],
    },
    {
      type: "runtime_external_tools_update",
      request_id: "tools-invalid-definition",
      updates: [
        {
          runtimes: [{ agent_id: "agent-1", conversation_id: "conv-1" }],
          external_tools: [{ tools: [{ name: "missing schema" }] }],
        },
      ],
    },
    {
      type: "create_agent",
      request_id: "create-bad-tags",
      personality: "tutorial",
      tags: ["origin:onboarding", 1],
    },
    {
      type: "list_memory",
      request_id: "memory",
      agent_id: "agent-1",
      include_frontmatter: "yes",
    },
    { type: "agent_picker_page", request_id: "picker", collection: "invalid" },
    { type: "agent_picker_unpin", request_id: "unpin", agent_id: "" },
    { type: "agent_list", request_id: "r1", query: "bad" },
    { type: "agent_retrieve", request_id: "r2" },
    { type: "agent_create", request_id: "r3", body: null },
    { type: "agent_update", request_id: "r4", agent_id: "agent-1" },
    { type: "agent_delete", request_id: "r5" },
    { type: "conversation_list", request_id: "r4", query: [] },
    { type: "conversation_retrieve", request_id: "r5" },
    { type: "conversation_create", request_id: "r6", body: "bad" },
    { type: "conversation_update", request_id: "r7", body: {} },
    {
      type: "conversation_recompile",
      request_id: "r8",
      conversation_id: "conv-1",
      body: [],
    },
    {
      type: "conversation_fork",
      request_id: "r9",
      conversation_id: "conv-1",
      body: [],
    },
    {
      type: "conversation_fork",
      request_id: "r9",
      conversation_id: "conv-1",
      body: { message_id: 123 },
    },
    {
      type: "conversation_fork",
      request_id: "r9",
      conversation_id: "conv-1",
      body: { message_id: "" },
    },
    {
      type: "conversation_fork",
      request_id: "r9",
      conversation_id: "conv-1",
      body: { hidden: "yes" },
    },
    {
      type: "conversation_messages_list",
      request_id: "r10",
      conversation_id: "conv-1",
      query: "bad",
    },
    {
      type: "conversation_compact",
      request_id: "r11",
      conversation_id: "conv-1",
      body: [],
    },
  ])("rejects invalid $type", (message) => {
    const parsed = parseServerMessage(Buffer.from(JSON.stringify(message)));
    expect(parsed).toBeNull();
  });
});

describe("discord protocol-inbound validators", () => {
  test("discord account create rejects legacy top-level plugin fields", () => {
    const msg = {
      type: "channel_account_create",
      channel_id: "discord",
      request_id: "r1",
      account: { token: "test-token" },
    };
    expect(isChannelAccountCreateCommand(msg)).toBe(false);
  });
});
