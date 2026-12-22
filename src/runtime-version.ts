import { isVersionBelow } from "@/utils/version";
import packageJson from "../package.json";

export const MINIMUM_BUN_VERSION = packageJson.engines.bun.replace(/^>=/, "");

export function assertSupportedBunRuntime(
  bunVersion: string | undefined = process.versions.bun,
): void {
  if (!bunVersion || !isVersionBelow(bunVersion, MINIMUM_BUN_VERSION)) {
    return;
  }

  throw new Error(
    `Letta Code cannot run on Bun ${bunVersion}. Bun ${MINIMUM_BUN_VERSION} or newer is required because older versions can stop reading child-process output. Upgrade Bun, or install Letta Code from npm to run it with Node.`,
  );
}

export const MINIMUM_NODE_VERSION = "22.0.0";

export function isUnsupportedNodeVersion(version: string): boolean {
  return isVersionBelow(version.replace(/^v/, ""), MINIMUM_NODE_VERSION);
}

export function assertSupportedNodeRuntime(
  nodeVersion = process.versions.node,
  bunVersion: string | undefined = process.versions.bun,
): void {
  if (bunVersion || !isUnsupportedNodeVersion(nodeVersion)) return;
  throw new Error(
    `Letta Code cannot run on Node.js ${nodeVersion}. Upgrade to Node.js ${MINIMUM_NODE_VERSION} or newer.`,
  );
}

export function assertSupportedRuntime(): void {
  assertSupportedBunRuntime();
  assertSupportedNodeRuntime();
}
