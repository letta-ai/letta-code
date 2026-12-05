import { describe, expect, test } from "bun:test";
import {
  parseMemoryConstraintsConfig,
  validateMemoryTreeConstraints,
} from "@/memory-constraints";

describe("public memory constraints contract", () => {
  test("validates an externally supplied tree with trusted policy", async () => {
    const errors = await validateMemoryTreeConstraints(
      {
        async listFiles() {
          return [
            { path: "MEMORY.md", mode: "100644" },
            { path: "notes.md", mode: "100644" },
            { path: "reference/link.md", mode: "120000" },
            { path: "skills/example.md", mode: "100644" },
          ];
        },
        async readFile(path) {
          if (path === "MEMORY.md") return new TextEncoder().encode("\uFEFF😀");
          if (path === "notes.md") return new TextEncoder().encode("abc");
          throw new Error(`Should not read excluded or symlink file: ${path}`);
        },
      },
      {
        layout: "root-marker",
        requireRootMarker: true,
        config: { version: 1, maxCoreMemoryCharacters: 4 },
      },
    );
    expect(errors).toEqual([
      "reference/link.md: missing required index reference/MEMORY.md",
      "reference/link.md: memory Markdown must be a regular file",
      "core memory: 5 characters exceeds 4 from maxCoreMemoryCharacters",
    ]);
  });
  test("preserves missing defaults and ordered nullable overrides", () => {
    const policy = {
      version: 1 as const,
      fileCharacterLimits: [
        { pattern: "reference/**", maxCharacters: null },
        { pattern: "*.md", maxCharacters: 12 },
      ],
    };
    expect(parseMemoryConstraintsConfig(JSON.stringify(policy))).toEqual(
      policy,
    );
    expect(parseMemoryConstraintsConfig('{"version":1}')).toEqual({
      version: 1,
    });
  });

  test.each([
    ["null", "expected a JSON object"],
    ['{"version":1,"readOnlyFiles":["../secret"]}', "repo-relative glob"],
    ['{"version":1,"readOnlyFiles":["a**"]}', "complete path segment"],
    ['{"version":2}', "version must be 1"],
    ['{"version":1,"unknown":1}', "unknown field 'unknown'"],
    ['{"version":1,"maxDepth":-1}', "maxDepth must be a non-negative integer"],
    [
      '{"version":1,"maxFileCharacters":null}',
      "maxFileCharacters must be a positive integer",
    ],
    [
      '{"version":1,"maxCoreMemoryCharacters":0}',
      "maxCoreMemoryCharacters must be a positive integer",
    ],
    [
      '{"version":1,"fileCharacterLimits":[{"pattern":"x**","maxCharacters":1}]}',
      "'**' must be a complete path segment",
    ],
    [
      '{"version":1,"fileCharacterLimits":[{"pattern":"../x","maxCharacters":1}]}',
      "repo-relative glob",
    ],
    [
      '{"version":1,"fileCharacterLimits":[{"pattern":"x"}]}',
      "maxCharacters must be a positive integer or null",
    ],
  ])("rejects invalid policy %s", (content, message) => {
    expect(() => parseMemoryConstraintsConfig(content)).toThrow(message);
  });
  async function cappedPaths(
    pattern: string,
    paths: string[],
  ): Promise<string[]> {
    const errors = await validateMemoryTreeConstraints(
      {
        async listFiles() {
          return paths.map((path) => ({ path, mode: "100644" }));
        },
        async readFile() {
          throw new Error("countCharacters must be preferred when provided");
        },
        async countCharacters() {
          return 3;
        },
      },
      {
        layout: "shared-memory",
        requireRootMarker: false,
        config: {
          version: 1,
          maxFileCharacters: 1,
          fileCharacterLimits: [{ pattern, maxCharacters: null }],
        },
      },
    );
    return errors.map((error) => error.split(":")[0] ?? error);
  }

  test.each([
    ["*.md", ["notes.md", "reference/notes.md"], ["reference/notes.md"]],
    [
      "reference/**/*.md",
      ["reference/api.md", "reference/a/b/deep.md", "system/api.md"],
      ["system/api.md"],
    ],
    [
      "**/MEMORY.md",
      ["MEMORY.md", "reference/MEMORY.md", "MEMORY-x.md"],
      ["MEMORY-x.md"],
    ],
    ["v?.md", ["v1.md", "v10.md", "v/.md"], ["v10.md", "v/.md"]],
    ["a.b.md", ["a.b.md", "aXb.md"], ["aXb.md"]],
  ])(
    "resolves glob override %s with path-segment semantics",
    async (pattern, paths, expectedCapped) => {
      expect(await cappedPaths(pattern, paths)).toEqual(expectedCapped);
    },
  );
});
