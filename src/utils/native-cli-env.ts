import { homedir } from "node:os";
import { posix, win32 } from "node:path";

export function withNativeCliPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (platform === "win32") {
    const pathKeys = Object.keys(env).filter(
      (key) => key.toLowerCase() === "path",
    );
    const pathKey = pathKeys[0] ?? "Path";
    const home = env.USERPROFILE || env.HOME || homedir();
    const localAppData =
      env.LOCALAPPDATA || win32.join(home, "AppData", "Local");
    const paths = [
      ...(env[pathKey] ?? "").split(";").filter(Boolean),
      win32.join(home, ".local", "bin"),
      win32.join(localAppData, "agy", "bin"),
    ];
    const seen = new Set<string>();
    const uniquePaths = paths.filter((entry) => {
      const key = entry.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const result = { ...env, [pathKey]: uniquePaths.join(";") };
    for (const duplicate of pathKeys.slice(1)) delete result[duplicate];
    return result;
  }
  const nativeBin = posix.join(env.HOME || homedir(), ".local", "bin");
  const paths = (env.PATH ?? "/usr/bin:/bin").split(":");
  const fallbacks = [nativeBin];
  if (platform === "darwin") {
    fallbacks.push("/opt/homebrew/bin", "/usr/local/bin");
  }
  for (const bin of fallbacks) {
    if (!paths.includes(bin)) paths.push(bin);
  }
  return { ...env, PATH: paths.join(":") };
}
