import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import {
  confirmProcessExit,
  STDOUT_EXIT_GRACE_MS,
} from "@/utils/confirm-process-exit";

declare const LETTA_VERSION: string | undefined;

export interface JsonRpcMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}
type CodexExit = { code: number | null; signal: NodeJS.Signals | null };

export interface CodexAppServerTransport {
  stdout: Readable;
  stderr?: Readable;
  stdin: Writable;
  kill?: () => void;
  childExit?: Promise<CodexExit>;
  exited?: Promise<CodexExit>;
}
interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

export class CodexAppServerClient {
  private readonly pending = new Map<number, PendingRequest>();
  private nextRequestId = 1;
  private stderr = "";
  private stdoutCloseTimer?: ReturnType<typeof setTimeout>;
  closeError?: Error;

  constructor(
    private readonly transport: CodexAppServerTransport,
    private readonly onNotification: (message: JsonRpcMessage) => void,
    private readonly onClose: (error: Error) => void,
  ) {
    const stdout = createInterface({ input: transport.stdout });
    const stdoutClosed = () => this.onStdoutClosed();
    stdout.once("close", stdoutClosed);
    stdout.once("error", stdoutClosed);
    stdout.on("line", (line) => {
      if (this.closeError || !line.trim()) return;
      let message: JsonRpcMessage;
      try {
        message = JSON.parse(line) as JsonRpcMessage;
      } catch {
        return;
      }
      if (typeof message.id === "number") {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) {
          pending.reject(
            Object.assign(
              new Error(message.error.message ?? "Codex request failed"),
              { code: message.error.code },
            ),
          );
        } else {
          pending.resolve(message.result ?? {});
        }
        return;
      }
      if (message.method) this.onNotification(message);
    });
    transport.stderr?.setEncoding("utf8");
    transport.stderr?.on("data", (chunk: string) => {
      this.stderr += chunk;
    });
    transport.stdout.once("close", stdoutClosed);
    void transport.childExit?.then((exit) => this.close(exit));
    void transport.exited?.then((exit) => this.close(exit));
  }

  async initialize(): Promise<void> {
    await this.request("initialize", {
      clientInfo: {
        name: "letta-code",
        version: typeof LETTA_VERSION === "undefined" ? "0" : LETTA_VERSION,
      },
      capabilities: null,
    });
    this.notify("initialized", {});
  }

  request(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (this.closeError) return Promise.reject(this.closeError);
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.transport.stdin.write(
        `${JSON.stringify({ id, method, params })}\n`,
        (error) => {
          if (!error) return;
          this.pending.delete(id);
          reject(error);
        },
      );
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (!this.closeError) {
      this.transport.stdin.write(`${JSON.stringify({ method, params })}\n`);
    }
  }

  async stop(): Promise<void> {
    if (!this.transport.exited)
      throw new Error("Codex process exit cannot be confirmed");
    this.transport.kill?.();
    await confirmProcessExit(this.transport.exited, "Codex");
    this.close();
  }

  dispose(): void {
    this.close();
  }

  private onStdoutClosed(): void {
    if (this.closeError || this.stdoutCloseTimer !== undefined) return;
    if (!this.transport.childExit && !this.transport.exited) {
      this.close();
      return;
    }
    this.stdoutCloseTimer = setTimeout(
      () => this.close(),
      STDOUT_EXIT_GRACE_MS,
    );
  }

  private close(exit?: CodexExit): void {
    if (this.closeError) return;
    clearTimeout(this.stdoutCloseTimer);
    this.stdoutCloseTimer = undefined;
    const detail = this.stderr.trim().slice(-300);
    const exitDetail = exit?.signal
      ? ` (signal ${exit.signal}${exit.signal === "SIGKILL" || exit.signal === "SIGTERM" ? "; possibly out of memory" : ""})`
      : exit?.code != null
        ? ` (exit code ${exit.code}${exit.code === 143 ? "; possibly out of memory" : ""})`
        : "";
    const error = new Error(
      `Codex app-server closed${exitDetail}${detail ? `: ${detail}` : ""}`,
    );
    this.closeError = error;
    this.transport.kill?.();
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.onClose(error);
  }
}
