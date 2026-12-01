import { createHash, randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { getLocalBackendStorageDir } from "@/utils/local-backend-paths";
import {
  deleteKeychainSecret,
  getKeychainSecret,
  getServiceName,
  isKeychainAvailable,
  setSecretValue,
} from "@/utils/secrets";

function hasCode(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}

async function readOptional(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

async function publish(path: string, value: string, exclusive: boolean) {
  const temporary = `${path}.${randomUUID()}`;
  try {
    await writeFile(temporary, value, { flag: "wx", mode: 0o600 });
    if (exclusive) await link(temporary, path);
    else await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function localMcpOAuthStorage() {
  const service = createHash("sha256").update(getServiceName()).digest("hex");
  const directory = join(
    getLocalBackendStorageDir(),
    "secrets",
    "mcp-oauth",
    service,
  );

  async function backend(
    key: string,
    persist: boolean,
  ): Promise<"file" | "keychain"> {
    const path = join(directory, `${key}.backend`);
    const saved = await readOptional(path);
    if (saved === "file" || saved === "keychain") return saved;
    if (saved !== null) throw new Error("Invalid MCP OAuth storage backend");
    const selected = (await isKeychainAvailable()) ? "keychain" : "file";
    if (!persist) return selected;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await publish(path, selected, true);
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      return backend(key, false);
    }
    return selected;
  }

  return {
    namespace: directory,
    storage: {
      async get(key: string) {
        return (await backend(key, false)) === "file"
          ? readOptional(join(directory, key))
          : getKeychainSecret(key);
      },
      async set(key: string, value: string) {
        if ((await backend(key, true)) === "keychain")
          return setSecretValue(key, value);
        await publish(join(directory, key), value, false);
      },
      async delete(key: string) {
        if ((await backend(key, true)) === "keychain")
          return deleteKeychainSecret(key);
        try {
          await unlink(join(directory, key));
          return true;
        } catch (error) {
          if (hasCode(error, "ENOENT")) return false;
          throw error;
        }
      },
    },
  };
}
