import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runBoundedChild } from "@/utils/bounded-child";
import {
  getCommandProcessFactory,
  resolveExecutableSearch,
} from "@/utils/package-manager-spawn";
import {
  joinOperation,
  type SharedOperation,
  waitWithSignal,
} from "@/utils/single-flight";
import { LSPClient, MAX_MESSAGE_BYTES } from "./client.js";
import type { Diagnostic, LSPServerInfo } from "./types.js";

interface ActiveServer {
  key: string;
  root: string;
  diagnostics: Map<string, { entries: Diagnostic[]; bytes: number }>;
  diagnosticBytes: number;
  closing?: Promise<void>;
  client: LSPClient;
  documents: Map<string, number>;
  idle?: ReturnType<typeof setTimeout>;
  readers: number;
}

function storeDiagnostics(
  server: ActiveServer,
  uri: string,
  entries: Diagnostic[],
  bytes: number,
) {
  if (!uri.startsWith("file:")) return;
  const file = fileURLToPath(uri);
  server.diagnosticBytes -= server.diagnostics.get(file)?.bytes ?? 0;
  server.diagnostics.delete(file);
  if (!entries.length) return;
  for (const [other, record] of server.diagnostics) {
    if (server.diagnosticBytes + bytes <= MAX_MESSAGE_BYTES) break;
    server.diagnostics.delete(other);
    server.diagnosticBytes -= record.bytes;
  }
  server.diagnosticBytes += bytes;
  server.diagnostics.set(file, { entries, bytes });
}

function acquireServer(server: ActiveServer): ActiveServer {
  clearTimeout(server.idle);
  server.idle = undefined;
  server.readers++;
  return server;
}

const MAX_SERVERS = 8;
const SERVER_IDLE_MS = 5 * 60_000;
const preparations = new Map<string, SharedOperation<void>>();

async function prepareServer(
  server: LSPServerInfo,
  command: string,
  cwd: string,
  search: ReturnType<typeof resolveExecutableSearch>,
  signal: AbortSignal,
): Promise<void> {
  if (!server.installPackages) return;
  const packages = server.installPackages;
  const env = search.spawnEnv;
  const key = JSON.stringify([
    command,
    search.directories.map((dir) => path.resolve(cwd, dir)),
    env.LETTA_DISABLE_LSP_DOWNLOAD,
    search.extensions,
    env.npm_config_prefix,
    env.NPM_CONFIG_PREFIX,
  ]);
  return joinOperation(preparations, key, signal, async (sharedSignal) => {
    try {
      await runBoundedChild(command, ["--version"], {
        cwd,
        env,
        signal: sharedSignal,
        timeoutMs: 2000,
        windowsShim: true,
      });
      return;
    } catch {
      sharedSignal.throwIfAborted();
    }
    if (env.LETTA_DISABLE_LSP_DOWNLOAD) {
      throw new Error(
        `LSP auto-download is disabled. Please install ${packages[0]} manually: npm install -g ${packages.join(" ")}`,
      );
    }
    console.log(`[LSP] Installing ${packages.join(" and ")}...`);
    await runBoundedChild("npm", ["install", "-g", ...packages], {
      cwd,
      env,
      signal: sharedSignal,
      timeoutMs: 120_000,
      maxBuffer: 1024 * 1024,
      windowsShim: true,
    });
  });
}

export class LSPManager {
  private static instance: LSPManager | null = null;
  private servers = new Map<string, ActiveServer>();
  private starts = new Map<string, SharedOperation<ActiveServer | null>>();
  private serverDefinitions: LSPServerInfo[] = [];
  private enabled = false;

  private constructor() {}

  static getInstance(): LSPManager {
    if (!LSPManager.instance) {
      LSPManager.instance = new LSPManager();
    }
    return LSPManager.instance;
  }

  async initialize(projectRoot: string): Promise<void> {
    if (!process.env.LETTA_ENABLE_LSP) {
      return;
    }

    this.enabled = true;

    const { SERVERS } = await import("@/lsp/servers/index.js");
    this.serverDefinitions = SERVERS;

    console.log(`[LSP] Initialized for project: ${projectRoot}`);
  }

  private async getOrStartServer(
    filePath: string,
    root: string,
    signal?: AbortSignal,
  ): Promise<ActiveServer | null> {
    signal?.throwIfAborted();
    if (!this.enabled) return null;
    const ext = path.extname(filePath).toLowerCase();
    const definition = this.serverDefinitions.find((s) =>
      s.extensions.includes(ext),
    );
    const command = definition?.command[0];
    if (!definition || !command) return null;
    const key = JSON.stringify([root, definition.id]);
    const existing = this.servers.get(key);
    if (existing?.closing) {
      if (signal) await waitWithSignal(existing.closing, signal);
      else await existing.closing;
      return this.getOrStartServer(filePath, root, signal);
    }
    if (existing) return acquireServer(existing);
    let retiring: Promise<void> | undefined;
    if (
      !this.starts.has(key) &&
      this.starts.size + this.servers.size >= MAX_SERVERS
    ) {
      const idle = Array.from(this.servers).find(([, server]) => server.idle);
      if (!idle) return null;
      this.servers.delete(idle[0]);
      retiring = idle[1].client.stop();
    }
    const started = await joinOperation(
      this.starts,
      key,
      signal,
      async (sharedSignal) => {
        const search = resolveExecutableSearch(
          { ...process.env, ...definition.env },
          root,
        );
        try {
          await retiring;
          await prepareServer(definition, command, root, search, sharedSignal);
          sharedSignal.throwIfAborted();
          const proc = getCommandProcessFactory()(
            command,
            definition.command.slice(1),
            {
              cwd: root,
              env: search.spawnEnv,
              detached: process.platform !== "win32",
              windowsHide: true,
              stdio: ["pipe", "pipe", "ignore"],
            },
          );
          const client = new LSPClient({
            serverID: definition.id,
            server: {
              process: proc,
              initialization: definition.initialization,
            },
            rootUri: root,
          });
          const active: ActiveServer = {
            key,
            root,
            diagnostics: new Map(),
            diagnosticBytes: 0,
            client,
            documents: new Map(),
            readers: 0,
          };
          client.on(
            "diagnostics",
            (uri: string, entries: Diagnostic[], bytes: number) =>
              storeDiagnostics(active, uri, entries, bytes),
          );
          client.on("error", (error: Error) =>
            console.error(`[LSP] ${definition.id} error:`, error),
          );
          client.on("exit", () => {
            clearTimeout(active.idle);
            if (this.servers.get(key) === active) this.servers.delete(key);
          });
          try {
            await client.initialize(sharedSignal);
            sharedSignal.throwIfAborted();
            this.servers.set(key, active);
            return active;
          } catch (error) {
            await client.stop();
            throw error;
          }
        } catch (error) {
          sharedSignal.throwIfAborted();
          console.error(`[LSP] Failed to start ${definition.id}:`, error);
          return null;
        }
      },
    );
    return started && acquireServer(started);
  }

  async touchFile(
    filePath: string,
    changed: boolean,
    root = process.cwd(),
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.enabled) return;
    const server = await this.getOrStartServer(filePath, root, signal);
    if (!server) return;
    try {
      const absolutePath = path.resolve(root, filePath);
      const version = server.documents.get(absolutePath);
      if (version !== undefined && !changed) return;
      const { readFile } = await import("node:fs/promises");
      const text = await readFile(absolutePath, { encoding: "utf-8", signal });
      const uri = pathToFileURL(absolutePath).href;
      const current = server.documents.get(absolutePath);
      if (current === undefined) {
        server.client.didOpen(uri, this.getLanguageId(filePath), 1, text);
        server.documents.set(absolutePath, 1);
      } else if (changed) {
        server.client.didChange(uri, current + 1, text);
        server.documents.set(absolutePath, current + 1);
      }
    } finally {
      if (--server.readers === 0 && this.servers.get(server.key) === server) {
        server.idle = setTimeout(() => {
          server.idle = undefined;
          server.closing = server.client.stop();
        }, SERVER_IDLE_MS);
        server.idle.unref();
      }
    }
  }

  getDiagnostics(filePath?: string, root?: string): Diagnostic[] {
    if (!this.enabled) return [];
    const absolutePath =
      filePath && path.resolve(root ?? process.cwd(), filePath);
    const all: Diagnostic[] = [];
    for (const server of this.servers.values()) {
      if (root && server.root !== root) continue;
      if (absolutePath) {
        const diagnostics = server.diagnostics.get(absolutePath);
        if (diagnostics) return diagnostics.entries;
      } else {
        for (const { entries } of server.diagnostics.values())
          for (const diagnostic of entries) all.push(diagnostic);
      }
    }
    return all;
  }

  private getLanguageId(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    const languageMap: Record<string, string> = {
      ".ts": "typescript",
      ".tsx": "typescriptreact",
      ".js": "javascript",
      ".jsx": "javascriptreact",
      ".py": "python",
      ".pyi": "python",
      ".go": "go",
      ".rs": "rust",
      ".java": "java",
      ".c": "c",
      ".cpp": "cpp",
      ".h": "c",
      ".hpp": "cpp",
    };
    return languageMap[ext] || "plaintext";
  }

  async shutdown(): Promise<void> {
    this.enabled = false;
    for (const start of this.starts.values()) start.controller.abort();
    await Promise.allSettled(
      Array.from(this.starts.values(), (start) => start.result),
    );
    const promises: Promise<void>[] = [];
    for (const server of this.servers.values()) {
      promises.push(server.client.shutdown());
    }
    const results = await Promise.allSettled(promises);
    this.servers.clear();
    for (const result of results)
      if (result.status === "rejected") throw result.reason;
  }
}

export const lspManager = LSPManager.getInstance();
