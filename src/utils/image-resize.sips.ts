import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBoundedChild } from "./bounded-child";

export async function convertHeicToJpegWithSips(
  buffer: Buffer,
  signal?: AbortSignal,
): Promise<Buffer> {
  const workDir = await mkdtemp(join(tmpdir(), "letta-heic-sips-"));
  const inputPath = join(workDir, "input.heic");
  const outputPath = join(workDir, "output.jpg");

  try {
    await writeFile(inputPath, buffer);
    await runBoundedChild(
      "/usr/bin/sips",
      [
        "-s",
        "format",
        "jpeg",
        "-s",
        "formatOptions",
        "90",
        inputPath,
        "--out",
        outputPath,
      ],
      { timeoutMs: 30_000, signal },
    );
    if ((await stat(outputPath)).size > 64 * 1024 * 1024)
      throw new Error("sips exceeded the output limit");

    return Buffer.from(await readFile(outputPath));
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
