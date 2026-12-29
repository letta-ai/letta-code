import { open, stat } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getBlockedCommands } from "@/permissions/org-command-policy";
import { getBlockedPaths, isPathBlocked } from "@/permissions/org-file-policy";
import { applyOrgPolicySandbox } from "@/tools/impl/shell-sandbox";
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
  reads: Map<string, SharedOperation<string | undefined>>;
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

function closeDocument(server: ActiveServer, file: string) {
  if (!server.documents.has(file)) return;
  const uri = pathToFileURL(file).href;
  server.client.didClose(uri);
  server.documents.delete(file);
  storeDiagnostics(server, uri, [], 0);
}

async function readDocument(
  file: string,
  size: number,
  signal: AbortSignal,
): Promise<string | undefined> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (!bytesRead) return buffer.toString("utf8", 0, offset);
      offset += bytesRead;
    }
    return undefined;
  } finally {
    await handle.close();
  }
}

const MAX_OPEN_DOCUMENTS = 16;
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
    const probe = await applyOrgPolicySandbox([command, "--version"], cwd, env);
    try {
      await runBoundedChild(probe.executable, probe.args, {
        cwd,
        env: probe.env,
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
    const install = await applyOrgPolicySandbox(
      ["npm", "install", "-g", ...packages],
      cwd,
      env,
    );
    await runBoundedChild(install.executable, install.args, {
      cwd,
      env: install.env,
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
    definition: LSPServerInfo,
    root: string,
    key: string,
    signal?: AbortSignal,
  ): Promise<ActiveServer | null> {
    signal?.throwIfAborted();
    if (!this.enabled) return null;
    const command = definition.command[0];
    if (!command) return null;
    const existing = this.servers.get(key);
    if (existing?.closing) {
      if (signal) await waitWithSignal(existing.closing, signal);
      else await existing.closing;
      return this.getOrStartServer(definition, root, key, signal);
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
          const { executable, args, env } = await applyOrgPolicySandbox(
            definition.command,
            root,
            search.spawnEnv,
          );
          sharedSignal.throwIfAborted();
          const proc = getCommandProcessFactory()(executable, args, {
            cwd: root,
            env,
            detached: process.platform !== "win32",
            windowsHide: true,
            stdio: ["pipe", "pipe", "ignore"],
          });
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
            reads: new Map(),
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
  ): Promise<boolean> {
    if (!this.enabled) return false;
    signal?.throwIfAborted();
    const ext = path.extname(filePath).toLowerCase();
    const definition = this.serverDefinitions.find((server) =>
      server.extensions.includes(ext),
    );
    if (!definition) return false;
    const absolutePath = path.resolve(root, filePath);
    if (isPathBlocked(absolutePath)) return false;
    const key = JSON.stringify([
      root,
      definition.id,
      getBlockedPaths(),
      getBlockedCommands(),
    ]);
    const info = await stat(absolutePath);
    signal?.throwIfAborted();
    if (!info.isFile() || info.size >= MAX_MESSAGE_BYTES) {
      const active = this.servers.get(key);
      if (active && !active.closing) closeDocument(active, absolutePath);
      return false;
    }
    const server = await this.getOrStartServer(definition, root, key, signal);
    if (!server) return false;
    try {
      let version = server.documents.get(absolutePath);
      if (version === undefined || changed) {
        const text = await joinOperation(
          server.reads,
          absolutePath,
          signal,
          (shared) => readDocument(absolutePath, info.size, shared),
        );
        version = server.documents.get(absolutePath);
        if (text === undefined) {
          closeDocument(server, absolutePath);
          return false;
        }
        const uri = pathToFileURL(absolutePath).href;
        if (version === undefined) {
          if (server.documents.size >= MAX_OPEN_DOCUMENTS) {
            const oldest = server.documents.keys().next().value;
            if (oldest !== undefined) closeDocument(server, oldest);
          }
          version = 1;
          if (
            !server.client.didOpen(
              uri,
              this.getLanguageId(filePath),
              version,
              text,
            )
          )
            return false;
        } else if (changed) {
          version++;
          if (!server.client.didChange(uri, version, text)) {
            closeDocument(server, absolutePath);
            return false;
          }
        }
      }
      server.documents.delete(absolutePath);
      server.documents.set(absolutePath, version);
      return true;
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
