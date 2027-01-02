import { isAbsolute, join, relative, sep } from "node:path";

export function isCloudRepositoryName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    /^[A-Za-z0-9._-]+$/.test(name) &&
    name === name.trim() &&
    name !== "." &&
    name !== ".."
  );
}

export function isCloudRepositoryNames(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 10 &&
    value.every(isCloudRepositoryName)
  );
}

export function cloudRepositoryRoots(names: readonly string[] = []): string[] {
  return [...new Set(names)].map((name) => join("/root/workspace", name));
}

export function scopeCloudRepositoryRoots(
  cwd: string,
  roots: readonly string[],
): readonly string[] {
  const contains = (directory: string, path: string) => {
    const fromDirectory = relative(directory, path);
    return (
      fromDirectory !== ".." &&
      !fromDirectory.startsWith(`..${sep}`) &&
      !isAbsolute(fromDirectory)
    );
  };
  const repo = roots.find((root) => contains(root, cwd));
  return repo ? [repo] : roots.filter((root) => contains(cwd, root));
}
