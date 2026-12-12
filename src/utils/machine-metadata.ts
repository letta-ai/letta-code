import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { cpus, totalmem } from "node:os";

export interface MachineMetadata {
  model?: string;
  osName?: string;
  osVersion?: string;
  architecture?: string;
  cpu?: string;
  memoryBytes?: number;
  gpus?: string[];
}

export interface MachineMetadataSources {
  platform: string;
  architecture: string;
  cpu?: string;
  memoryBytes: number;
  read: (path: string, signal: AbortSignal) => Promise<string>;
  run: (
    command: string,
    args: string[],
    signal: AbortSignal,
  ) => Promise<string>;
}

const COLLECTION_TIMEOUT_MS = 2_000;
let machineMetadata: Promise<MachineMetadata> | undefined;

export function getMachineMetadata(): Promise<MachineMetadata> {
  machineMetadata ??= collectMachineMetadata().catch(() => ({
    architecture: process.arch,
  }));
  return machineMetadata;
}

function localSources(): MachineMetadataSources {
  const limit = process.constrainedMemory?.();
  return {
    platform: process.platform,
    architecture: process.arch,
    cpu: cpus()[0]?.model,
    memoryBytes: Math.min(totalmem(), limit || Number.POSITIVE_INFINITY),
    read: (path, signal) => readFile(path, { encoding: "utf8", signal }),
    run: (command, args, signal) =>
      new Promise((resolve, reject) => {
        execFile(
          command,
          args,
          {
            encoding: "utf8",
            signal,
            killSignal: "SIGKILL",
            windowsHide: true,
            maxBuffer: 512 * 1024,
          },
          (error, stdout) => (error ? reject(error) : resolve(stdout)),
        );
      }),
  };
}

function text(value: unknown): string | undefined {
  return typeof value === "string"
    ? value.trim().slice(0, 256) || undefined
    : undefined;
}

function modelName(value: unknown): string | undefined {
  const name = text(value);
  return name &&
    !/^(system product name|to be filled by o\.?e\.?m\.?|default string)$/i.test(
      name,
    )
    ? name
    : undefined;
}

function gpuNames(values: unknown[]): string[] | undefined {
  const names = values
    .map(text)
    .filter((name): name is string => !!name)
    .slice(0, 16);
  return names.length ? names : undefined;
}

function parseMacModel(output: string): string | undefined {
  const properties = new Map<string, string>();
  for (const [, key, bytes, quoted] of output.matchAll(
    /^[ |\t]*"(product-name|model)"[ \t]*=[ \t]*(?:<"([^"\r\n]*)">|"([^"\r\n]*)")[ \t]*$/gm,
  )) {
    const name = modelName((bytes ?? quoted)?.replaceAll("\0", ""));
    if (name && key && !properties.has(key)) properties.set(key, name);
  }
  return properties.get("product-name") ?? properties.get("model");
}

function parseWindows(output: string): Partial<MachineMetadata> {
  const data = JSON.parse(output.replace(/^\uFEFF/, ""));
  return {
    model: modelName(data?.model),
    osName: text(data?.osName),
    osVersion: text(data?.osVersion),
    cpu: text(data?.cpu),
    gpus: gpuNames(Array.isArray(data?.gpus) ? data.gpus : [data?.gpus]),
  };
}

const WINDOWS_QUERY = [
  "$ErrorActionPreference='Stop'",
  "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8",
  "$computer=Get-CimInstance Win32_ComputerSystem",
  "$os=Get-CimInstance Win32_OperatingSystem",
  "$cpu=Get-CimInstance Win32_Processor | Select-Object -First 1",
  "$gpus=@(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | ForEach-Object {$_.Name})",
  "@{model=$computer.Model;osName=$os.Caption;osVersion=$os.Version;cpu=$cpu.Name;gpus=$gpus} | ConvertTo-Json -Compress",
].join("; ");

export async function collectMachineMetadata(
  sources: MachineMetadataSources = localSources(),
  timeoutMs = COLLECTION_TIMEOUT_MS,
): Promise<MachineMetadata> {
  const result: MachineMetadata = {
    architecture: sources.architecture,
    cpu: text(sources.cpu),
    memoryBytes: sources.memoryBytes > 0 ? sources.memoryBytes : undefined,
    osName: { darwin: "macOS", win32: "Windows", linux: "Linux" }[
      sources.platform
    ],
  };
  const controller = new AbortController();
  const read = (path: string) =>
    sources.read(path, controller.signal).catch(() => undefined);
  const run = (command: string, args: string[]) =>
    sources.run(command, args, controller.signal).catch(() => "");
  const assign = (fields: Partial<MachineMetadata>) => {
    if (controller.signal.aborted) return;
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) Object.assign(result, { [key]: value });
    }
  };
  const probe = async () => {
    if (sources.platform === "darwin") {
      await Promise.all([
        run("/usr/bin/sw_vers", ["-productVersion"]).then((output) =>
          assign({ osVersion: text(output) }),
        ),
        run("/usr/sbin/ioreg", [
          "-r",
          "-d",
          "2",
          "-c",
          "IOPlatformExpertDevice",
        ]).then((output) => assign({ model: parseMacModel(output) })),
        run("/usr/sbin/ioreg", ["-r", "-d", "1", "-c", "IOAccelerator"]).then(
          (output) =>
            assign({
              gpus: gpuNames(
                Array.from(
                  output.matchAll(
                    /^[ |\t]*"model"[ \t]*=[ \t]*"([^"\r\n]*)"[ \t]*$/gm,
                  ),
                  (match) => match[1],
                ),
              ),
            }),
        ),
      ]);
    } else if (sources.platform === "win32") {
      assign(
        parseWindows(
          await run("powershell.exe", [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            WINDOWS_QUERY,
          ]),
        ),
      );
    } else if (sources.platform === "linux") {
      const [os, docker, podman, cgroup, model, memoryMax, memoryLimit] =
        await Promise.all([
          read("/etc/os-release"),
          read("/.dockerenv"),
          read("/run/.containerenv"),
          read("/proc/1/cgroup"),
          read("/sys/class/dmi/id/product_name"),
          read("/sys/fs/cgroup/memory.max"),
          read("/sys/fs/cgroup/memory/memory.limit_in_bytes"),
        ]);
      const container =
        docker !== undefined ||
        podman !== undefined ||
        /docker|kubepods|containerd|lxc|libpod/.test(cgroup ?? "");
      const osField = (name: string) => {
        const value = os?.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1]?.trim();
        return text(value?.replace(/^(["'])(.*)\1$/, "$2"));
      };
      const memoryBytes = Math.min(
        sources.memoryBytes,
        ...[memoryMax, memoryLimit]
          .map(Number)
          .filter((n) => Number.isFinite(n) && n > 0),
      );
      assign({
        model: container ? "Container" : modelName(model),
        osName: osField("NAME"),
        osVersion: osField("VERSION_ID"),
        memoryBytes,
      });
      const nvidia = await run("nvidia-smi", [
        "--query-gpu=name",
        "--format=csv,noheader",
      ]);
      const pci = container ? "" : await run("lspci", []);
      const pciGpus = pci.split("\n").flatMap((line) => {
        const name = line.match(
          /(?:VGA compatible controller|3D controller|Display controller):\s*(.+)/i,
        )?.[1];
        return name ? [name] : [];
      });
      assign({ gpus: gpuNames(pciGpus.length ? pciGpus : nvidia.split("\n")) });
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      probe().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve();
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return result;
}
