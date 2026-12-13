import { afterEach, beforeEach, expect, test } from "bun:test";
import { homedir } from "node:os";
import { checkPermission, checkPermissionWithHooks } from "./checker";

const optOut = "LETTA_CODE_DISABLE_DESTRUCTIVE_COMMAND_GUARD";
const cwd = "/home/dev/project";
const mode = { mode: "unrestricted" } as const;
let original: string | undefined;

beforeEach(() => {
  original = process.env[optOut];
  delete process.env[optOut];
});

afterEach(() => {
  if (original === undefined) delete process.env[optOut];
  else process.env[optOut] = original;
});

function check(command: string | string[]) {
  return checkPermission("Bash", { command }, {}, cwd, mode);
}

test.each([
  "rm /",
  "rm -rf --no-preserve-root /*",
  "rm -fr -- ~",
  'rm -rf "$HOME"',
  `rm -rf "\${HOME}"/*`,
  `rm -rf "${homedir()}"`,
  "rmdir /home/dev",
  "rm -rf ~/.*",
  "rm -rf /Users",
  "rm -rf /home",
  "rm -rf /etc",
  "rm -rf /var",
  "rm -rf /usr",
  "rm -rf /System",
  "rm -rf /Volumes",
  "rm -rf /mnt",
  "rm -rf /mnt/c/*",
  'rm -rf "/Volumes/My Drive"',
  "rm -rf /media/dev/USB",
  "rm -rf /data",
  "rmdir /tmp/build/../..",
  "rm -rf ./dist/../..",
  "rm -rf ../../../*",
  "rm -rf .",
  'rm -rf "$FOO/"',
  `rm -rf "\${DIR}"/*`,
  'rm -rf "$1/"',
  "rm -rf $DIR/etc",
  'rm -rf "$(pwd)"',
  'rm -rf "$HOME/$(basename foo)"',
  'rm -rf "$FOO"/',
  'D=$(pwd); rm -rf "$D"',
  `rm -rf "\${DIR:-}/"`,
  "sudo -u root -- /bin/rm -rf dist /",
  "env -i A=x sudo bash -lc 'pwd; rm -rf ~'",
  "X=1 /usr/bin/env -u USER zsh -c 'rmdir /etc'",
  "sh -c 'echo ok || rm -rf /'",
  "true && (sudo rm -rf /)",
  "false || rm -rf /",
  "pwd; rm -rf /",
  "echo ok | rm -rf /",
  "if true; then rm -rf /; fi",
  'echo "$(rm -rf /)"',
  "echo `rm -rf /`",
  "pwsh -c 'Remove-Item -Recurse -Force C:\\'",
  `pwsh -c "Remove-Item -Recurse -Force 'C:\\Users\\dev'"`,
  "Remove-Item C:\\Users\\dev -Force -Recurse",
  'powershell.exe -Command "Remove-Item -Recurse -Force $env:USERPROFILE"',
  "rmdir /s /q D:\\",
  "cmd.exe /c RD /S %USERPROFILE%",
  "rd /s C:\\Users\\dev\\*",
  "rm -rf /mnt/c/Users/dev",
  "rm -rf /c/Users/dev",
  "rd /s \\\\localhost\\C$",
  "mkfs.ext4 /dev/sda1",
  "sudo /sbin/mkfs -t xfs /dev/sdb",
  "wipefs -a /dev/sda",
  'dd if=image of="/dev/sda"',
  "dd if=image > /dev/sdb",
  "dd if=image >/dev/disk/by-id/usb",
  "diskutil eraseDisk APFS Data disk2",
  "diskutil eraseVolume HFS+ Data disk1",
  "format.com D: /Q",
])("denies %s before unrestricted auto-approval", (command) => {
  const result = check(command);
  expect(result.decision).toBe("deny");
  expect(result.matchedRule).toBe("destructive-command");
});

test.each([
  'rm -rf "$TMPDIR/my-build"',
  'rm -rf "$HOME/.cache/build"',
  "rm -rf ./dist",
  "rm -rf node_modules",
  "rm -rf /tmp/foo",
  "rm -rf /tmp/my-build",
  "rm -f foo.txt",
  "rm foo.txt",
  "rm -rf ./dist/*",
  "rm -rf ~/.cache/build",
  "rm -rf /mnt/c/project/dist",
  "rm -rf /home/dev/project/build",
  "rm -rf ../other",
  'rm -f "$file"',
  "bash -lc 'rm -rf ./dist && bun run build'",
  'echo "rm -rf /"',
  "cat <<'EOF'\nrm -rf /\nEOF",
  "dd if=/dev/zero of=image.bin",
  "dd if=file of=/dev/null",
  "npm run format",
  "format src",
  "rd /s /q C:\\Users\\dev\\build",
  "pwsh -c 'Remove-Item -Force -Recurse .\\dist'",
])("allows %s in unrestricted mode", (command) => {
  expect(check(command).decision).toBe("allow");
});

test("protects argv and exec_command through the hooks path", async () => {
  expect(
    checkPermission(
      "Bash",
      { cmd: "echo ok", command: "rm -rf /" },
      {},
      cwd,
      mode,
    ).decision,
  ).toBe("deny");
  expect(
    checkPermission(
      "exec_command",
      { cmd: "rm -rf ../..", workdir: "C:\\Users\\dev\\project" },
      {},
      "C:\\Users\\dev\\project",
      mode,
    ).decision,
  ).toBe("deny");
  expect(check(["bash", "-lc", "true && rm -rf /"]).decision).toBe("deny");
  const result = await checkPermissionWithHooks(
    "exec_command",
    { cmd: "sudo wipefs -a /dev/sdb" },
    {},
    cwd,
    mode,
  );
  expect(result.decision).toBe("deny");
  expect(result.reason).toContain("wipefs");
  expect(result.reason).toContain(optOut);
});

test("explicit approval rules run before the guard", () => {
  expect(
    checkPermission(
      "Bash",
      { command: "rm -rf /" },
      { alwaysAsk: ["Bash"] },
      cwd,
      mode,
    ).decision,
  ).toBe("alwaysAsk");
});

test.each(["1", "true"])("opt-out %s leaves deny rules intact", (value) => {
  process.env[optOut] = "false";
  expect(check("rm -rf /").decision).toBe("deny");
  process.env[optOut] = value;
  expect(check("rm -rf /").decision).toBe("allow");
  const result = checkPermission(
    "Bash",
    { command: "rm -rf /" },
    { deny: ["Bash"] },
    cwd,
    mode,
  );
  expect(result.decision).toBe("deny");
  expect(result.matchedRule).toBe("Bash");
});
