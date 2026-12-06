import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const script = join(
  import.meta.dir,
  "..",
  "..",
  "scripts",
  "check-layer-boundaries.js",
);

function check(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "tui-boundary-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const result = spawnSync("node", [script], { cwd: root, encoding: "utf8" });
    return { code: result.status, output: result.stdout + result.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("src/tui may use pi-tui and pure helpers", () => {
  const result = check({
    "src/tui/view.ts":
      'import { Text } from "@earendil-works/pi-tui";\nimport { helper } from "@/cli/helpers/pure";\nexport const view = [Text, helper];\n',
    "src/cli/helpers/pure.ts":
      'import type { Props } from "@/cli/components/Widget";\nexport const helper = (props: Props) => props;\n',
    "src/cli/components/Widget.tsx":
      'import { Box } from "ink";\nexport type Props = { box: typeof Box };\n',
  });
  expect(result.output).toContain("No layer boundary violations");
  expect(result.code).toBe(0);
});

test("src/tui cannot import ink, react, components, hooks, or tsx directly", () => {
  for (const specifier of [
    "ink",
    "react",
    "@/cli/components/colors",
    "@/cli/hooks/use-thing",
    "./Widget",
  ]) {
    const result = check({
      "src/tui/view.ts": `import { thing } from "${specifier}";\nexport const view = thing;\n`,
      "src/tui/Widget.tsx": "export const thing = 1;\n",
      "src/cli/components/colors.ts": "export const thing = 1;\n",
      "src/cli/hooks/use-thing.ts": "export const thing = 1;\n",
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain(`imports ${specifier}`);
    expect(result.output).toContain("Found 1 boundary violation.");
  }
});

test("src/tui cannot reach ink or tsx through an allowed helper", () => {
  const viaPackage = check({
    "src/tui/view.ts":
      'import { helper } from "@/cli/helpers/leaky";\nexport const view = helper;\n',
    "src/cli/helpers/leaky.ts":
      'import { deep } from "./deeper";\nexport const helper = deep;\n',
    "src/cli/helpers/deeper.ts":
      'import { render } from "ink";\nexport const deep = render;\n',
  });
  expect(viaPackage.code).toBe(1);
  expect(viaPackage.output).toContain("reaches ink via src/tui/view.ts");
  const viaComponent = check({
    "src/tui/view.ts":
      'import { helper } from "@/cli/helpers/leaky";\nexport const view = helper;\n',
    "src/cli/helpers/leaky.ts":
      'export { Widget as helper } from "@/cli/app/Widget";\n',
    "src/cli/app/Widget.tsx": "export const Widget = 1;\n",
  });
  expect(viaComponent.code).toBe(1);
  expect(viaComponent.output).toContain("reaches src/cli/app/Widget.tsx");
});
