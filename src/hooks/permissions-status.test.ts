import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const bash = Bun.which("bash");
const jq = Bun.which("jq");
const hook = resolve(import.meta.dir, "../../hooks/permissions-status.sh");

async function localSettingsSection(content?: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "permission-status-"));
  try {
    await mkdir(join(directory, ".letta"));
    if (content !== undefined) {
      await writeFile(
        join(directory, ".letta", "settings.local.json"),
        content,
      );
    }
    if (!bash) {
      throw new Error("Bash is unavailable");
    }
    const process = Bun.spawn([bash, hook], {
      cwd: directory,
      env: {
        ...Bun.env,
        HOME: directory,
        XDG_CONFIG_HOME: join(directory, "xdg"),
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    process.stdin.write(
      JSON.stringify({
        tool_name: "Bash",
        working_directory: directory.replaceAll("\\", "/"),
      }),
    );
    process.stdin.end();
    const [stdout] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    const section = stdout.split("Project Local Settings")[1];
    expect(section).toBeDefined();
    return section?.split("═")[0] ?? "";
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe.skipIf(!bash || !jq)(
  "permissions status configuration parsing",
  () => {
    for (const [name, content] of [
      ["malformed JSON", '{"permissions":'],
      ["integer allow rules", '{"permissions":{"allow":7}}'],
      ["integer deny rules", '{"permissions":{"deny":7}}'],
      ["integer ask rules", '{"permissions":{"ask":7}}'],
      ["string rules", '{"permissions":{"allow":"Read"}}'],
      [
        "valid rules followed by an extraction error",
        '{"permissions":{"allow":["Read"],"deny":7}}',
      ],
    ]) {
      test(`reports ${name} instead of an empty permission source`, async () => {
        const section = await localSettingsSection(content);
        expect(section).toContain("Unable to read permissions");
        expect(section).not.toContain("(none)");
      });
    }

    test("validates allow object", async () => {
      const section = await localSettingsSection(
        '{"permissions": {"allow": {"one": "Read"}}}',
      );
      expect(section).toContain("Unable to read permissions");
      expect(section).not.toContain("(none)");
    });

    test("validates deny boolean", async () => {
      const section = await localSettingsSection(
        '{"permissions": {"deny": false}}',
      );
      expect(section).toContain("Unable to read permissions");
      expect(section).not.toContain("(none)");
    });

    test("validates allow number member", async () => {
      const section = await localSettingsSection(
        '{"permissions": {"allow": [7]}}',
      );
      expect(section).toContain("Unable to read permissions");
      expect(section).not.toContain("(none)");
    });

    test("validates allow null member", async () => {
      const section = await localSettingsSection(
        '{"permissions": {"allow": [null]}}',
      );
      expect(section).toContain("Unable to read permissions");
      expect(section).not.toContain("(none)");
    });

    test("validates ask object member", async () => {
      const section = await localSettingsSection(
        '{"permissions": {"ask": [{"tool": "Bash"}]}}',
      );
      expect(section).toContain("Unable to read permissions");
      expect(section).not.toContain("(none)");
    });

    test("validates partial strings then invalid", async () => {
      const section = await localSettingsSection(
        '{"permissions": {"allow": ["Read"], "ask": [4]}}',
      );
      expect(section).toContain("Unable to read permissions");
      expect(section).not.toContain("(none)");
    });

    test("validates null permissions", async () => {
      const section = await localSettingsSection('{"permissions": null}');
      expect(section).toContain("(none)");
      expect(section).not.toContain("Unable to read permissions");
    });

    test("validates valid string rules", async () => {
      const section = await localSettingsSection(
        '{"permissions": {"allow": ["Read"], "deny": ["Bash"], "ask": ["Write"]}}',
      );
      expect(section).toContain("Allow:");
      expect(section).toContain("Deny:");
      expect(section).toContain("Ask:");
      expect(section).not.toContain("Unable to read permissions");
    });

    test("preserves valid empty settings", async () => {
      expect(await localSettingsSection("{}")).toContain("(none)");
    });

    test("lists valid permission rules", async () => {
      const section = await localSettingsSection(
        '{"permissions":{"allow":["Read"],"deny":["Bash"]}}',
      );
      expect(section).toContain("Allow:");
      expect(section).toContain("Read");
      expect(section).toContain("Deny:");
      expect(section).toContain("Bash");
      expect(section).not.toContain("Unable to read permissions");
    });

    test("distinguishes a missing file", async () => {
      expect(await localSettingsSection()).toContain("(file not found)");
    });
  },
);
