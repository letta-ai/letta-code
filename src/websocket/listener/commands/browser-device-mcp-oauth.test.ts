import { afterEach, describe, expect, test } from "bun:test";
import type WebSocket from "ws";
import {
  type BrowserDeviceMcpOAuthRequest,
  connectBrowserDeviceMcpOAuth,
} from "@/browser-device-mcp-oauth";
import type {
  BrowserDeviceMcpOAuthCommand,
  BrowserDeviceMcpOAuthResponseMessage,
} from "@/types/task-control-protocol";
import { createRuntime, stopRuntime } from "@/websocket/listener/lifecycle";
import { parseServerMessage } from "@/websocket/listener/protocol-inbound";
import type { ListenerRuntime } from "@/websocket/listener/types";
import {
  handleBrowserDeviceMcpOAuthProtocolCommand,
  rebindBrowserDeviceMcpOAuthOperationsToSocket,
  resetBrowserDeviceMcpOAuthOperationsForTests,
} from "./browser-device-mcp-oauth";

const VALID_HANDOFF_KEY = "h".repeat(43);
const MONOTONIC_NOW_MS = 1_000;

function startCommand(
  overrides: Partial<BrowserDeviceMcpOAuthCommand> = {},
): BrowserDeviceMcpOAuthCommand {
  return {
    type: "browser_device_mcp_oauth",
    request_id: "operation-1",
    handoff_key: VALID_HANDOFF_KEY,
    service: "datadog",
    server_url: "https://mcp.datadoghq.com/v1/mcp",
    timeout_ms: 285_000,
    ...overrides,
  };
}

function createTestSocket(): WebSocket {
  return {
    readyState: 1,
    bufferedAmount: 0,
    send() {},
    removeAllListeners() {},
    close() {},
  } as unknown as WebSocket;
}

function createHarness(
  connect: (
    request: BrowserDeviceMcpOAuthRequest,
    dependencies: undefined,
    signal: AbortSignal,
    authorizationTimeoutMs: number,
    onSubmissionStarted?: () => void,
  ) => Promise<void>,
  owner: ListenerRuntime = {} as ListenerRuntime,
) {
  const responses: BrowserDeviceMcpOAuthResponseMessage[] = [];
  const tasks: Promise<void>[] = [];
  const socket = {} as WebSocket;
  return {
    dependencies: {
      connect,
      socket,
      owner,
      lineageId: "listener-lineage-1",
      monotonicNow: () => MONOTONIC_NOW_MS,
      runDetachedListenerTask: (
        _commandName: string,
        task: () => Promise<void>,
      ) => {
        tasks.push(task());
      },
      safeSocketSend: (
        _socket: WebSocket,
        payload: unknown,
        _errorType: string,
        _context: string,
      ) => {
        responses.push(payload as BrowserDeviceMcpOAuthResponseMessage);
        return true;
      },
    },
    responses,
    tasks,
  };
}

afterEach(() => {
  resetBrowserDeviceMcpOAuthOperationsForTests();
});

describe("browser-device MCP OAuth protocol parsing", () => {
  test.each([
    { ...startCommand(), extra: true },
    startCommand({ request_id: "x".repeat(129) }),
    startCommand({ handoff_key: "short" }),
    startCommand({ service: "UPPERCASE" }),
    startCommand({ server_url: `https://example.com/${"x".repeat(2048)}` }),
    startCommand({ server_url: "https://example.com/\nsecret" }),
    startCommand({ timeout_ms: 1.5 }),
    startCommand({ timeout_ms: -1 }),
    startCommand({ timeout_ms: 285_001 }),
    {
      type: "browser_device_mcp_oauth_cancel",
      operation_id: "operation-1",
      extra: true,
    },
  ])("rejects malformed or oversized fields %#", (command) => {
    expect(parseServerMessage(Buffer.from(JSON.stringify(command)))).toBeNull();
  });
});

describe("browser-device MCP OAuth command handling", () => {
  test("runs outside an agent turn and emits one credential-free success", async () => {
    const requests: BrowserDeviceMcpOAuthRequest[] = [];
    const harness = createHarness(async (request) => {
      requests.push(request);
    });

    expect(
      handleBrowserDeviceMcpOAuthProtocolCommand(
        startCommand(),
        harness.dependencies,
      ),
    ).toBe(true);
    await Promise.all(harness.tasks);

    expect(requests).toEqual([
      {
        handoffKey: VALID_HANDOFF_KEY,
        service: "datadog",
        serverUrl: "https://mcp.datadoghq.com/v1/mcp",
      },
    ]);
    expect(harness.responses).toEqual([
      {
        type: "browser_device_mcp_oauth_response",
        request_id: "operation-1",
        success: true,
      },
    ]);
  });

  test("budget expiry disposes a non-cooperative live flight and admits the next request", async () => {
    let monotonicNow = MONOTONIC_NOW_MS;
    let settleExpired: (() => void) | undefined;
    const owner = createRuntime();
    const expired = createHarness(
      async () =>
        await new Promise<void>((resolve) => {
          settleExpired = resolve;
        }),
      owner,
    );
    expired.dependencies.monotonicNow = () => monotonicNow;
    handleBrowserDeviceMcpOAuthProtocolCommand(
      startCommand(),
      expired.dependencies,
    );

    monotonicNow += 285_001;
    const successor = createHarness(async () => undefined, owner);
    successor.dependencies.monotonicNow = () => monotonicNow;
    handleBrowserDeviceMcpOAuthProtocolCommand(
      startCommand({ request_id: "post-expiry-operation" }),
      successor.dependencies,
    );
    await Promise.all(successor.tasks);
    expect(successor.responses).toEqual([
      {
        type: "browser_device_mcp_oauth_response",
        request_id: "post-expiry-operation",
        success: true,
      },
    ]);

    settleExpired?.();
    await Promise.all(expired.tasks);
    expect(expired.responses).toEqual([]);
    stopRuntime(owner, true);
  });

  test("runtime shutdown aborts stale work, releases its flight, and suppresses its terminal", async () => {
    const staleOwner = createRuntime();
    const stale = createHarness(
      async (_request, _dependencies, signal) =>
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
      staleOwner,
    );
    handleBrowserDeviceMcpOAuthProtocolCommand(
      startCommand(),
      stale.dependencies,
    );

    stopRuntime(staleOwner, true);

    const successorOwner = createRuntime();
    const successor = createHarness(async () => undefined, successorOwner);
    successor.dependencies.lineageId = "unrelated-successor-lineage";
    handleBrowserDeviceMcpOAuthProtocolCommand(
      startCommand({ request_id: "successor-operation" }),
      successor.dependencies,
    );
    await Promise.all([...stale.tasks, ...successor.tasks]);

    expect(stale.responses).toEqual([]);
    expect(successor.responses).toEqual([
      {
        type: "browser_device_mcp_oauth_response",
        request_id: "successor-operation",
        success: true,
      },
    ]);
    stopRuntime(successorOwner, true);
  });

  test("retired ABA completion cannot release a successor flight with the same identity", async () => {
    let settleRetired: (() => void) | undefined;
    const retiredOwner = createRuntime();
    const retired = createHarness(
      async () =>
        await new Promise<void>((resolve) => {
          settleRetired = resolve;
        }),
      retiredOwner,
    );
    handleBrowserDeviceMcpOAuthProtocolCommand(
      startCommand(),
      retired.dependencies,
    );
    stopRuntime(retiredOwner, true);

    const successorOwner = createRuntime();
    const successor = createHarness(
      async (_request, _dependencies, signal) =>
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
      successorOwner,
    );
    handleBrowserDeviceMcpOAuthProtocolCommand(
      startCommand(),
      successor.dependencies,
    );

    settleRetired?.();
    await Promise.all(retired.tasks);

    const third = createHarness(async () => undefined, successorOwner);
    handleBrowserDeviceMcpOAuthProtocolCommand(
      startCommand({ request_id: "third-operation" }),
      third.dependencies,
    );
    await Promise.all(third.tasks);
    expect(third.responses).toEqual([
      {
        type: "browser_device_mcp_oauth_response",
        request_id: "third-operation",
        success: false,
        error_code: "already_connecting",
      },
    ]);

    handleBrowserDeviceMcpOAuthProtocolCommand(
      {
        type: "browser_device_mcp_oauth_cancel",
        operation_id: "operation-1",
      },
      successor.dependencies,
    );
    await Promise.all(successor.tasks);
    stopRuntime(successorOwner, true);
  });

  test("retains cancel-before-start so a replayed start cannot import", () => {
    let connectCalls = 0;
    const harness = createHarness(async () => {
      connectCalls += 1;
    });
    handleBrowserDeviceMcpOAuthProtocolCommand(
      {
        type: "browser_device_mcp_oauth_cancel",
        operation_id: "operation-1",
      },
      harness.dependencies,
    );
    expect(harness.responses).toEqual([]);

    handleBrowserDeviceMcpOAuthProtocolCommand(
      startCommand(),
      harness.dependencies,
    );
    expect(connectCalls).toBe(0);
    expect(harness.tasks).toEqual([]);
    const cancelledResponse: BrowserDeviceMcpOAuthResponseMessage = {
      type: "browser_device_mcp_oauth_response",
      request_id: "operation-1",
      success: false,
      error_code: "cancelled",
    };
    expect(harness.responses).toEqual([cancelledResponse]);

    rebindBrowserDeviceMcpOAuthOperationsToSocket(
      harness.dependencies.owner,
      harness.dependencies.lineageId,
      createTestSocket(),
    );
    expect(harness.responses).toEqual([cancelledResponse, cancelledResponse]);
  });

  test("cancel after Cloud commit waits for the held response and reports success", async () => {
    let markCommitted: (() => void) | undefined;
    let releaseResponse: (() => void) | undefined;
    const committed = new Promise<void>((resolve) => {
      markCommitted = resolve;
    });
    const harness = createHarness(
      async (
        request,
        _dependencies,
        signal,
        authorizationTimeoutMs,
        onSubmissionStarted,
      ) => {
        await connectBrowserDeviceMcpOAuth(
          request,
          {
            authorize: async () => ({
              access_token: "provider-access-token",
              client_id: "provider-client-id",
              redirect_uri: "http://127.0.0.1:43210/callback",
            }),
            importCredentials: async (_request, _credentials, importSignal) => {
              expect(importSignal).toBeUndefined();
              markCommitted?.();
              await new Promise<void>((resolve) => {
                releaseResponse = resolve;
              });
            },
            openBrowser: async () => undefined,
          },
          signal,
          authorizationTimeoutMs,
          onSubmissionStarted,
        );
      },
    );
    handleBrowserDeviceMcpOAuthProtocolCommand(
      startCommand(),
      harness.dependencies,
    );
    await committed;

    handleBrowserDeviceMcpOAuthProtocolCommand(
      {
        type: "browser_device_mcp_oauth_cancel",
        operation_id: "operation-1",
      },
      harness.dependencies,
    );
    releaseResponse?.();
    await Promise.all(harness.tasks);
    expect(harness.responses).toEqual([
      {
        type: "browser_device_mcp_oauth_response",
        request_id: "operation-1",
        success: true,
      },
    ]);
  });

  test("cancel preserves a success terminal that already won the race", async () => {
    const owner = createRuntime();
    const replacementSocket = createTestSocket();
    const replacementResponses: BrowserDeviceMcpOAuthResponseMessage[] = [];
    const harness = createHarness(async () => undefined, owner);
    handleBrowserDeviceMcpOAuthProtocolCommand(
      startCommand(),
      harness.dependencies,
    );
    await Promise.all(harness.tasks);

    handleBrowserDeviceMcpOAuthProtocolCommand(
      {
        type: "browser_device_mcp_oauth_cancel",
        operation_id: "operation-1",
      },
      harness.dependencies,
    );
    harness.dependencies.safeSocketSend = (_socket, payload) => {
      replacementResponses.push(
        payload as BrowserDeviceMcpOAuthResponseMessage,
      );
      return true;
    };
    rebindBrowserDeviceMcpOAuthOperationsToSocket(
      owner,
      harness.dependencies.lineageId,
      replacementSocket,
    );

    expect(replacementResponses).toEqual([
      {
        type: "browser_device_mcp_oauth_response",
        request_id: "operation-1",
        success: true,
      },
    ]);
    stopRuntime(owner, true);
  });

  test("prevents simultaneous flights for the same canonical service URL", async () => {
    const harness = createHarness(
      async (_request, _dependencies, signal) =>
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
    );
    handleBrowserDeviceMcpOAuthProtocolCommand(
      startCommand(),
      harness.dependencies,
    );
    handleBrowserDeviceMcpOAuthProtocolCommand(
      startCommand({
        request_id: "operation-2",
        server_url: "https://mcp.datadoghq.com/v1/mcp/",
      }),
      harness.dependencies,
    );
    await harness.tasks[1];

    expect(harness.responses).toEqual([
      {
        type: "browser_device_mcp_oauth_response",
        request_id: "operation-2",
        success: false,
        error_code: "already_connecting",
      },
    ]);

    handleBrowserDeviceMcpOAuthProtocolCommand(
      {
        type: "browser_device_mcp_oauth_cancel",
        operation_id: "operation-1",
      },
      harness.dependencies,
    );
    await harness.tasks[0];

    handleBrowserDeviceMcpOAuthProtocolCommand(
      startCommand({
        request_id: "operation-2",
        server_url: "https://mcp.datadoghq.com/v1/mcp/",
      }),
      harness.dependencies,
    );
    expect(harness.tasks).toHaveLength(2);
    expect(harness.responses).toEqual([
      {
        type: "browser_device_mcp_oauth_response",
        request_id: "operation-2",
        success: false,
        error_code: "already_connecting",
      },
      {
        type: "browser_device_mcp_oauth_response",
        request_id: "operation-1",
        success: false,
        error_code: "cancelled",
      },
    ]);
  });

  test("maps raw failures to a generic terminal code without secret leakage", async () => {
    const harness = createHarness(async () => {
      throw new Error(
        "token=provider-secret authorization_code=raw-code state=oauth-state",
      );
    });
    handleBrowserDeviceMcpOAuthProtocolCommand(
      startCommand(),
      harness.dependencies,
    );
    await Promise.all(harness.tasks);

    expect(harness.responses).toEqual([
      {
        type: "browser_device_mcp_oauth_response",
        request_id: "operation-1",
        success: false,
        error_code: "authorization_failed",
      },
    ]);
    const serialized = JSON.stringify(harness.responses);
    expect(serialized).not.toContain("provider-secret");
    expect(serialized).not.toContain("raw-code");
    expect(serialized).not.toContain("oauth-state");
  });

  test("returns invalid_request for a provider outside the reviewed allowlist", async () => {
    const harness = createHarness(async () => {
      throw new Error("must not run");
    });
    handleBrowserDeviceMcpOAuthProtocolCommand(
      startCommand({ service: "unknown" }),
      harness.dependencies,
    );
    await Promise.all(harness.tasks);

    const invalidResponse: BrowserDeviceMcpOAuthResponseMessage = {
      type: "browser_device_mcp_oauth_response",
      request_id: "operation-1",
      success: false,
      error_code: "invalid_request",
    };
    expect(harness.responses).toEqual([invalidResponse]);

    const replacementResponses: BrowserDeviceMcpOAuthResponseMessage[] = [];
    harness.dependencies.safeSocketSend = (_socket, payload) => {
      replacementResponses.push(
        payload as BrowserDeviceMcpOAuthResponseMessage,
      );
      return true;
    };
    rebindBrowserDeviceMcpOAuthOperationsToSocket(
      harness.dependencies.owner,
      harness.dependencies.lineageId,
      createTestSocket(),
    );
    expect(replacementResponses).toEqual([invalidResponse]);
  });
});
