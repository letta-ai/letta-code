import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hook = join(import.meta.dir, "../../hooks/permissions-status.sh");
const warning = "Unable to read permissions (invalid or unreadable settings)";

describe.skipIf(!Bun.which("bash") || !Bun.which("jq"))(
  "permissions status",
  () => {
    let directory: string;
    let file: string;

    beforeEach(async () => {
      directory = await mkdtemp(join(tmpdir(), "permissions-status-"));
      await mkdir(join(directory, ".letta"));
      file = join(directory, ".letta", "settings.local.json");
    });

    afterEach(() => rm(directory, { recursive: true, force: true }));

    function localStatus() {
      const result = Bun.spawnSync(["bash", hook], {
        env: { ...process.env, HOME: directory, XDG_CONFIG_HOME: directory },
        stdin: Buffer.from(
          JSON.stringify({ tool_name: "Read", working_directory: directory }),
        ),
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toBe("");
      return Bun.stripANSI(result.stdout.toString()).split(
        "Project Local Settings",
      )[1];
    }

    test.each([
      ["empty", ""],
      ["whitespace", " \n\t"],
      ["two objects", "{} {}"],
      ["rules then another object", '{"permissions":{"allow":["Read"]}} {}'],
      ["truncated", "{"],
      ["non-object settings", "[]"],
      ["non-object permissions", '{"permissions":false}'],
      ["non-array allow", '{"permissions":{"allow":"Read"}}'],
      ["non-array deny", '{"permissions":{"deny":{}}}'],
      ["null ask list", '{"permissions":{"ask":null}}'],
      ["non-string member", '{"permissions":{"allow":["Read"],"ask":[1]}}'],
    ])("warns for %s", async (_, content) => {
      await writeFile(file, content);
      const status = localStatus();
      expect(status).toContain(warning);
      expect(status).not.toContain("(none)");
      expect(status).not.toContain("✓ Read");
    });

    test("distinguishes a missing file", () => {
      expect(localStatus()).toContain("(file not found)");
    });

    test("warns when the settings path is a directory", async () => {
      await mkdir(file);
      expect(localStatus()).toContain(warning);
    });

    test.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
      "warns for an unreadable file",
      async () => {
        await writeFile(file, "{}");
        await chmod(file, 0);
        expect(localStatus()).toContain(warning);
      },
    );

    test.each(["{}", '{"permissions":null}', '{"permissions":{"ask":[]}}'])(
      "shows no rules for %s",
      async (content) => {
        await writeFile(file, content);
        expect(localStatus()).toContain("(none)");
      },
    );

    test("lists rules under their headings", async () => {
      await writeFile(
        file,
        JSON.stringify({
          permissions: { allow: ["Read"], deny: ["Write"], ask: ["Bash"] },
        }),
      );
      expect(localStatus()).toContain(
        "Allow:\n    ✓ Read\n  Deny:\n    ✗ Write\n  Ask:\n    ? Bash",
      );
    });
  },
);
