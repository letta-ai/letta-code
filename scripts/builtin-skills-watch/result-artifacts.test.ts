import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverReviewArtifacts } from "./result-artifacts.ts";

const CANDIDATE = "creating-skills@aaaaaaaaaaaa-abcdef0123456789";

describe("review artifact discovery", () => {
  test("rejects duplicate results for one candidate", () => {
    const directory = mkdtempSync(join(tmpdir(), "skill-artifacts-"));
    try {
      mkdirSync(join(directory, "first"));
      mkdirSync(join(directory, "second"));
      for (const subdirectory of ["first", "second"]) {
        writeFileSync(
          join(directory, subdirectory, "result.json"),
          JSON.stringify({ candidate_id: CANDIDATE }),
        );
      }
      expect(() => discoverReviewArtifacts(directory)).toThrow(
        `duplicate review result for ${CANDIDATE}`,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
