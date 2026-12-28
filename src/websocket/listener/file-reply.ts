import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { assertPathAllowed } from "@/permissions/org-file-policy";
import { decodeUtf8TextStrict } from "@/utils/text-files";
import { MAX_BASE64_READ_BYTES, WIRE_LIMITS } from "./outbound-scheduler";

export async function readFileReply(
  path: string,
  encoding: "base64" | "utf8",
): Promise<string> {
  assertPathAllowed(path);
  const flags =
    process.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NONBLOCK;
  const handle = await open(path, flags);
  try {
    const budget = WIRE_LIMITS.SCOPE_BYTES - 8192;
    const maxBytes = encoding === "base64" ? MAX_BASE64_READ_BYTES : budget;
    const tooLarge = () =>
      new Error("File too large for a single read_file response");
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("read_file requires a regular file");
    if (stat.size > maxBytes) throw tooLarge();
    const chunks: Buffer[] = [];
    let length = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(
        Math.min(64 * 1024, maxBytes - length + 1),
      );
      const { bytesRead } = await handle.read(chunk);
      if (!bytesRead) break;
      length += bytesRead;
      if (length > maxBytes) throw tooLarge();
      chunks.push(chunk.subarray(0, bytesRead));
    }
    const bytes = Buffer.concat(chunks, length);
    if (encoding === "base64") return bytes.toString("base64");
    const text = decodeUtf8TextStrict(bytes, path);
    let encoded = length;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code < 32)
        encoded +=
          code === 8 || code === 9 || code === 10 || code === 12 || code === 13
            ? 1
            : 5;
      else if (code === 34 || code === 92) encoded++;
      if (encoded > budget) throw tooLarge();
    }
    return text;
  } finally {
    await handle.close();
  }
}
