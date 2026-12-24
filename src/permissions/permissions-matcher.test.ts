import { expect, test } from "bun:test";
import {
  matchesBashPattern,
  matchesFilePattern,
  matchesToolPattern,
} from "@/permissions/matcher";
import { checkPermission } from "./checker";
import { cliPermissions } from "./cli-permissions-instance";

test("File pattern: recursive glob", () => {
  expect(
    matchesFilePattern(
      "Read(src/utils/helper.ts)",
      "Read(src/**)",
      "/Users/test/project",
    ),
  ).toBe(true);
  expect(
    matchesFilePattern(
      "Read(src/deep/nested/file.ts)",
      "Read(src/**)",
      "/Users/test/project",
    ),
  ).toBe(true);
  expect(
    matchesFilePattern(
      "Read(other/file.ts)",
      "Read(src/**)",
      "/Users/test/project",
    ),
  ).toBe(false);
});

test("File pattern: absolute path with // prefix", () => {
  if (process.platform === "win32") return;

  expect(
    matchesFilePattern(
      "Read(/Users/test/docs/api.md)",
      "Read(//Users/test/docs/**)",
      "/Users/test/project",
    ),
  ).toBe(true);
});

test("File pattern: tilde expansion", () => {
  if (process.platform === "win32") return;

  const homedir = require("node:os").homedir();
  expect(
    matchesFilePattern(
      `Read(${homedir}/.zshrc)`,
      "Read(~/.zshrc)",
      "/Users/test/project",
    ),
  ).toBe(true);
});

test("File pattern: tool name mismatch doesn't match", () => {
  expect(
    matchesFilePattern(
      "Read(file.txt)",
      "Write(file.txt)",
      "/Users/test/project",
    ),
  ).toBe(false);
});

test("File pattern: secrets directory", () => {
  expect(
    matchesFilePattern(
      "Read(secrets/api-key.txt)",
      "Read(secrets/**)",
      "/Users/test/project",
    ),
  ).toBe(true);
  expect(
    matchesFilePattern(
      "Read(secrets/nested/deep/file.txt)",
      "Read(secrets/**)",
      "/Users/test/project",
    ),
  ).toBe(true);
  expect(
    matchesFilePattern(
      "Read(config/secrets.txt)",
      "Read(secrets/**)",
      "/Users/test/project",
    ),
  ).toBe(false);
});

test("Bash pattern: wildcard prefix match", () => {
  expect(matchesBashPattern("Bash(git diff)", "Bash(git diff:*)")).toBe(true);
  expect(matchesBashPattern("Bash(git diff HEAD)", "Bash(git diff:*)")).toBe(
    true,
  );
  expect(
    matchesBashPattern("Bash(git diff --cached)", "Bash(git diff:*)"),
  ).toBe(true);
  expect(matchesBashPattern("Bash(git status)", "Bash(git diff:*)")).toBe(
    false,
  );
});

test("Bash pattern: canonical git -C commands match git subcommand rules", () => {
  expect(
    matchesBashPattern(
      "Bash(git -C /Users/test/project/repo status --short)",
      "Bash(git status:*)",
    ),
  ).toBe(true);
  expect(
    matchesBashPattern(
      "Bash(git -C /Users/test/project/repo diff -- assets/css/styles.css)",
      "Bash(git diff:*)",
    ),
  ).toBe(true);
});

test("Bash pattern: empty command", () => {
  expect(matchesBashPattern("Bash()", "Bash()")).toBe(true);
  expect(matchesBashPattern("Bash()", "Bash(:*)")).toBe(true);
});

test("Bash pattern: special characters in command", () => {
  expect(matchesBashPattern("Bash(echo 'hello world')", "Bash(echo:*)")).toBe(
    true,
  );
  expect(matchesBashPattern('Bash(grep -r "test" .)', "Bash(grep:*)")).toBe(
    true,
  );
});

test("Bash pattern: skill-scoped prefix matches same skill scripts", () => {
  expect(
    matchesBashPattern(
      "Bash(npx tsx /tmp/letta/src/skills/builtin/letta/creating-skills/scripts/init-skill.ts foo)",
      "Bash(npx tsx /tmp/letta/src/skills/builtin/letta/creating-skills:*)",
    ),
  ).toBe(true);
  expect(
    matchesBashPattern(
      "Bash(npx tsx /tmp/letta/src/skills/builtin/letta/creating-skills/scripts/package-skill.ts bar)",
      "Bash(npx tsx /tmp/letta/src/skills/builtin/letta/creating-skills:*)",
    ),
  ).toBe(true);
});

test("Bash pattern: skill-scoped prefix does not match other skills", () => {
  expect(
    matchesBashPattern(
      "Bash(npx tsx /tmp/letta/src/skills/builtin/letta/messaging-agents/scripts/send.ts)",
      "Bash(npx tsx /tmp/letta/src/skills/builtin/letta/creating-skills:*)",
    ),
  ).toBe(false);
});

test("Bash pattern: exact rules match wrapped shell launchers", () => {
  expect(
    matchesBashPattern(
      `Bash(bash -lc "sed -n '150,360p' src/permissions/mode.ts")`,
      "Bash(sed -n '150,360p' src/permissions/mode.ts)",
    ),
  ).toBe(true);
});

test("Bash pattern: wildcard rules match wrapped shell launchers", () => {
  expect(
    matchesBashPattern(
      `Bash(sh -c "rg -n 'analyzeBashApproval' src/permissions")`,
      "Bash(rg:*)",
    ),
  ).toBe(true);
});

test("Bash pattern: wildcard rules match export setup plus curl lookups", () => {
  expect(
    matchesBashPattern(
      'Bash(export EXAMPLE_API_KEY=$(grep -E "^EXAMPLE_API_KEY=" .env | cut -d= -f2) && curl -s -u "$EXAMPLE_API_KEY:" "https://api.stripe.com/v1/customers/cus_examplecustomer0001" | jq -r "{id, email, name, description}")',
      "Bash(curl:*)",
    ),
  ).toBe(true);

  expect(
    matchesBashPattern(
      'Bash(export EXAMPLE_API_KEY=$(grep -E "^EXAMPLE_API_KEY=" .env | cut -d= -f2) && curl -s -u "$EXAMPLE_API_KEY:" "https://api.stripe.com/v1/customers/cus_examplecustomer0002" | jq -r "{id, email, name, description}")',
      "Bash(curl:*)",
    ),
  ).toBe(true);
});

test("Tool pattern: case sensitivity", () => {
  expect(matchesToolPattern("WebFetch", "webfetch")).toBe(false);
  expect(matchesToolPattern("WebFetch", "WebFetch")).toBe(true);
});

test("File pattern: Windows-style backslashes in pattern", () => {
  expect(
    matchesFilePattern(
      "Edit(.skills/obsidian-mcp/scripts/foo.js)",
      "Edit(.skills\\obsidian-mcp\\scripts/**)",
      "/project",
    ),
  ).toBe(true);
});

test("File pattern: Edit(**) matches any path with backslashes", () => {
  expect(
    matchesFilePattern(
      "Edit(skills\\obsidian-mcp\\scripts\\foo.js)",
      "Edit(**)",
      "D:\\Coding\\Project",
    ),
  ).toBe(true);
});

test("File pattern: Windows absolute path in working directory", () => {
  expect(
    matchesFilePattern(
      "Edit(src/file.ts)",
      "Edit(src/**)",
      "D:\\Coding\\Project",
    ),
  ).toBe(true);
});

test("File pattern: canonical Windows path matches a relative rule", () => {
  expect(
    matchesFilePattern(
      "Read(C:/Users/test/project/.env)",
      "Read(.env)",
      "C:/Users/test/project",
    ),
  ).toBe(true);
});

test("File pattern: Windows drive-letter matching is case-insensitive", () => {
  const query = "Edit(c:\\users\\aaron\\repo\\src\\file.ts)";
  const workingDir = "C:\\Users\\Aaron\\repo";

  expect(
    matchesFilePattern(query, "Edit(C:/Users/Aaron/repo/src/**)", workingDir),
  ).toBe(true);
});

test("File pattern: UNC absolute path matches normalized UNC pattern", () => {
  const query = "Edit(\\\\server\\share\\folder\\file.md)";
  const workingDir = "C:\\Users\\Aaron\\repo";

  expect(
    matchesFilePattern(query, "Edit(//server/share/folder/**)", workingDir),
  ).toBe(true);
});

test("File pattern: extended Windows drive path matches canonical drive pattern", () => {
  const query = String.raw`Edit(\\?\C:\Users\Aaron\folder\file.md)`;
  const workingDir = String.raw`C:\Users\Aaron\repo`;

  expect(
    matchesFilePattern(query, "Edit(C:/Users/Aaron/folder/**)", workingDir),
  ).toBe(true);
});

test("File pattern: extended UNC pattern matches UNC query path", () => {
  const query = String.raw`Edit(\\server\share\folder\file.md)`;
  const workingDir = String.raw`C:\Users\Aaron\repo`;

  expect(
    matchesFilePattern(
      query,
      "Edit(//?/UNC/server/share/folder/**)",
      workingDir,
    ),
  ).toBe(true);
});

test("Bash pattern: multiline command rules match", () => {
  const pattern = `Bash(curl -s http://localhost:4321/intro 2>/dev/null | grep -o\n'class="[^"]*"' | sort -u:*)`;
  const query = `Bash(curl -s http://localhost:4321/intro 2>/dev/null | grep -o\n'class="[^"]*"' | sort -u | head -20)`;

  expect(matchesBashPattern(query, pattern)).toBe(true);
});

test.each([false, true])(
  "keeps local and external permissions distinct with permission v2 %s",
  (canonicalizeToolNames) => {
    const options = { canonicalizeToolNames };
    expect(matchesToolPattern("Agent", "Dispatch", options)).toBe(true);
    expect(matchesToolPattern("Handoff", "Task", options)).toBe(true);
    expect(matchesToolPattern("Agent", "Task", options)).toBe(false);
    expect(matchesToolPattern("Handoff", "Dispatch", options)).toBe(false);
    expect(matchesToolPattern("Handoff", "Agent", options)).toBe(false);
  },
);

for (const tool of ["ApplyPatch", "apply_patch"]) {
  test(`${tool} checks the source and destination of a move`, () => {
    const check = (
      destination: string,
      rules: Parameters<typeof checkPermission>[2],
      mode: "standard" | "acceptEdits" = "standard",
    ) =>
      checkPermission(
        tool,
        {
          input: `*** Begin Patch\n*** Update File: src/a\n*** Move to: ${destination}\n@@\n-old\n+new\n*** End Patch`,
        },
        rules,
        process.cwd(),
        { mode },
      );
    const path = "src/../private/b";
    expect(check(path, { allow: [tool] }).decision).toBe("allow");
    expect(check(path, { deny: ["ApplyPatch(src/**)"] }).decision).toBe("deny");
    expect(check(path, { allow: ["ApplyPatch(src/**()"] }).decision).toBe(
      "ask",
    );
    expect(check(path, { deny: ["Write(private/**)"] }).decision).toBe("deny");
    expect(check(path, { alwaysAsk: ["Edit(private/**)"] }).decision).toBe(
      "alwaysAsk",
    );
    expect(
      check(path, { ask: ["ApplyPatch(private/**)"], allow: [tool] })
        .matchedRule,
    ).toBe("ApplyPatch(private/**)");
    expect(check(path, { allow: ["ApplyPatch(src/**)"] }).decision).toBe("ask");
    expect(check(path, { allow: ["Edit(private/**)"] }).decision).toBe("ask");
    expect(check("src/b", { allow: ["Write(src/**)"] }).decision).toBe("allow");
    expect(check("src/b", { deny: ["ApplyPatch(private/**)"] }).decision).toBe(
      "ask",
    );
    expect(check("src/b", {}, "acceptEdits").decision).toBe("allow");
    expect(check(".letta/settings.json", {}, "acceptEdits").decision).toBe(
      "ask",
    );
    const previous = cliPermissions.getDisallowedTools();
    try {
      cliPermissions.setDisallowedTools("apply_patch(private/**)");
      expect(check(path, {}, "acceptEdits").decision).toBe("deny");
    } finally {
      cliPermissions.setDisallowedTools(previous.join(","));
    }
    for (const input of [
      "*** Begin Patch\n*** End Patch",
      "*** Add File: src/a",
      "*** Begin Patch\n*** Add File: src/a\ninvalid\n*** End Patch",
    ]) {
      expect(
        checkPermission(
          tool,
          { input },
          { allow: [`${tool}(src/**)`] },
          process.cwd(),
          { mode: "standard" },
        ).decision,
      ).toBe("ask");
    }
  });
}
