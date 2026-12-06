import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import xterm from "@xterm/headless";
import pty from "node-pty";

const plan = JSON.parse(readFileSync(process.argv[2], "utf8"));
const { command, args, cwd, env, steps } = plan;
let { cols = 100, rows = 30 } = plan;
const screen = new xterm.Terminal({ cols, rows, allowProposedApi: true });
const child = pty.spawn(command, args, {
  name: "xterm-256color",
  cols,
  rows,
  cwd,
  env: { ...env, TERM: "xterm-256color", COLORTERM: "truecolor" },
});
const result = {
  snaps: {},
  exitCode: null,
  failed: null,
  raw: "",
  orphans: [],
};
let exited = false;
child.onData((data) => {
  result.raw += data;
  screen.write(data);
  if (data.includes("\x1b[?u")) child.write("\x1b[?0u");
  if (data.includes("\x1b[c")) child.write("\x1b[?62;4c");
});
child.onExit((event) => {
  exited = true;
  result.exitCode = event.exitCode;
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function read() {
  await new Promise((resolve) => screen.write("", resolve));
  const buffer = screen.buffer.active;
  const lines = [];
  for (let row = 0; row < rows; row++)
    lines.push(
      buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "",
    );
  return lines.join("\n");
}

for (const step of steps) {
  if (step.wait) await sleep(step.wait);
  if (step.send !== undefined) child.write(step.send);
  if (step.resize) {
    [cols, rows] = step.resize;
    child.resize(cols, rows);
    screen.resize(cols, rows);
  }
  if (step.waitFor) {
    const pattern = new RegExp(step.waitFor);
    const deadline = Date.now() + (step.timeout ?? 30000);
    let matched = false;
    while (Date.now() < deadline && !exited) {
      if (pattern.test(await read())) {
        matched = true;
        break;
      }
      await sleep(100);
    }
    if (!matched) {
      result.failed = `waitFor ${step.waitFor}`;
      result.snaps.failure = await read();
      break;
    }
  }
  if (step.snap) result.snaps[step.snap] = await read();
  if (step.expectExit) {
    const deadline = Date.now() + (step.timeout ?? 15000);
    while (!exited && Date.now() < deadline) await sleep(50);
    if (!exited) result.failed = "expectExit";
  }
}

if (exited) {
  await sleep(300);
  try {
    result.orphans = execFileSync("ps", ["-eo", "pid=,pgid=,args="], {
      encoding: "utf8",
    })
      .split("\n")
      .filter((line) => line.trim().split(/\s+/)[1] === String(child.pid));
  } catch {}
} else child.kill();
process.stdout.write(JSON.stringify(result));
process.exit(0);
