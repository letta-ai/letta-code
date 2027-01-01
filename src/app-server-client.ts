import type { ClientRequest, IncomingMessage } from "node:http";
import { isAppServerInfoResponseMessage } from "./types/app-server-info";

export type { AppServerInfoResponseMessage } from "./types/app-server-info";
export { isAppServerInfoResponseMessage } from "./types/app-server-info";

import type {
  AbortMessageCommand,
  AbortMessageResponseMessage,
  AppServerInfoResponseMessage,
  AppServerProtocolCommand,
  AppServerProtocolMessage,
  ConversationListCommand,
  ConversationListResponseMessage,
  ExternalToolCallRequestMessage,
  ExternalToolCallResult,
  InputAcceptedResponseMessage,
  InputBatchAcceptedResponseMessage,
  InputBatchCommand,
  InputCommand,
  LaunchSubagentCommand,
  LaunchSubagentResponse,
  MonitorStopCommand,
  MonitorStopResponse,
  ReadSubagentEventsCommand,
  ReadSubagentEventsResponse,
  ResumeQueueCommand,
  ResumeQueueResponseMessage,
  RuntimeExternalToolsUpdateCommand,
  RuntimeExternalToolsUpdateResponseMessage,
  RuntimeStartCommand,
  RuntimeStartResponseMessage,
  SubagentMessageCommand,
  SubagentMessageResponse,
  SubagentStopCommand,
  SubagentStopResponse,
  SyncCommand,
  SyncResponseMessage,
  WsProtocolMessage,
} from "./types/app-server-protocol";

export type AppServerChannel = "control" | "stream";

export type AppServerRawCommand = Record<string, unknown> & {
  type: string;
  request_id?: string;
};

export type AppServerRawResponse = Record<string, unknown> & {
  type: string;
  request_id?: string;
};

export type AppServerSendCommand =
  | AppServerProtocolCommand
  | AppServerRawCommand;

export type AppServerMessageHandler = (
  message: WsProtocolMessage,
  channel: AppServerChannel,
) => void;

export type AppServerSendHandler = (command: AppServerSendCommand) => void;

export interface AppServerDisconnectEvent {
  channel: AppServerChannel;
  event: unknown;
}

export type AppServerDisconnectHandler = (
  disconnect: AppServerDisconnectEvent,
) => void;

export type AppServerExternalToolCallHandler = (
  request: ExternalToolCallRequestMessage,
) => Promise<ExternalToolCallResult> | ExternalToolCallResult;

export interface AppServerSocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
  on?(type: string, listener: (event: unknown) => void): void;
  off?(type: string, listener: (event: unknown) => void): void;
  once?(type: string, listener: (event: unknown) => void): void;
}

export interface AppServerSocketOptions {
  headers?: Record<string, string>;
}

export type AppServerSocketConstructor = new (
  url: string,
  options?: AppServerSocketOptions,
) => AppServerSocketLike;

export interface AppServerClientOptions {
  url: string;
  authToken?: string;
  WebSocket?: AppServerSocketConstructor;
  requestTimeoutMs?: number;
}

export interface AppServerRequestOptions<
  TMessage extends AppServerProtocolMessage,
> {
  timeoutMs?: number;
  predicate?: (message: AppServerProtocolMessage) => message is TMessage;
}

export type AppServerRequestCommand = Extract<
  AppServerProtocolCommand,
  { request_id?: string }
>;

export type AppServerRequestCommandWithId = AppServerRequestCommand & {
  request_id: string;
};

export type AppServerRequestBody = Record<string, unknown> & {
  request_id?: string;
};

export interface AppServerRawRequestOptions<
  TResponse extends AppServerRawResponse,
> {
  timeoutMs?: number;
  predicate: (message: unknown) => message is TResponse;
}

type RequestOptions = Omit<
  AppServerRequestOptions<AppServerProtocolMessage>,
  "predicate"
>;

type PendingRequest = {
  resolve: (message: AppServerProtocolMessage) => void;
  reject: (error: Error) => void;
  predicate?: (message: AppServerProtocolMessage) => boolean;
  timeout: ReturnType<typeof setTimeout>;
};

export class AppServerRequestTimeoutError extends Error {
  constructor(requestId: string) {
    super(`Timed out waiting for ${requestId}`);
    this.name = "AppServerRequestTimeoutError";
  }
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const WEBSOCKET_OPEN_STATE = 1;

function getGlobalWebSocket(): AppServerSocketConstructor | undefined {
  return (globalThis as { WebSocket?: AppServerSocketConstructor }).WebSocket;
}

function normalizeBaseUrl(url: string): URL {
  const parsed = new URL(url);
  if (parsed.protocol === "http:") parsed.protocol = "ws:";
  if (parsed.protocol === "https:") parsed.protocol = "wss:";
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error(`Unsupported app-server URL protocol: ${parsed.protocol}`);
  }
  if (!parsed.pathname || parsed.pathname === "/") {
    parsed.pathname = "/ws";
  }
  return parsed;
}

export function resolveAppServerUrl(url: string): string {
  const parsed = normalizeBaseUrl(url);
  parsed.searchParams.delete("channel");
  return parsed.toString();
}

export function resolveAppServerChannelUrl(
  url: string,
  _channel: AppServerChannel,
): string {
  return resolveAppServerUrl(url);
}

function attachSocketListener(
  socket: AppServerSocketLike,
  type: string,
  listener: (event: unknown) => void,
): () => void {
  if (socket.addEventListener && socket.removeEventListener) {
    socket.addEventListener(type, listener);
    return () => socket.removeEventListener?.(type, listener);
  }

  if (socket.on) {
    socket.on(type, listener);
    return () => socket.off?.(type, listener);
  }

  throw new Error("WebSocket implementation does not support event listeners");
}

function onceSocketEvent(
  socket: AppServerSocketLike,
  type: string,
  listener: (event: unknown) => void,
): () => void {
  if (socket.once) {
    socket.once(type, listener);
    return () => socket.off?.(type, listener);
  }

  let detach = () => {};
  detach = attachSocketListener(socket, type, (event) => {
    detach();
    listener(event);
  });
  return detach;
}

function waitForSocketOpen(
  socket: AppServerSocketLike,
  timeoutMs: number,
): Promise<void> {
  if (socket.readyState === WEBSOCKET_OPEN_STATE) {
    return Promise.resolve();
  }

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const resolve = () => {
      if (settled) return;
      settled = true;
      resolvePromise();
    };
    const reject = (error: Error) => {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    };
    let detachOpen = () => {};
    let detachError = () => {};
    let detachClose = () => {};
    let detachResponse = () => {};
    let detachBody = () => {};
    let upgradeRejected = false;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            cleanup();
            reject(
              new Error(
                `App-server WebSocket failed to open: timed out after ${timeoutMs}ms`,
              ),
            );
          }, timeoutMs)
        : undefined;
    const cleanup = () => {
      clearTimeout(timer);
      detachOpen();
      detachError();
      detachClose();
      detachResponse();
      detachBody();
    };
    detachOpen = onceSocketEvent(socket, "open", () => {
      cleanup();
      resolve();
    });
    if (socket.on) {
      const onResponse = (_request: unknown, response?: IncomingMessage) => {
        if (!response) return;
        upgradeRejected = true;
        const request = _request as ClientRequest;
        let body = Buffer.alloc(0);
        let finished = false;
        const finish = () => {
          if (finished) return;
          detachBody();
          const detail = body.toString("utf8").trim();
          reject(
            new Error(
              `App-server WebSocket failed to open: HTTP ${response.statusCode}${detail ? `: ${detail}` : ""}`,
            ),
          );
          detachOpen();
          detachResponse();
          request.once("close", cleanup);
          request.abort();
        };
        const onData = (chunk: Buffer | string) => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          body = Buffer.concat([body, bytes.subarray(0, 2048 - body.length)]);
          if (body.length >= 2048) finish();
        };
        const timeout = setTimeout(finish, 1000);
        detachBody = () => {
          finished = true;
          clearTimeout(timeout);
          response.off("data", onData);
          response.off("end", finish);
          response.off("error", finish);
          response.off("close", finish);
        };
        response.on("data", onData);
        response.on("end", finish);
        response.on("error", finish);
        response.on("close", finish);
      };
      socket.on("unexpected-response", onResponse);
      detachResponse = () => socket.off?.("unexpected-response", onResponse);
    }
    detachError = onceSocketEvent(socket, "error", (event) => {
      const detail = socketErrorDetail(event);
      if (detail === null) return;
      cleanup();
      reject(new Error(`App-server WebSocket failed to open: ${detail}`));
    });
    detachClose = onceSocketEvent(socket, "close", (event) => {
      if (upgradeRejected) return;
      cleanup();
      const reason =
        event && typeof event === "object"
          ? Reflect.get(event, "reason")
          : null;
      reject(
        new Error(
          `App-server WebSocket failed to open: ${typeof reason === "string" && reason ? reason : "closed before opening"}`,
        ),
      );
    });
  });
}

function socketErrorDetail(event: unknown): string | null {
  if (event instanceof Error) return event.message || null;
  if (event && typeof event === "object") {
    const error = Reflect.get(event, "error");
    if (error instanceof Error && error.message) return error.message;
    const message = Reflect.get(event, "message");
    if (typeof message === "string" && message) return message;
  }
  return typeof event === "string" && event ? event : null;
}

function rawEventData(event: unknown): unknown {
  if (event && typeof event === "object" && "data" in event) {
    return (event as { data: unknown }).data;
  }
  return event;
}

function messageDataToString(data: unknown): string {
  const raw = rawEventData(data);
  if (typeof raw === "string") return raw;
  if (raw instanceof ArrayBuffer) {
    return new TextDecoder().decode(raw);
  }
  if (raw instanceof Uint8Array) {
    return new TextDecoder().decode(raw);
  }
  if (ArrayBuffer.isView(raw)) {
    return new TextDecoder().decode(
      new Uint8Array(raw.buffer as ArrayBuffer, raw.byteOffset, raw.byteLength),
    );
  }
  return String(raw);
}

function parseProtocolMessage(
  event: unknown,
): AppServerProtocolMessage | { type: "pong" } {
  return JSON.parse(messageDataToString(event));
}

function appServerSocketOptions(
  authToken: string | undefined,
): AppServerSocketOptions | undefined {
  if (authToken === undefined) {
    return undefined;
  }
  const token = authToken.trim();
  if (!token) {
    throw new Error("app-server auth token must not be empty");
  }
  return { headers: { Authorization: `Bearer ${token}` } };
}

export class AppServerClient {
  readonly socket: AppServerSocketLike;
  readonly control: AppServerSocketLike;
  readonly stream: AppServerSocketLike;

  private readonly requestTimeoutMs: number;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly messageHandlers = new Set<AppServerMessageHandler>();
  private readonly sendHandlers = new Set<AppServerSendHandler>();
  private readonly disconnectHandlers = new Set<AppServerDisconnectHandler>();
  private statusHeartbeat?: { pong: () => void; stop: () => void };
  private supportsInputBatch?: boolean;
  private explicitlyClosed = false;
  private disconnectNotified = false;
  private nextRequestNumber = 0;

  constructor(options: AppServerClientOptions) {
    const WebSocket = options.WebSocket ?? getGlobalWebSocket();
    if (!WebSocket) {
      throw new Error("No WebSocket implementation available");
    }

    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const socketOptions = appServerSocketOptions(options.authToken);
    this.socket = new WebSocket(
      resolveAppServerUrl(options.url),
      socketOptions,
    );
    this.socket.on?.("error", () => {});
    this.control = this.socket;
    this.stream = this.socket;

    attachSocketListener(this.socket, "message", (event) => {
      this.handleMessage(event, "control");
    });
    attachSocketListener(this.socket, "close", (event) => {
      this.handleDisconnect("control", event);
    });
  }

  async connect(): Promise<this> {
    try {
      await waitForSocketOpen(this.socket, this.requestTimeoutMs);
      return this;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  startStatusHeartbeat(): void {
    if (
      this.statusHeartbeat ||
      this.explicitlyClosed ||
      this.disconnectNotified
    )
      return;
    const expire = () => {
      this.handleDisconnect(
        "control",
        new Error("Status WebSocket heartbeat timed out"),
      );
      this.close();
    };
    let deadline: ReturnType<typeof setTimeout>;
    const pong = () => {
      clearTimeout(deadline);
      deadline = setTimeout(expire, 45_000);
    };
    const interval = setInterval(() => {
      try {
        this.sendRaw({ type: "ping" });
      } catch {
        expire();
      }
    }, 20_000);
    this.socket.on?.("pong", pong);
    this.statusHeartbeat = {
      pong,
      stop: () => {
        clearInterval(interval);
        clearTimeout(deadline);
        this.socket.off?.("pong", pong);
      },
    };
    pong();
  }

  close(): void {
    if (this.explicitlyClosed) return;
    this.explicitlyClosed = true;
    this.statusHeartbeat?.stop();
    this.rejectAllPending("App-server client closed");
    this.socket.close();
  }

  onMessage(handler: AppServerMessageHandler): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  onSend(handler: AppServerSendHandler): () => void {
    this.sendHandlers.add(handler);
    return () => this.sendHandlers.delete(handler);
  }

  onDisconnect(handler: AppServerDisconnectHandler): () => void {
    this.disconnectHandlers.add(handler);
    return () => this.disconnectHandlers.delete(handler);
  }

  nextRequestId(prefix = "req"): string {
    this.nextRequestNumber += 1;
    return `${prefix}-${this.nextRequestNumber}`;
  }

  send(command: AppServerProtocolCommand): void {
    this.writeCommand(command);
  }

  private writeCommand(command: AppServerSendCommand): void {
    for (const handler of this.sendHandlers) {
      handler(command);
    }
    this.socket.send(JSON.stringify(command));
  }

  sendRaw(command: AppServerRawCommand): void {
    this.writeCommand(command);
  }

  requestRaw<TResponse extends AppServerRawResponse>(
    command: AppServerRawCommand & { request_id: string },
    options: AppServerRawRequestOptions<TResponse>,
  ): Promise<TResponse> {
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(command.request_id);
        reject(new AppServerRequestTimeoutError(command.request_id));
      }, timeoutMs);

      this.pending.set(command.request_id, {
        resolve: (message) => resolve(message as unknown as TResponse),
        reject,
        predicate: options.predicate,
        timeout,
      });

      try {
        this.sendRaw(command);
      } catch (error) {
        clearTimeout(timeout);
        this.pending.delete(command.request_id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  request<TMessage extends AppServerProtocolMessage = AppServerProtocolMessage>(
    command: AppServerRequestCommandWithId,
    options?: AppServerRequestOptions<TMessage>,
  ): Promise<TMessage>;

  request<
    TType extends AppServerRequestCommand["type"],
    TMessage extends AppServerProtocolMessage = AppServerProtocolMessage,
  >(
    type: TType,
    body?: AppServerRequestBody,
    options?: AppServerRequestOptions<TMessage>,
  ): Promise<TMessage>;

  request<TMessage extends AppServerProtocolMessage = AppServerProtocolMessage>(
    commandOrType:
      | AppServerRequestCommandWithId
      | AppServerRequestCommand["type"],
    bodyOrOptions:
      | AppServerRequestBody
      | AppServerRequestOptions<TMessage> = {},
    maybeOptions: AppServerRequestOptions<TMessage> = {},
  ): Promise<TMessage> {
    const isTypeRequest = typeof commandOrType === "string";
    const command = isTypeRequest
      ? ({
          type: commandOrType,
          request_id:
            (bodyOrOptions as { request_id?: string }).request_id ??
            this.nextRequestId(commandOrType),
          ...(bodyOrOptions as object),
        } as AppServerRequestCommandWithId)
      : commandOrType;
    const options = isTypeRequest
      ? maybeOptions
      : (bodyOrOptions as AppServerRequestOptions<TMessage>);
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(command.request_id);
        reject(new AppServerRequestTimeoutError(command.request_id));
      }, timeoutMs);

      this.pending.set(command.request_id, {
        resolve: (message) => resolve(message as TMessage),
        reject,
        predicate: options.predicate,
        timeout,
      });

      try {
        this.send(command);
      } catch (error) {
        clearTimeout(timeout);
        this.pending.delete(command.request_id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  info(options: RequestOptions = {}): Promise<AppServerInfoResponseMessage> {
    return this.request(
      {
        type: "app_server_info",
        request_id: this.nextRequestId("app-server-info"),
      },
      {
        ...options,
        predicate: isAppServerInfoResponseMessage,
      },
    );
  }

  stopMonitor(
    command: Omit<MonitorStopCommand, "type" | "request_id"> & {
      request_id?: string;
    },
    options: RequestOptions = {},
  ): Promise<MonitorStopResponse> {
    return this.request(
      {
        type: "monitor_stop",
        ...command,
        request_id: command.request_id ?? this.nextRequestId("monitor-stop"),
      },
      {
        ...options,
        predicate: (message): message is MonitorStopResponse =>
          message.type === "monitor_stop_response" &&
          message.process_id === command.process_id &&
          message.runtime.agent_id === command.runtime.agent_id &&
          message.runtime.conversation_id === command.runtime.conversation_id,
      },
    );
  }

  launchSubagent(
    command: Omit<LaunchSubagentCommand, "type" | "request_id"> & {
      request_id?: string;
    },
    options: RequestOptions = {},
  ): Promise<LaunchSubagentResponse> {
    return this.request(
      {
        ...command,
        type: "launch_subagent",
        request_id: command.request_id ?? this.nextRequestId("launch-subagent"),
      },
      {
        ...options,
        predicate: (message): message is LaunchSubagentResponse =>
          message.type === "launch_subagent_response",
      },
    );
  }

  sendSubagentMessage(
    command: Omit<SubagentMessageCommand, "type" | "request_id"> & {
      request_id?: string;
    },
    options: RequestOptions = {},
  ): Promise<SubagentMessageResponse> {
    return this.request(
      {
        ...command,
        type: "subagent_message",
        request_id:
          command.request_id ?? this.nextRequestId("subagent-message"),
      },
      {
        ...options,
        predicate: (message): message is SubagentMessageResponse =>
          message.type === "subagent_message_response",
      },
    );
  }

  readSubagentEvents(
    command: Omit<ReadSubagentEventsCommand, "type" | "request_id"> & {
      request_id?: string;
    },
    options: RequestOptions = {},
  ): Promise<ReadSubagentEventsResponse> {
    const requestId =
      command.request_id ?? this.nextRequestId("read-subagent-events");
    return this.request(
      { ...command, type: "read_subagent_events", request_id: requestId },
      {
        ...options,
        predicate: (message): message is ReadSubagentEventsResponse =>
          message.type === "read_subagent_events_response" &&
          message.request_id === requestId,
      },
    );
  }

  stopSubagent(
    command: Omit<SubagentStopCommand, "type" | "request_id"> & {
      request_id?: string;
    },
    options: RequestOptions = {},
  ): Promise<SubagentStopResponse> {
    return this.request(
      {
        ...command,
        type: "subagent_stop",
        request_id: command.request_id ?? this.nextRequestId("subagent-stop"),
      },
      {
        ...options,
        predicate: (message): message is SubagentStopResponse =>
          message.type === "subagent_stop_response" &&
          message.agent_id === command.agent_id,
      },
    );
  }

  runtimeStart(
    command: Omit<RuntimeStartCommand, "type" | "request_id"> & {
      request_id?: string;
    },
    options: RequestOptions = {},
  ): Promise<RuntimeStartResponseMessage> {
    return this.request(
      {
        type: "runtime_start",
        request_id: command.request_id ?? this.nextRequestId("runtime-start"),
        ...command,
      },
      {
        ...options,
        predicate: (message): message is RuntimeStartResponseMessage =>
          message.type === "runtime_start_response",
      },
    );
  }

  runtimeExternalToolsUpdate(
    command: Omit<RuntimeExternalToolsUpdateCommand, "type" | "request_id"> & {
      request_id?: string;
    },
    options: RequestOptions = {},
  ): Promise<RuntimeExternalToolsUpdateResponseMessage> {
    return this.request(
      {
        type: "runtime_external_tools_update",
        request_id:
          command.request_id ?? this.nextRequestId("runtime-external-tools"),
        ...command,
      },
      {
        ...options,
        predicate: (
          message,
        ): message is RuntimeExternalToolsUpdateResponseMessage =>
          message.type === "runtime_external_tools_update_response",
      },
    );
  }

  sync(
    command: Omit<SyncCommand, "type" | "request_id"> & { request_id?: string },
    options: RequestOptions = {},
  ): Promise<SyncResponseMessage> {
    return this.request(
      {
        type: "sync",
        request_id: command.request_id ?? this.nextRequestId("sync"),
        ...command,
      },
      {
        ...options,
        predicate: (message): message is SyncResponseMessage =>
          message.type === "sync_response",
      },
    );
  }

  abort(
    command: Omit<AbortMessageCommand, "type" | "request_id"> & {
      request_id?: string;
    },
    options: RequestOptions = {},
  ): Promise<AbortMessageResponseMessage> {
    return this.request(
      {
        type: "abort_message",
        request_id: command.request_id ?? this.nextRequestId("abort"),
        ...command,
      },
      {
        ...options,
        predicate: (message): message is AbortMessageResponseMessage =>
          message.type === "abort_message_response",
      },
    );
  }

  resumeQueue(
    command: Omit<ResumeQueueCommand, "type" | "request_id"> & {
      request_id?: string;
    },
    options: RequestOptions = {},
  ): Promise<ResumeQueueResponseMessage> {
    return this.request(
      {
        type: "resume_queue",
        request_id: command.request_id ?? this.nextRequestId("resume-queue"),
        ...command,
      },
      {
        ...options,
        predicate: (message): message is ResumeQueueResponseMessage =>
          message.type === "resume_queue_response",
      },
    );
  }

  conversationList(
    command: Omit<ConversationListCommand, "type" | "request_id"> & {
      request_id?: string;
    } = {},
    options: RequestOptions = {},
  ): Promise<ConversationListResponseMessage> {
    return this.request(
      {
        type: "conversation_list",
        request_id:
          command.request_id ?? this.nextRequestId("conversation-list"),
        ...command,
      },
      {
        ...options,
        predicate: (message): message is ConversationListResponseMessage =>
          message.type === "conversation_list_response",
      },
    );
  }

  onExternalToolCall(handler: AppServerExternalToolCallHandler): () => void {
    return this.onMessage((message, channel) => {
      if (
        channel !== "control" ||
        message.type !== "external_tool_call_request"
      ) {
        return;
      }

      void Promise.resolve(handler(message))
        .then((result) => {
          this.send({
            type: "external_tool_call_response",
            request_id: message.request_id,
            result,
          });
        })
        .catch((error) => {
          this.send({
            type: "external_tool_call_response",
            request_id: message.request_id,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    });
  }

  input(command: Omit<InputCommand, "type">): void {
    this.send({ type: "input", ...command });
  }

  submitInput(
    command: Omit<InputCommand, "type" | "request_id"> & {
      request_id?: string;
    },
    options: RequestOptions = {},
  ): Promise<InputAcceptedResponseMessage> {
    return this.request(
      {
        type: "input",
        request_id: command.request_id ?? this.nextRequestId("input"),
        ...command,
      },
      {
        ...options,
        predicate: (message): message is InputAcceptedResponseMessage =>
          message.type === "input_accepted",
      },
    );
  }

  async submitInputBatch(
    command: Omit<InputBatchCommand, "type" | "request_id"> & {
      request_id?: string;
    },
    options: RequestOptions = {},
  ): Promise<InputBatchAcceptedResponseMessage> {
    if (this.supportsInputBatch === undefined) await this.info(options);
    if (!this.supportsInputBatch)
      throw new Error("This listener does not support input_batch");
    return this.request(
      {
        ...command,
        type: "input_batch",
        request_id: command.request_id ?? this.nextRequestId("input-batch"),
      },
      {
        ...options,
        predicate: (message): message is InputBatchAcceptedResponseMessage =>
          message.type === "input_batch_accepted",
      },
    );
  }

  private handleMessage(event: unknown, channel: AppServerChannel): void {
    const message = parseProtocolMessage(event);
    if (message?.type === "pong") {
      this.statusHeartbeat?.pong();
      return;
    }

    if (
      message?.type === "app_server_info_response" &&
      isAppServerInfoResponseMessage(message)
    )
      this.supportsInputBatch = message.capabilities.input_batch === true;
    for (const handler of this.messageHandlers) {
      handler(message as WsProtocolMessage, channel);
    }

    const requestId =
      message && typeof message === "object" && "request_id" in message
        ? (message as { request_id?: unknown }).request_id
        : undefined;
    if (channel !== "control" || typeof requestId !== "string") {
      return;
    }

    const pending = this.pending.get(requestId);
    if (!pending || (pending.predicate && !pending.predicate(message))) {
      return;
    }

    clearTimeout(pending.timeout);
    this.pending.delete(requestId);
    pending.resolve(message);
  }

  private rejectAllPending(reason: string): void {
    for (const [requestId, pending] of this.pending) {
      clearTimeout(pending.timeout);
      this.pending.delete(requestId);
      pending.reject(new Error(reason));
    }
  }

  private handleDisconnect(channel: AppServerChannel, event: unknown): void {
    this.statusHeartbeat?.stop();
    this.rejectAllPending("App-server socket closed");
    if (this.explicitlyClosed || this.disconnectNotified) return;
    this.disconnectNotified = true;
    for (const handler of this.disconnectHandlers) {
      handler({ channel, event });
    }
  }
}

export function createAppServerClient(
  options: AppServerClientOptions,
): AppServerClient {
  return new AppServerClient(options);
}
