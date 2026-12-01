import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const hook = fileURLToPath(
  new URL("../../hooks/block-rm-rf.sh", import.meta.url),
);

describe.skipIf(!Bun.which("bash") || !Bun.which("jq"))("rm hook", () => {
  function status(command: string, tool = "Bash") {
    return spawnSync("bash", [hook], {
      input: JSON.stringify({ tool_name: tool, tool_input: { command } }),
    }).status;
  }

  test.each([
    "rm -r -f x",
    "rm -f -r x",
    "rm -R -f x",
    "rm --recursive --force x",
    "sudo /bin/rm -Rf x",
    "true && MODE=test rm -fr x",
    "printf x | env MODE=test rm -R --force x",
    "true\nrm -rf x",
    "sudo -u root rm -rf x",
    "env -i -- MODE=test rm -R -f x",
    "sudo rm -rf x",
    "echo $(rm --force -R x)",
    "MODE=test rm >log -r -f x",
  ])("blocks %s", (command) => expect(status(command)).toBe(2));

  test.each([
    "echo rm -r -f",
    "echo rm -rf x",
    "cat <<EOF\nrm -rf x\nEOF",
    "printf %s rm --recursive --force",
    "printf '%s' 'a; rm -rf x'",
    "echo '|' rm -rf x",
    "rm -r x; ls -f",
    "rm -f -- -r",
    "rm -r x # --force",
  ])("allows %s", (command) => expect(status(command)).toBe(0));

  test("ignores other tools", () => expect(status("rm -rf x", "Read")).toBe(0));
});
