import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { singleFlight, waitWithSignal } from "./single-flight";

const pendingShims = new Map<string, Promise<string>>();
let installedShim: { file: string; stamp: string } | undefined;

async function shimStamp(file: string): Promise<string> {
  if (process.platform !== "win32") await access(file, constants.X_OK);
  const info = await stat(file, { bigint: true });
  return [
    info.dev,
    info.ino,
    info.mode,
    info.mtimeNs,
    info.ctimeNs,
    info.size,
  ].join(":");
}

async function publishShim(
  shimDir: string,
  file: string,
  content: string,
  signal: AbortSignal,
): Promise<string> {
  const stamp = await shimStamp(file).catch(() => "");
  if (installedShim?.file === file && installedShim.stamp === stamp)
    return shimDir;
  if (
    stamp &&
    (await readFile(file, { encoding: "utf8", signal }).catch(() => null)) ===
      content
  ) {
    installedShim = { file, stamp };
    return shimDir;
  }
  await mkdir(shimDir, { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: "wx", mode: 0o755, signal });
    const newStamp = await shimStamp(temporary);
    signal.throwIfAborted();
    await rename(temporary, file);
    installedShim = { file, stamp: newStamp };
    return shimDir;
  } finally {
    await rm(temporary, { force: true });
  }
}

export function ensureShim(
  shimDir: string,
  file: string,
  content: string,
): Promise<string> {
  return singleFlight(pendingShims, file, () => {
    const signal = AbortSignal.timeout(5000);
    return waitWithSignal(publishShim(shimDir, file, content, signal), signal);
  });
}
