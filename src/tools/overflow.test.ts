import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runWithRuntimeContext } from "@/runtime-context";
import {
  cleanupOldOverflowFiles,
  getOverflowDirectory,
  getOverflowStats,
  writeOverflowFile,
} from "@/tools/impl/overflow";

describe("overflow utilities", () => {
  const testWorkingDir = "/test/project/path";
  const originalScratch = process.env.LETTA_SANDBOX_SCRATCH_DIR;
  const originalConfig = process.env.LETTA_CONFIG_DIR;
  let config: string;

  beforeEach(() => {
    config = fs.mkdtempSync(path.join(os.tmpdir(), "overflow-"));
    process.env.LETTA_CONFIG_DIR = config;
    delete process.env.LETTA_SANDBOX_SCRATCH_DIR;
  });

  afterEach(() => {
    if (originalScratch === undefined)
      delete process.env.LETTA_SANDBOX_SCRATCH_DIR;
    else process.env.LETTA_SANDBOX_SCRATCH_DIR = originalScratch;
    if (originalConfig === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = originalConfig;
    fs.rmSync(config, { recursive: true, force: true });
  });

  describe("getOverflowDirectory", () => {
    test("sanitizes working directory path", () => {
      const dir = getOverflowDirectory("/path/with spaces/and:colons");

      const sanitizedSegment = "path_with_spaces_and_colons";
      expect(dir).toContain(sanitizedSegment);
      expect(sanitizedSegment).not.toContain(" ");
      expect(sanitizedSegment).not.toContain(":");
    });

    test("routes overflow files into LETTA_SANDBOX_SCRATCH_DIR when confined", () => {
      process.env.LETTA_SANDBOX_SCRATCH_DIR = config;
      const writtenPath = runWithRuntimeContext({ conversationId: null }, () =>
        writeOverflowFile("confined output", testWorkingDir, "Bash"),
      );
      expect(path.dirname(writtenPath)).toBe(path.join(config, "agent-tools"));
      expect(fs.readFileSync(writtenPath, "utf-8")).toMatch(
        /^\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\] Bash\nconfined output$/,
      );
    });
  });

  test("isolates concurrent conversations and expires only stale overflow files", async () => {
    const root = getOverflowDirectory(testWorkingDir);
    const write = (conversationId: string | null) =>
      runWithRuntimeContext({ conversationId }, async () => {
        await Promise.resolve();
        return writeOverflowFile("output", testWorkingDir, "Read");
      });
    const [first, second, legacy] = await Promise.all([
      write("conv-one"),
      write("conv-two"),
      write(null),
    ]);
    expect(path.dirname(first)).toBe(path.join(root, "conv-one"));
    expect(path.dirname(second)).toBe(path.join(root, "conv-two"));
    expect(path.dirname(legacy)).toBe(root);
    fs.utimesSync(first, 1, 1);
    fs.utimesSync(legacy, 1, 1);
    const outside = path.join(config, "other.txt");
    fs.writeFileSync(outside, "keep");
    fs.utimesSync(outside, 1, 1);
    fs.symlinkSync(config, path.join(root, "conv-link"), "junction");
    expect(await cleanupOldOverflowFiles(testWorkingDir)).toBe(2);
    expect(fs.existsSync(first)).toBe(false);
    expect(fs.existsSync(legacy)).toBe(false);
    expect(fs.existsSync(outside)).toBe(true);
    expect(fs.existsSync(second)).toBe(true);
    expect(await getOverflowStats(testWorkingDir)).toMatchObject({
      fileCount: 1,
      totalSize: fs.statSync(second).size,
    });
  });

  test("keeps path components inside the scratch directory", () => {
    process.env.LETTA_SANDBOX_SCRATCH_DIR = config;
    const file = runWithRuntimeContext({ conversationId: "../other" }, () =>
      writeOverflowFile("data", testWorkingDir, "../Read\nFile"),
    );
    expect(path.dirname(path.dirname(file))).toBe(
      path.join(config, "agent-tools"),
    );
    expect(fs.readFileSync(file, "utf8").split("\n")).toHaveLength(2);
  });

  describe("writeOverflowFile", () => {
    test("scrubs invocation secrets before writing", () => {
      const secretValue = "supersecretoverflowvalue";
      const filePath = writeOverflowFile(
        `before ${secretValue} after`,
        testWorkingDir,
        "Bash",
        { OVERFLOW_TOKEN: secretValue },
      );

      const written = fs.readFileSync(filePath, "utf-8");
      expect(written).not.toContain(secretValue);
      expect(written.split("\n").slice(1)).toEqual([
        "before OVERFLOW_TOKEN=<REDACTED> after",
      ]);
    });
  });
});
