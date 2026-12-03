import { spawn } from "node:child_process";

async function within(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function killWindowsTree(pid, timeout, launch) {
  const command = launch("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
    stdio: "ignore",
    windowsHide: true,
    timeout,
    killSignal: "SIGKILL",
  });
  const code = await within(
    new Promise((resolve, reject) => {
      command.once("error", reject);
      command.once("close", resolve);
    }),
    timeout,
  );
  if (code === undefined) {
    command.kill("SIGKILL");
    command.unref();
    throw Error(`Timed out running taskkill.exe for PID ${pid}`);
  }
  if (code !== 0)
    throw Error(`taskkill.exe for PID ${pid} exited with code ${code}`);
}

function signalPid(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

export function trackChild(
  child,
  {
    platform = process.platform,
    ownGroup = platform !== "win32",
    graceMs = 1500,
    closeMs = 1500,
    launch = spawn,
  } = {},
) {
  let status, spawnError, stopping;
  let closed = false;
  child.once("error", (error) => {
    spawnError = error;
  });
  child.once("exit", (code, signal) => {
    status = { code, signal };
  });
  const done = new Promise((resolve) =>
    child.once("close", (code, signal) => {
      closed = true;
      status = { code, signal };
      resolve(status);
    }),
  );
  async function stop(signal, listenerPid) {
    if (closed) return status;
    let treeKilled = false,
      treeError;
    try {
      if (child.pid && platform === "win32" && !status) {
        try {
          await killWindowsTree(child.pid, closeMs, launch);
          treeKilled = true;
        } catch (error) {
          if (!closed) treeError = error;
          if (!status) child.kill("SIGKILL");
        }
      } else if (child.pid && platform !== "win32") {
        const group = ownGroup ? -child.pid : child.pid;
        const target = listenerPid !== child.pid ? listenerPid : group;
        if (!status || target < 0) signalPid(target, signal);
        if (
          (signal !== "SIGKILL" || target !== group) &&
          !(await within(done, graceMs)) &&
          (!status || ownGroup)
        )
          signalPid(group, "SIGKILL");
      }
      if (!closed) await within(done, closeMs);
      if (treeError) throw treeError;
      if (!status) throw Error(`Timed out stopping child PID ${child.pid}`);
      return treeKilled ? { ...status, method: "taskkill.exe" } : status;
    } finally {
      if (!closed) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      }
    }
  }
  return {
    get exited() {
      return Boolean(status || spawnError);
    },
    wait: (ms) => within(done, ms),
    stop(signal = "SIGTERM", listenerPid = child.pid) {
      stopping ??= stop(signal, listenerPid);
      return stopping;
    },
  };
}
