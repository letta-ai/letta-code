import { expect, test } from "bun:test";
import {
  cloudRepositoryRoots,
  scopeCloudRepositoryRoots,
} from "./cloud-repository-roots";

test.each([
  ["/root", ["api"], ["api"]],
  ["/root", ["api", "web"], ["api", "web"]],
  ["/root/workspace", ["api", "web"], ["api", "web"]],
  ["/root/workspace/web", ["api", "web"], ["web"]],
  ["/root/workspace/api/src", ["api", "web"], ["api"]],
  ["/root/workspace/api-copy", ["api", "web"], []],
] as const)("scopes repository roots from %s", (cwd, configured, expected) => {
  expect(
    scopeCloudRepositoryRoots(cwd, cloudRepositoryRoots(configured)),
  ).toEqual(cloudRepositoryRoots(expected));
});
