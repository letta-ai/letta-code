import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { confirmProcessExit } from "@/utils/confirm-process-exit";
import {
  codexServerRequestReply,
  type JsonRpcMessage,
  parseCodexMessage,
} from "./codex-app-server-requests";

declare const LETTA_VERSION: string | undefined;

export interface CodexAppServerTransport {
  stdout: Readable;
  stderr?: Readable;
  stdin: Writable;
  kill?: () => void;
  exited?: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}
interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}
export class CodexAppServerClient {
  private readonly pending = new Map<number, PendingRequest>();
  private nextRequestId = 1;
  private stderr = "";
  private closed = false;

  constructor(
    private readonly transport: CodexAppServerTransport,
    private readonly onNotification: (message: JsonRpcMessage) => void,
    private readonly onClose: (error: Error) => void,
  ) {
    const stdout = createInterface({ input: transport.stdout });
    stdout.once("error", () => void this.close());
    stdout.on("line", (line) => {
      const message = parseCodexMessage(line);
      if (!message) return;
      if (typeof message.method === "string") {
        const { id, method } = message;
        if (typeof id === "number" || typeof id === "string") {
          this.transport.stdin.write(
            `${JSON.stringify(codexServerRequestReply(id, method))}\n`,
            (error) => error && void this.close(),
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
            { code: message.error.code },
          ),
        );
      } else {
        pending.resolve(message.result ?? {});
      }
    });
    transport.stderr?.setEncoding("utf8");
    transport.stderr?.on("data", (chunk: string) => {
      this.stderr += chunk;
    });
    const close = () => void this.close();
    transport.stdout.once("close", close);
    transport.stdout.once("error", close);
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
    if (this.closed)
      return Promise.reject(new Error("Codex app-server closed"));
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
    if (!this.closed) {
      this.transport.stdin.write(`${JSON.stringify({ method, params })}\n`);
    }
  }

  async stop(): Promise<void> {
    if (!this.transport.exited)
      throw new Error("Codex process exit cannot be confirmed");
    this.transport.kill?.();
    await confirmProcessExit(this.transport.exited, "Codex");
    await this.close();
  }

  dispose(): void {
    this.transport.kill?.();
    void this.close();
  }

  private async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    let exitTimeout: ReturnType<typeof setTimeout> | undefined;
    const exit = this.transport.exited
      ? await Promise.race([
          this.transport.exited,
          new Promise<undefined>((resolve) => {
            exitTimeout = setTimeout(() => resolve(undefined), 2_000);
          }),
        ]).finally(() => clearTimeout(exitTimeout))
      : undefined;
    const detail = this.stderr.trim().slice(-300);
    const exitDetail = exit?.signal
      ? ` (signal ${exit.signal}${exit.signal === "SIGKILL" || exit.signal === "SIGTERM" ? "; possibly out of memory" : ""})`
      : exit?.code != null
        ? ` (exit code ${exit.code}${exit.code === 143 ? "; possibly out of memory" : ""})`
        : "";
    const error = new Error(
      `Codex app-server closed${exitDetail}${detail ? `: ${detail}` : ""}`,
    );
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.onClose(error);
  }
}
