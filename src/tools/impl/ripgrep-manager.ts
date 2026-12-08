import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { arch, platform } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getRuntimeContext } from "@/runtime-context";
import { getRuntimeExecutionEnv } from "@/runtime-execution-settings";
import {
  createBoundedChildRunner,
  runBoundedChild,
} from "@/utils/bounded-child";
import { withFileLock } from "@/utils/file-lock";
import { resolveExecutableSearch } from "@/utils/package-manager-spawn";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import {
  joinOperation,
  type SharedOperation,
  waitWithSignal,
} from "@/utils/single-flight";
import { applyShellSandbox } from "./shell-sandbox";

const TOOLS_DIR_ENV = "LETTA_CODE_TOOLS_DIR";
const OFFLINE_ENV = "LETTA_CODE_OFFLINE";
const NETWORK_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const APP_USER_AGENT = "letta-code";

interface ToolConfig {
  name: string;
  repo: string;
  binaryName: string;
  tagPrefix: string;
  getAssetName: (
    version: string,
    plat: NodeJS.Platform,
    architecture: string,
  ) => string | null;
}

const RIPGREP_CONFIG: ToolConfig = {
  name: "ripgrep",
  repo: "BurntSushi/ripgrep",
  binaryName: "rg",
  tagPrefix: "",
  getAssetName: (version, plat, architecture) => {
    if (plat === "darwin") {
      const archStr = architecture === "arm64" ? "aarch64" : "x86_64";
      return `ripgrep-${version}-${archStr}-apple-darwin.tar.gz`;
    }
    if (plat === "linux") {
      if (architecture === "arm64") {
        return `ripgrep-${version}-aarch64-unknown-linux-gnu.tar.gz`;
      }
      return `ripgrep-${version}-x86_64-unknown-linux-musl.tar.gz`;
    }
    if (plat === "win32") {
      const archStr = architecture === "arm64" ? "aarch64" : "x86_64";
      return `ripgrep-${version}-${archStr}-pc-windows-msvc.zip`;
    }
    return null;
  },
};

function isOfflineModeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[OFFLINE_ENV];
  if (!value) return false;
  return (
    value === "1" ||
    value.toLowerCase() === "true" ||
    value.toLowerCase() === "yes"
  );
}

export function getManagedToolsDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return env[TOOLS_DIR_ENV] || join(resolveGlobalConfigDir(env), "bin");
}

function binaryName(config: ToolConfig): string {
  return config.binaryName + (platform() === "win32" ? ".exe" : "");
}

let bundledRipgrepPath: string | null | undefined;
let retryPackageAt = 0;
function getBundledRipgrepPath(): string | null {
  if (bundledRipgrepPath || Date.now() < retryPackageAt)
    return bundledRipgrepPath ?? null;
  try {
    const __filename = fileURLToPath(import.meta.url);
    const require = createRequire(__filename);
    const rgPackage = require("@vscode/ripgrep") as { rgPath?: unknown };
    bundledRipgrepPath =
      typeof rgPackage.rgPath === "string" ? rgPackage.rgPath : null;
    return bundledRipgrepPath;
  } catch {
    retryPackageAt = Date.now() + RETRY_MS;
    return null;
  }
}

interface RipgrepPathOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  bundledPath?: string | null;
  signal?: AbortSignal;
}

const RETRY_MS = 30_000;
const runVersionProbe = createBoundedChildRunner(4);
const probes = new Map<string, SharedOperation<string | null>>();
const installations = new Map<string, SharedOperation<string>>();
const cache = new Map<
  string,
  { stamp: string; works: boolean; expires: number }
>();
const failedInstalls = new Map<string, number>();

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  if (map.size >= 64) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

async function fileStamp(path: string): Promise<string> {
  try {
    const info = await stat(path, { bigint: true });
    return [
      info.dev,
      info.ino,
      info.size,
      info.mode,
      info.ctimeNs,
      info.mtimeNs,
    ].join(":");
  } catch {
    return "";
  }
}

function resolution(options: RipgrepPathOptions) {
  const env = { ...(options.env ?? process.env) };
  const cwd = resolve(options.cwd ?? process.cwd());
  const managed = join(getManagedToolsDir(env), binaryName(RIPGREP_CONFIG));
  const bundled =
    options.bundledPath === undefined
      ? getBundledRipgrepPath()
      : options.bundledPath;
  const win = platform() === "win32";
  const { searchPath, extensions, directories, relativePath, spawnEnv } =
    resolveExecutableSearch(env, cwd);
  const usesCwd =
    win ||
    relativePath ||
    !isAbsolute(managed) ||
    (bundled && !isAbsolute(bundled));
  const key = JSON.stringify([
    platform(),
    arch(),
    usesCwd ? cwd : null,
    managed,
    bundled,
    searchPath,
    extensions,
  ]);
  return {
    env,
    spawnEnv,
    cwd,
    probeCwd: usesCwd ? cwd : undefined,
    managed,
    bundled,
    directories,
    key,
  };
}

type Resolution = ReturnType<typeof resolution>;

function launchPath(command: string, cwd: string): string {
  return command === "rg" ? command : resolve(cwd, command);
}

async function works(
  command: string,
  context: Resolution,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    await runVersionProbe(launchPath(command, context.cwd), ["--version"], {
      cwd: context.probeCwd,
      env: context.spawnEnv,
      signal,
      timeoutMs: 2000,
    });
    return true;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

async function cachedProbe(
  command: string,
  stamp: string,
  context: Resolution,
  signal: AbortSignal,
): Promise<boolean> {
  const key = JSON.stringify([context.key, command]);
  const previous = cache.get(key);
  if (previous?.stamp === stamp && previous.expires > Date.now())
    return previous.works;
  const ok = await works(command, context, signal);
  remember(cache, key, {
    stamp,
    works: ok,
    expires: ok ? Infinity : Date.now() + RETRY_MS,
  });
  return ok;
}

async function probeFile(
  command: string,
  context: Resolution,
  signal: AbortSignal,
): Promise<boolean> {
  const stamp = await waitWithSignal(
    fileStamp(resolve(context.cwd, command)),
    signal,
  );
  return !!stamp && cachedProbe(command, stamp, context, signal);
}

function probe(
  context: Resolution,
  callerSignal?: AbortSignal,
): Promise<string | null> {
  return joinOperation(probes, context.key, callerSignal, async (shared) => {
    const signal = AbortSignal.any([shared, AbortSignal.timeout(10_000)]);
    if (await probeFile(context.managed, context, signal))
      return context.managed;
    const win = platform() === "win32";
    const dirs = win
      ? [context.cwd, ...context.directories]
      : context.directories;
    const names = win ? ["rg.exe", "rg.com", "rg"] : ["rg"];
    const candidates = dirs.flatMap((dir) =>
      names.map((name) => resolve(context.cwd, dir, name)),
    );
    const stamps = await waitWithSignal(
      Promise.all(candidates.map(fileStamp)),
      signal,
    );
    const stamp = stamps.join("|");
    if (await cachedProbe("rg", stamp, context, signal)) return "rg";
    if (context.bundled && (await probeFile(context.bundled, context, signal)))
      return context.bundled;
    return null;
  });
}

export function getRipgrepPath(
  options: RipgrepPathOptions = {},
): Promise<string | null> {
  return probe(resolution(options), options.signal);
}

async function getLatestVersion(
  repo: string,
  signal: AbortSignal,
): Promise<string> {
  const response = await fetch(
    `https://api.github.com/repos/${repo}/releases/latest`,
    {
      headers: { "User-Agent": APP_USER_AGENT },
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(NETWORK_TIMEOUT_MS),
      ]),
    },
  );

  if (!response.ok) {
    throw new Error(`GitHub API error: ${response.status}`);
  }

  const data = (await response.json()) as { tag_name: string };
  return data.tag_name.replace(/^v/, "");
}

async function downloadFile(
  url: string,
  dest: string,
  callerSignal: AbortSignal,
): Promise<void> {
  const signal = AbortSignal.any([
    callerSignal,
    AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  ]);
  const response = await fetch(url, { signal });

  if (!response.ok) {
    throw new Error(`Failed to download: ${response.status}`);
  }

  if (!response.body) {
    throw new Error("No response body");
  }

  const fileStream = createWriteStream(dest);
  await pipeline(Readable.fromWeb(response.body as never), fileStream, {
    signal,
  });
}

async function findBinaryRecursively(
  rootDir: string,
  binaryFileName: string,
): Promise<string | null> {
  const stack: string[] = [rootDir];

  while (stack.length > 0) {
    const currentDir = stack.pop();
    if (!currentDir) continue;

    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isFile() && entry.name === binaryFileName) {
        return fullPath;
      }
      if (entry.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }

  return null;
}

async function runExtractionCommand(
  command: string,
  args: string[],
  signal: AbortSignal,
): Promise<string | null> {
  try {
    await runBoundedChild(command, args, { timeoutMs: 30_000, signal });
    return null;
  } catch (error) {
    signal.throwIfAborted();
    return `${command}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

async function extractTarGzArchive(
  archivePath: string,
  extractDir: string,
  assetName: string,
  signal: AbortSignal,
): Promise<void> {
  const failure = await runExtractionCommand(
    "tar",
    ["xzf", archivePath, "-C", extractDir],
    signal,
  );
  if (failure) {
    throw new Error(`Failed to extract ${assetName}: ${failure}`);
  }
}

async function getWindowsTarCommand(): Promise<string> {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (systemRoot) {
    const systemTar = join(systemRoot, "System32", "tar.exe");
    if (
      await access(systemTar).then(
        () => true,
        () => false,
      )
    ) {
      return systemTar;
    }
  }
  return "tar.exe";
}

async function extractZipArchive(
  archivePath: string,
  extractDir: string,
  assetName: string,
  signal: AbortSignal,
): Promise<void> {
  const failures: string[] = [];

  if (platform() === "win32") {
    const tarFailure = await runExtractionCommand(
      await getWindowsTarCommand(),
      ["xf", archivePath, "-C", extractDir],
      signal,
    );
    if (!tarFailure) return;
    failures.push(tarFailure);

    const script =
      "& { param($archive, $destination) $ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath $archive -DestinationPath $destination -Force }";
    const powershellFailure = await runExtractionCommand(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        script,
        archivePath,
        extractDir,
      ],
      signal,
    );
    if (!powershellFailure) return;
    failures.push(powershellFailure);
  } else {
    const unzipFailure = await runExtractionCommand(
      "unzip",
      ["-q", archivePath, "-d", extractDir],
      signal,
    );
    if (!unzipFailure) return;
    failures.push(unzipFailure);

    const tarFailure = await runExtractionCommand(
      "tar",
      ["xf", archivePath, "-C", extractDir],
      signal,
    );
    if (!tarFailure) return;
    failures.push(tarFailure);
  }

  throw new Error(`Failed to extract ${assetName}: ${failures.join("; ")}`);
}

async function downloadRipgrep(
  context: Resolution,
  toolsDir: string,
  signal: AbortSignal,
): Promise<string> {
  const config = RIPGREP_CONFIG;
  const plat = platform();
  const architecture = arch();
  const version = await getLatestVersion(config.repo, signal);
  const assetName = config.getAssetName(version, plat, architecture);
  if (!assetName) {
    throw new Error(`Unsupported platform: ${plat}/${architecture}`);
  }

  const downloadUrl = `https://github.com/${config.repo}/releases/download/${config.tagPrefix}${version}/${assetName}`;
  const binaryFileName = binaryName(config);
  const binaryPath = join(toolsDir, binaryFileName);
  const marker = `${binaryPath}.install-stage`;
  const previous = await readFile(marker, "utf8").catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  });
  if (previous !== undefined) {
    if (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(previous))
      await rm(join(toolsDir, `.rg-${previous}`), {
        recursive: true,
        force: true,
      });
    await rm(marker);
  }
  const token = randomUUID();
  const staging = join(toolsDir, `.rg-${token}`);
  await writeFile(marker, token, { flag: "wx", mode: 0o600 });
  try {
    await mkdir(staging, { mode: 0o700 });
    const archivePath = join(
      staging,
      assetName.endsWith(".zip") ? "release.zip" : "release.tar.gz",
    );
    const extractDir = join(staging, "extract");
    await mkdir(extractDir);
    await downloadFile(downloadUrl, archivePath, signal);
    if (assetName.endsWith(".tar.gz")) {
      await extractTarGzArchive(archivePath, extractDir, assetName, signal);
    } else if (assetName.endsWith(".zip")) {
      await extractZipArchive(archivePath, extractDir, assetName, signal);
    } else {
      throw new Error(`Unsupported archive format: ${assetName}`);
    }

    const extractedDir = join(
      extractDir,
      assetName.replace(/\.(tar\.gz|zip)$/, ""),
    );
    const extractedBinaryCandidates = [
      join(extractedDir, binaryFileName),
      join(extractDir, binaryFileName),
    ];
    let extractedBinary: string | null = null;
    for (const candidate of extractedBinaryCandidates) {
      if (await fileStamp(candidate)) {
        extractedBinary = candidate;
        break;
      }
    }
    extractedBinary ??= await findBinaryRecursively(extractDir, binaryFileName);
    if (!extractedBinary) {
      throw new Error(
        `Binary not found in archive: expected ${binaryFileName} under ${extractDir}`,
      );
    }
    if (plat !== "win32") await chmod(extractedBinary, 0o755);
    if (!(await works(extractedBinary, context, signal))) {
      throw new Error(`${config.name} failed --version validation`);
    }
    signal.throwIfAborted();
    await rename(extractedBinary, binaryPath);
    remember(cache, JSON.stringify([context.key, context.managed]), {
      stamp: await fileStamp(binaryPath),
      works: true,
      expires: Infinity,
    });
    return context.managed;
  } finally {
    await rm(staging, { recursive: true, force: true });
    await rm(marker, { force: true });
  }
}

export async function ensureRipgrep(
  silent = false,
  options: RipgrepPathOptions = {},
): Promise<string | undefined> {
  const context = resolution(options);
  const existingPath = await probe(context, options.signal);
  if (existingPath) {
    return existingPath;
  }

  if (isOfflineModeEnabled(context.env)) {
    if (!silent) {
      console.warn(
        "ripgrep not found. Offline mode enabled, skipping download.",
      );
    }
    return undefined;
  }

  if (platform() === "android") {
    if (!silent) {
      console.warn("ripgrep not found. Install with: pkg install ripgrep");
    }
    return undefined;
  }

  if ((failedInstalls.get(context.key) ?? 0) > Date.now()) return undefined;
  if (!silent) {
    console.log("ripgrep not found. Downloading...");
  }

  try {
    const binaryPath = resolve(context.cwd, context.managed);
    await joinOperation(
      installations,
      binaryPath,
      options.signal,
      async (signal) => {
        const toolsDir = dirname(binaryPath);
        await mkdir(toolsDir, { recursive: true });
        return withFileLock(
          `${binaryPath}.install.lock`,
          async () => {
            if (await probeFile(context.managed, context, signal))
              return context.managed;
            return downloadRipgrep(context, toolsDir, signal);
          },
          { reapOnlyDeadOwner: true, retryMs: 250, timeoutMs: 240_000, signal },
        );
      },
    );
    if (!silent) {
      console.log(`ripgrep installed to ${context.managed}`);
    }
    return context.managed;
  } catch (error) {
    options.signal?.throwIfAborted();
    remember(failedInstalls, context.key, Date.now() + RETRY_MS);
    if (!silent) {
      console.warn(
        `Failed to download ripgrep: ${error instanceof Error ? error.message : error}`,
      );
    }
    return undefined;
  }
}

export async function getRipgrepBinDir(
  options: RipgrepPathOptions = {},
): Promise<string | undefined> {
  const rgPath = await getRipgrepPath(options);
  if (!rgPath || !isAbsolute(rgPath)) return undefined;
  return dirname(rgPath);
}

const execFileAsync = promisify(execFile);

export async function execRipgrep(
  command: string,
  args: string[],
  options: { cwd: string; maxBuffer: number; signal?: AbortSignal },
) {
  const context = resolution(options);
  const runtimeEnv = getRuntimeExecutionEnv(
    context.spawnEnv,
    getRuntimeContext()?.executionSettings,
  );
  const execOptions = {
    ...options,
    cwd: context.cwd,
    env: runtimeEnv,
    windowsHide: true,
  };
  const exec = async (file: string) => {
    const rawLauncher = [launchPath(file, context.cwd), ...args];
    const sandboxed = await applyShellSandbox(
      rawLauncher,
      context.cwd,
      runtimeEnv,
      { skipProcessIsolation: true },
    );
    options.signal?.throwIfAborted();
    const [executable, ...executableArgs] = sandboxed.launcher;
    if (!executable) {
      throw new Error("Ripgrep sandbox failed to produce an executable");
    }
    return execFileAsync(executable, executableArgs, {
      ...execOptions,
      env: sandboxed.env,
    });
  };
  try {
    return await exec(command);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "EACCES") throw error;
    options.signal?.throwIfAborted();
    cache.delete(JSON.stringify([context.key, command]));
    const fallback = await ensureRipgrep(true, {
      ...options,
      cwd: context.cwd,
      env: context.env,
    });
    if (!fallback) throw error;
    return exec(fallback);
  }
}
