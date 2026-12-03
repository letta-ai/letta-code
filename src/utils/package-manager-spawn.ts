import {
  type ChildProcess,
  type SpawnOptions,
  spawn,
} from "node:child_process";
import { posix, win32 } from "node:path";
import crossSpawn from "cross-spawn";

export type PackageManagerProcessFactory = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => ChildProcess;

function windowsPathEntries(value: string): string[] {
  const entries: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '"') quoted = !quoted;
    if (!quoted && value[i] === ";") {
      entries.push(value.slice(start, i));
      start = i + 1;
    }
  }
  return [...entries, value.slice(start)];
}

export function resolveExecutableSearch(
  env: NodeJS.ProcessEnv,
  cwd: string,
  platform = process.platform,
) {
  const win = platform === "win32";
  const paths = win ? win32 : posix;
  const envKey = (name: string) =>
    win
      ? (Object.keys(env)
          .sort()
          .find((key) => key.toUpperCase() === name) ?? name)
      : name;
  const pathKey = envKey("PATH");
  const searchPath =
    env[pathKey] ?? (win ? (process.env.PATH ?? "") : "/usr/bin:/bin");
  const entries = win ? windowsPathEntries(searchPath) : searchPath.split(":");
  const directories = entries.map((entry) =>
    win && entry.startsWith('"') && entry.endsWith('"')
      ? entry.slice(1, -1)
      : entry,
  );
  const relativePath = directories.some((dir) => !paths.isAbsolute(dir));
  const spawnEnv = relativePath
    ? {
        ...env,
        [pathKey]: directories
          .map((dir, index) => {
            if (paths.isAbsolute(dir)) return entries[index];
            const absolute = paths.resolve(cwd, dir);
            return win && absolute.includes(";") ? `"${absolute}"` : absolute;
          })
          .join(paths.delimiter),
      }
    : env;
  const extensions = env[envKey("PATHEXT")];
  return { searchPath, extensions, directories, relativePath, spawnEnv };
}

function isWindowsCommandShim(command: string): boolean {
  return /\.(?:cmd|bat)$/i.test(command);
}

export function getCommandProcessFactory({
  nativeSpawn = spawn,
  platform = process.platform,
  windowsSpawn = crossSpawn,
}: {
  nativeSpawn?: PackageManagerProcessFactory;
  platform?: NodeJS.Platform;
  windowsSpawn?: PackageManagerProcessFactory;
} = {}): PackageManagerProcessFactory {
  return platform === "win32" ? windowsSpawn : nativeSpawn;
}

export function getPackageManagerProcessFactory({
  nativeSpawn = spawn,
  platform = process.platform,
  windowsSpawn = crossSpawn,
}: {
  nativeSpawn?: PackageManagerProcessFactory;
  platform?: NodeJS.Platform;
  windowsSpawn?: PackageManagerProcessFactory;
} = {}): PackageManagerProcessFactory {
  if (platform !== "win32") {
    return nativeSpawn;
  }

  return (command, args, options) => {
    const spawnImpl = isWindowsCommandShim(command)
      ? windowsSpawn
      : nativeSpawn;
    return spawnImpl(command, args, options);
  };
}
