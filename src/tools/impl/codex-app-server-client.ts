import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import {
  confirmProcessExit,
  STDOUT_EXIT_GRACE_MS,
} from "@/utils/confirm-process-exit";
import { readString } from "./codex-app-server-payloads";
import {
  codexServerRequestReply,
  type JsonRpcMessage,
  parseCodexMessage,
} from "./codex-app-server-requests";

declare const LETTA_VERSION: string | undefined;

const APP_SERVER_RPC_TIMEOUT_MS = 30_000;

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
  turnId?: string;
  interrupt: boolean;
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
    transport.stdin.on("error", () => this.close());
    const stdout = createInterface({ input: transport.stdout });
    const stdoutClosed = () => this.onStdoutClosed();
    stdout.once("close", stdoutClosed);
    stdout.once("error", stdoutClosed);
    stdout.on("line", (line) => {
      if (this.closeError) return;
      const message = parseCodexMessage(line);
      if (!message) return;
      if (typeof message.method === "string") {
        const { id, method } = message;
        if (typeof id === "number" || typeof id === "string") {
          this.transport.stdin.write(
            `${JSON.stringify(codexServerRequestReply(id, method))}\n`,
            (error) => error && this.close(),
          );
        } else if (id === undefined) {
          this.onNotification(message);
        }
        return;
      }
      if (typeof message.id !== "number") return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) {
        pending.reject(
          Object.assign(
            new Error(message.error.message ?? "Codex request failed"),
            { code: message.error.code, data: message.error.data },
          ),
        );
      } else {
        pending.resolve(message.result ?? {});
      }
    });
    transport.stderr?.setEncoding("utf8");
    transport.stderr?.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-4096);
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

  async readReasoningSummary(cwd: string): Promise<string> {
    const result = await this.requestOptional("config/read", {
      cwd,
      includeLayers: false,
    });
    return readString(result?.config, "model_reasoning_summary") ?? "auto";
  }

  request(
    method: string,
    params: Record<string, unknown>,
    onAccepted?: () => void,
  ) {
    return this.sendRequest(method, params, "required", onAccepted);
  }

  finishTurn(turnId: string): void {
    for (const [id, request] of this.pending) {
      if (request.turnId !== turnId) continue;
      this.pending.delete(id);
      if (request.interrupt) request.resolve({});
      else request.reject(new Error("Turn ended before steer acknowledgment"));
    }
  }

  requestOptional(method: string, params: Record<string, unknown>) {
    return this.sendRequest(method, params, "optional").catch(() => undefined);
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    mode: "required" | "optional",
    onAccepted?: () => void,
  ): Promise<Record<string, unknown>> {
    if (this.closeError) return Promise.reject(this.closeError);
    const id = this.nextRequestId++;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const interrupt = method === "turn/interrupt";
      const turnId = interrupt
        ? params.turnId
        : method === "turn/steer"
          ? params.expectedTurnId
          : undefined;
      this.pending.set(id, {
        turnId: typeof turnId === "string" ? turnId : undefined,
        interrupt,
        resolve(value) {
          onAccepted?.();
          resolve(value);
        },
        reject,
      });
      if (method !== "turn/steer") {
        timeout = setTimeout(
          () => {
            const error = new Error(
              `Codex app-server request ${method} timed out`,
            );
            if (mode === "required" && !interrupt) this.close(undefined, error);
            else reject(error);
          },
          mode === "optional"
            ? 10_000
            : method === "thread/start" || method === "thread/resume"
              ? 120_000
              : APP_SERVER_RPC_TIMEOUT_MS,
        );
      }
      this.transport.stdin.write(
        `${JSON.stringify({ id, method, params })}\n`,
        (error) => {
          if (!error) return;
          this.pending.delete(id);
          reject(error);
        },
      );
    }).finally(() => {
      clearTimeout(timeout);
      this.pending.delete(id);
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

  dispose(reason?: Error): void {
    this.close(undefined, reason);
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

  private close(exit?: CodexExit, reason?: Error): void {
    if (this.closeError) return;
    clearTimeout(this.stdoutCloseTimer);
    this.stdoutCloseTimer = undefined;
    const detail = this.stderr.trim().slice(-300);
    const exitDetail = exit?.signal
      ? ` (signal ${exit.signal}${exit.signal === "SIGKILL" || exit.signal === "SIGTERM" ? "; possibly out of memory" : ""})`
      : exit?.code != null
        ? ` (exit code ${exit.code}${exit.code === 143 ? "; possibly out of memory" : ""})`
        : "";
    const error =
      reason ??
      new Error(
        `Codex app-server closed${exitDetail}${detail ? `: ${detail}` : ""}`,
      );
    this.closeError = error;
    this.transport.kill?.();
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.onClose(error);
  }
}
