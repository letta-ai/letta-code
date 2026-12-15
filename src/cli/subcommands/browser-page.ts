export type Cdp = <T = unknown>(
  method: string,
  params?: Record<string, unknown>,
) => Promise<T>;

interface AXNode {
  nodeId: string;
  childIds?: string[];
  ignored?: boolean;
  role?: { value: string };
  name?: { value: string };
  value?: { value: unknown };
  backendDOMNodeId?: number;
}

export async function snapshot(cdp: Cdp) {
  const { nodes } = await cdp<{ nodes: AXNode[] }>(
    "Accessibility.getFullAXTree",
  );
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const stack = [{ id: nodes[0]?.nodeId, depth: 0 }];
  let text = "";
  while (stack.length) {
    const current = stack.pop();
    if (!current?.id) continue;
    const node = byId.get(current.id);
    if (!node) continue;
    byId.delete(current.id);
    const role = node.role?.value;
    let depth = current.depth;
    if (
      !node.ignored &&
      role &&
      !["generic", "none", "InlineTextBox"].includes(role)
    ) {
      const ref = node.backendDOMNodeId
        ? ` [ref_${node.backendDOMNodeId}]`
        : "";
      const label = [node.name?.value, node.value?.value]
        .filter((v) => v !== undefined && v !== "")
        .map((v) => JSON.stringify(String(v).slice(0, 240)))
        .join(" ");
      const line = `${"  ".repeat(Math.min(depth, 12))}${role}${label ? ` ${label}` : ""}${ref}\n`;
      if (text.length + line.length > 24_000)
        return `${text}… (snapshot truncated)`;
      text += line;
      depth++;
    }
    for (const id of node.childIds?.toReversed() ?? [])
      stack.push({ id, depth });
  }
  return text.trimEnd();
}

function nodeForRef(ref: string) {
  return { backendNodeId: Number(ref.slice(4)) };
}

export async function click(
  cdp: Cdp,
  { ref, x, y }: { ref?: string; x?: number; y?: number },
) {
  if (ref) {
    const node = nodeForRef(ref);
    await cdp("DOM.scrollIntoViewIfNeeded", node);
    const { model } = await cdp<{ model: { border: number[] } }>(
      "DOM.getBoxModel",
      node,
    );
    const center = (axis: number) =>
      model.border.reduce(
        (sum, value, i) => (i % 2 === axis ? sum + value / 4 : sum),
        0,
      );
    x = center(0);
    y = center(1);
  }
  if (x === undefined || y === undefined)
    throw new Error("Supply a snapshot ref or both x and y.");
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await cdp("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      ...(type !== "mouseMoved" && {
        button: "left",
        clickCount: 1,
        buttons: type === "mousePressed" ? 1 : 0,
      }),
    });
  }
}

const modifiers = new Map([
  ["Alt", 1],
  ["Control", 2],
  ["Ctrl", 2],
  ["Meta", 4],
  ["Shift", 8],
]);
const keyCodes: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  Space: 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
};

export async function pressKey(cdp: Cdp, chord: string) {
  const parts = chord.split("+");
  const key = parts.pop();
  if (!key || parts.some((part) => !modifiers.has(part)))
    throw new Error("Use a key or chord such as Enter or Control+a.");
  const mask = parts.reduce(
    (mask, part) => mask | (modifiers.get(part) ?? 0),
    0,
  );
  const windowsVirtualKeyCode =
    key.length === 1 ? key.toUpperCase().charCodeAt(0) : keyCodes[key];
  const params = {
    key: key === "Space" ? " " : key,
    modifiers: mask,
    windowsVirtualKeyCode,
  };
  const text =
    key === "Enter" ? "\r" : params.key.length === 1 ? params.key : undefined;
  await cdp("Input.dispatchKeyEvent", {
    ...params,
    type: "keyDown",
    text: mask & 7 ? undefined : text,
  });
  await cdp("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
}

export async function fill(
  cdp: Cdp,
  {
    ref,
    selector,
    clear,
    text,
  }: { ref?: string; selector?: string; clear?: boolean; text: string },
) {
  if (ref) await cdp("DOM.focus", nodeForRef(ref));
  else if (selector) {
    const { root } = await cdp<{ root: { nodeId: number } }>(
      "DOM.getDocument",
      { depth: 0 },
    );
    const { nodeId } = await cdp<{ nodeId: number }>("DOM.querySelector", {
      nodeId: root.nodeId,
      selector,
    });
    if (!nodeId) throw new Error("No element matched the selector.");
    await cdp("DOM.focus", { nodeId });
  } else throw new Error("Supply a snapshot ref or CSS selector.");
  if (clear) {
    await pressKey(cdp, process.platform === "darwin" ? "Meta+a" : "Control+a");
    await pressKey(cdp, "Backspace");
  }
  await cdp("Input.insertText", { text });
}

export async function evaluate(cdp: Cdp, expression: string) {
  const { result, exceptionDetails } = await cdp<{
    result: { value?: unknown; unserializableValue?: string };
    exceptionDetails?: { text: string; exception?: { description?: string } };
  }>("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (exceptionDetails)
    throw new Error(
      exceptionDetails.exception?.description ?? exceptionDetails.text,
    );
  return result.value ?? result.unserializableValue ?? null;
}

export async function screenshot(
  cdp: Cdp,
  format: "png" | "jpeg",
  fullPage?: boolean,
) {
  const clip = fullPage
    ? (
        await cdp<{
          cssContentSize: {
            x: number;
            y: number;
            width: number;
            height: number;
          };
        }>("Page.getLayoutMetrics")
      ).cssContentSize
    : undefined;
  const keepRendering = await cdp("Page.startScreencast", {
    maxWidth: 1,
    maxHeight: 1,
    everyNthFrame: 1_000_000,
  }).then(
    () => true,
    () => false,
  );
  try {
    const { data } = await cdp<{ data: string }>("Page.captureScreenshot", {
      format,
      captureBeyondViewport: !!fullPage,
      ...(clip && { clip: { ...clip, scale: 1 } }),
    });
    return data;
  } finally {
    if (keepRendering) await cdp("Page.stopScreencast");
  }
}
