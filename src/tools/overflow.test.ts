import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getOverflowDirectory, writeOverflowFile } from "@/tools/impl/overflow";

describe("overflow utilities", () => {
  const testWorkingDir = "/test/project/path";
  let overflowDir: string;

  beforeEach(() => {
    overflowDir = getOverflowDirectory(testWorkingDir);
  });

  afterEach(() => {
    if (fs.existsSync(overflowDir)) {
      const files = fs.readdirSync(overflowDir);
      for (const file of files) {
        fs.unlinkSync(path.join(overflowDir, file));
      }
      try {
        fs.rmdirSync(overflowDir);
      } catch {}
    }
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
      const scratchDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "overflow-scratch-"),
      );
      const prevScratch = process.env.LETTA_SANDBOX_SCRATCH_DIR;
      process.env.LETTA_SANDBOX_SCRATCH_DIR = scratchDir;
      try {
        expect(getOverflowDirectory(testWorkingDir)).toBe(
          path.join(scratchDir, "agent-tools"),
        );
        const writtenPath = writeOverflowFile(
          "confined output",
          testWorkingDir,
          "Bash",
        );
        expect(path.dirname(writtenPath)).toBe(
          path.join(scratchDir, "agent-tools"),
        );
        expect(fs.readFileSync(writtenPath, "utf-8")).toBe("confined output");
      } finally {
        if (prevScratch === undefined)
          delete process.env.LETTA_SANDBOX_SCRATCH_DIR;
        else process.env.LETTA_SANDBOX_SCRATCH_DIR = prevScratch;
        fs.rmSync(scratchDir, { recursive: true, force: true });
      }
    });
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
      expect(written).toBe("before OVERFLOW_TOKEN=<REDACTED> after");
    });
  });
});
