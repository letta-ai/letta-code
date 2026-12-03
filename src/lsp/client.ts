import { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { killChildTree } from "@/utils/bounded-child";
import { waitWithSignal } from "@/utils/single-flight";
import type {
  Diagnostic,
  InitializeParams,
  InitializeResult,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  LSPServerProcess,
} from "./types.js";

export const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

export interface LSPClientOptions {
  serverID: string;
  server: LSPServerProcess;
  rootUri: string;
}

export class LSPClient extends EventEmitter {
  private process: LSPServerProcess;
  private rootUri: string;
  private stdin: Writable;
  private stdout: Readable;
  private requestId = 0;
  private pendingRequests = new Map<
    number | string,
    {
      resolve: (result: unknown) => void;
      reject: (error: Error) => void;
    }
  >();
  private header: Buffer = Buffer.alloc(0);
  private body?: Buffer;
  private bodyBytes = 0;
  private closed: Promise<void>;
  private stopped = false;
  private stopping?: Promise<void>;
  private initialized = false;

  constructor(options: LSPClientOptions) {
    super();

    this.process = options.server;
    this.rootUri = options.rootUri;

    if (!this.process.process.stdin || !this.process.process.stdout) {
      throw new Error("LSP server process must have stdin/stdout");
    }

    this.stdin = this.process.process.stdin;
    this.stdout = this.process.process.stdout;

    this.closed = new Promise((resolve) =>
      options.server.process.once("close", (code) => {
        this.stopped = true;
        this.rejectPending(new Error("LSP server closed"));
        this.emit("exit", code);
        resolve();
      }),
    );
    this.setupListeners();
  }

  private setupListeners(): void {
    this.stdout.on("data", (chunk: Buffer) => {
      if (this.stopped) return;
      try {
        this.processChunk(chunk);
      } catch (error) {
        this.fail(error as Error);
      }
    });
    this.stdout.on("error", (error) => this.fail(error));
    this.stdin.on("error", (error) => this.fail(error));
    this.process.process.on("error", (error) => this.fail(error));
  }

  private rejectPending(error: Error): void {
    for (const request of this.pendingRequests.values()) request.reject(error);
    this.pendingRequests.clear();
  }

  private fail(error: Error): void {
    this.rejectPending(error);
    this.emit("error", error);
    void this.stop();
  }

  private processChunk(chunk: Buffer): void {
    while (chunk.length) {
      if (!this.body) {
        if (this.header.length) chunk = Buffer.concat([this.header, chunk]);
        const end = chunk.indexOf("\r\n\r\n");
        if ((end < 0 ? chunk.length : end) > 8192)
          throw new Error("LSP header exceeds the limit");
        if (end < 0) {
          this.header = chunk;
          return;
        }
        const length = chunk
          .toString("ascii", 0, end)
          .match(/(?:^|\r\n)Content-Length: (\d+)(?:$|\r\n)/i)?.[1];
        if (!length || Number(length) > MAX_MESSAGE_BYTES)
          throw new Error("Invalid LSP message length");
        this.header = Buffer.alloc(0);
        this.body = Buffer.allocUnsafe(Number(length));
        this.bodyBytes = 0;
        chunk = chunk.subarray(end + 4);
      }
      const copied = chunk.copy(this.body, this.bodyBytes);
      this.bodyBytes += copied;
      if (this.bodyBytes < this.body.length) return;
      const message = this.body;
      this.body = undefined;
      this.handleMessage(JSON.parse(message.toString("utf8")), message.length);
      chunk = chunk.subarray(copied);
    }
  }

  private handleMessage(
    message: JsonRpcResponse | JsonRpcNotification,
    bytes: number,
  ): void {
    if ("id" in message && message.id !== undefined) {
      const response = message as JsonRpcResponse;
      const pending = this.pendingRequests.get(response.id);
      if (pending) {
        this.pendingRequests.delete(response.id);
        if (response.error) {
          pending.reject(new Error(`LSP Error: ${response.error.message}`));
        } else {
          pending.resolve(response.result);
        }
      }
      return;
    }

    const notification = message as JsonRpcNotification;
    if (notification.method === "textDocument/publishDiagnostics") {
      const params = notification.params as {
        uri: string;
        diagnostics: Diagnostic[];
      };
      this.emit("diagnostics", params.uri, params.diagnostics, bytes);
    }

    this.emit("notification", notification);
  }

  private sendRequest<T>(method: string, params?: unknown): Promise<T> {
    return new Promise((resolve, reject) => {
      const id = ++this.requestId;
      const request: JsonRpcRequest = {
        jsonrpc: "2.0",
        id,
        method,
        params,
      };

      this.pendingRequests.set(id, {
        resolve: resolve as (result: unknown) => void,
        reject,
      });

      this.sendMessage(request);
    });
  }

  private sendNotification(method: string, params?: unknown): void {
    const notification: JsonRpcNotification = {
      jsonrpc: "2.0",
      method,
      params,
    };
    this.sendMessage(notification);
  }

  private sendMessage(message: JsonRpcRequest | JsonRpcNotification): void {
    const content = JSON.stringify(message);
    const size = Buffer.byteLength(content);
    if (this.stopped) throw new Error("LSP server closed");
    if (size + this.stdin.writableLength > MAX_MESSAGE_BYTES)
      throw new Error("LSP input exceeds the limit");
    const header = `Content-Length: ${size}\r\n\r\n`;
    this.stdin.write(header + content);
  }

  async initialize(signal: AbortSignal): Promise<InitializeResult> {
    const params: InitializeParams = {
      processId: process.pid,
      rootUri: pathToFileURL(this.rootUri).href,
      capabilities: {
        textDocument: {
          publishDiagnostics: {
            relatedInformation: true,
            versionSupport: true,
          },
        },
      },
      initializationOptions: this.process.initialization,
    };

    const result = await waitWithSignal(
      this.sendRequest<InitializeResult>("initialize", params),
      AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    );

    this.sendNotification("initialized", {});
    this.initialized = true;

    return result;
  }

  didOpen(
    uri: string,
    languageId: string,
    version: number,
    text: string,
  ): void {
    if (!this.initialized) return;

    this.sendNotification("textDocument/didOpen", {
      textDocument: {
        uri,
        languageId,
        version,
        text,
      },
    });
  }

  didChange(uri: string, version: number, text: string): void {
    if (!this.initialized) return;

    this.sendNotification("textDocument/didChange", {
      textDocument: {
        uri,
        version,
      },
      contentChanges: [
        {
          text,
        },
      ],
    });
  }

  didClose(uri: string): void {
    if (!this.initialized) return;

    this.sendNotification("textDocument/didClose", {
      textDocument: {
        uri,
      },
    });
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    if (this.stopped) return this.closed;
    this.stopped = true;
    this.stopping = Promise.all([
      killChildTree(this.process.process),
      this.closed,
    ]).then(() => undefined);
    return this.stopping;
  }

  async shutdown(): Promise<void> {
    try {
      if (this.initialized && !this.stopped) {
        await waitWithSignal(
          this.sendRequest("shutdown"),
          AbortSignal.timeout(2000),
        );
        this.sendNotification("exit");
      }
    } finally {
      await this.stop();
    }
  }
}
