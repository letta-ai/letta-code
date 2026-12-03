import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  initializeModelCatalog,
  loadPersistedModelCatalog,
  refreshModelCatalog,
} from "@/agent/remote-model-catalog";
import { getApiRequestConfig } from "@/backend/api/request";
import { settingsManager } from "@/settings-manager";
import { shardTestFiles } from "./test-sharding.cjs";

const args = process.argv.slice(2);
const suite = "src/integration-tests";
// Balance the whole-suite invocation used by CI. Other Bun selections pass through.
const [target, ...options] = args;
const shardArg = options.find((arg) => arg.startsWith("--shard="));
const otherOptions = options.filter((arg) => arg !== shardArg);
const wholeSuite =
  target === suite &&
  (otherOptions.length === 0 ||
    (otherOptions.length === 2 &&
      otherOptions[0] === "--timeout" &&
      /^\d+$/.test(otherOptions[1] ?? "")));
if (wholeSuite && shardArg) {
  const files = Array.from(
    new Bun.Glob(
      "**/{*.{test,spec},*_test,*_spec}.{ts,tsx,js,jsx,mjs,mts,cjs,cts}",
    ).scanSync(suite),
    (file) => `${suite}/${file.replaceAll("\\", "/")}`,
  ).sort();
  if (!files.length) throw new Error(`No tests discovered in ${suite}`);
  const selected = shardTestFiles(files, shardArg.slice("--shard=".length));
  if (!selected.length) process.exit(0);
  args.splice(
    0,
    args.length,
    ...selected.map((file) => `./${file}`),
    ...otherOptions,
  );
}

const cacheDir = await mkdtemp(join(tmpdir(), "letta-api-test-catalog-"));
process.env.LETTA_MODEL_CATALOG_CACHE_DIR = cacheDir;
const WARMUP_ATTEMPTS = 4;
const WARMUP_BACKOFF_MS = 3_000;

try {
  await settingsManager.initialize();
  const { baseUrl } = await getApiRequestConfig();
  for (let attempt = 1; ; attempt++) {
    if (
      (await refreshModelCatalog({ force: true })) ||
      loadPersistedModelCatalog(baseUrl)
    ) {
      break;
    }
    if (attempt >= WARMUP_ATTEMPTS) break;
    console.warn(
      `Model catalog warmup attempt ${attempt}/${WARMUP_ATTEMPTS} failed; retrying`,
    );
    await Bun.sleep(WARMUP_BACKOFF_MS * attempt);
  }
  await initializeModelCatalog();
  if (!loadPersistedModelCatalog(baseUrl)) {
    throw new Error(
      "API integration catalog warmup did not persist a valid cache",
    );
  }
  const child = Bun.spawn([process.execPath, "test", ...args], {
    env: process.env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  process.exitCode = await child.exited;
} finally {
  await rm(cacheDir, { recursive: true, force: true });
}
