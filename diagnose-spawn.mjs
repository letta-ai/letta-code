import { execFileSync } from "node:child_process";

function probe(label) {
  const start = Date.now();
  try {
    const stdout = execFileSync("powershell", [
      "-NoProfile", "-Command", `(Get-Process -Id ${process.pid}).StartTime.ToFileTimeUtc()`,
    ], {timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true});
    console.log(label, Date.now()-start, "ms", JSON.stringify(stdout.trim()));
  } catch (e) {
    console.log(label, Date.now()-start, "ms", e.code, e.status, e.signal);
  }
}
probe("warm");
for (const idle of [1000, 6500, 6500]) {
  await new Promise(resolve=>setTimeout(resolve, idle));
  probe("after " + idle + "ms");
  probe("immediate retry");
}
