import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { withFileLock } from "@/utils/file-lock";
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

async function unlinkIfPresent(path: string) {
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}

async function publish(path: string, value: string) {
  const temporary = `${path}.${randomUUID()}`;
  try {
    await writeFile(temporary, value, { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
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
    await publish(path, selected);
    return selected;
  }

  async function mutate<T>(key: string, operation: () => Promise<T>) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return withFileLock(join(directory, `${key}.lock`), operation, {
      reapOnlyDeadOwner: true,
    });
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
        return mutate(key, async () => {
          if ((await backend(key, true)) === "keychain")
            return setSecretValue(key, value);
          await publish(join(directory, key), value);
        });
      },
      async delete(key: string) {
        return mutate(key, async () => {
          const deleted =
            (await backend(key, false)) === "keychain"
              ? await deleteKeychainSecret(key)
              : await unlinkIfPresent(join(directory, key));
          await rm(join(directory, `${key}.backend`), { force: true });
          return deleted;
        });
      },
    },
  };
}
