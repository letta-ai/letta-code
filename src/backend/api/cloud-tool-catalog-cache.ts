import { createHash } from "node:crypto";
import { isRecord } from "@/utils/type-guards";

export const CLOUD_TOOL_LIST_PATH = "/v1/subagent-tools/list";

const CATALOG_TTL_MS = 5 * 60_000;
const TOKENLESS_FORBIDDEN_TTL_MS = 15 * 60_000;
const MAX_CATALOGS = 64;

type CatalogResult = { status: 200; value: unknown } | { status: 403 };

export type CloudToolCatalogs = Map<
  string,
  { expiresAt: number; result: CatalogResult }
>;

const requestsByCache = new WeakMap<
  CloudToolCatalogs,
  Map<string, Promise<CatalogResult>>
>();

export function getCloudToolCatalog(
  catalogs: CloudToolCatalogs,
  scope: readonly string[],
  originatorToken: string | undefined,
  list: () => Promise<unknown>,
): Promise<CatalogResult> {
  const tokenHash = originatorToken
    ? createHash("sha256").update(originatorToken).digest("hex")
    : "";
  const key = JSON.stringify([...scope, tokenHash]);
  const cached = catalogs.get(key);
  if (cached) {
    catalogs.delete(key);
    if (cached.expiresAt > Date.now()) {
      catalogs.set(key, cached);
      return Promise.resolve(cached.result);
    }
  }

  let requests = requestsByCache.get(catalogs);
  if (!requests) {
    requests = new Map();
    requestsByCache.set(catalogs, requests);
  }
  const pending = requests.get(key);
  if (pending) return pending;

  const request = Promise.resolve()
    .then(list)
    .then(
      (value): CatalogResult => ({ status: 200, value }),
      (error: unknown): CatalogResult => {
        if (isRecord(error) && error.status === 403) return { status: 403 };
        throw error;
      },
    )
    .then((result) => {
      const now = Date.now();
      for (const [key, catalog] of catalogs) {
        if (catalog.expiresAt <= now) catalogs.delete(key);
      }
      const ttl =
        result.status === 403 && !originatorToken
          ? TOKENLESS_FORBIDDEN_TTL_MS
          : CATALOG_TTL_MS;
      catalogs.set(key, { expiresAt: now + ttl, result });
      if (catalogs.size > MAX_CATALOGS) {
        const oldest = catalogs.keys().next().value;
        if (oldest !== undefined) catalogs.delete(oldest);
      }
      return result;
    })
    .finally(() => requests.delete(key));
  requests.set(key, request);
  return request;
}
