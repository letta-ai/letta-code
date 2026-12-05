import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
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
