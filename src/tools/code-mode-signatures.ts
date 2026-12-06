function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function identifier(name: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name);
}

function fields(schema: Record<string, unknown>): string {
  const required = Array.isArray(schema.required) ? schema.required : [];
  return Object.entries(object(schema.properties))
    .map(
      ([name, property]) =>
        `${identifier(name)}${required.includes(name) ? "" : "?"}: ${typeOf(property)}`,
    )
    .join("; ");
}

function typeOf(value: unknown): string {
  const schema = object(value);
  const alternatives = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(alternatives) && alternatives.length) {
    return [...new Set(alternatives.map(typeOf))].join(" | ");
  }
  if (Array.isArray(schema.enum) && schema.enum.length) {
    return schema.enum.map((entry) => JSON.stringify(entry)).join(" | ");
  }
  if (Array.isArray(schema.type)) {
    return schema.type.map((type) => typeOf({ ...schema, type })).join(" | ");
  }
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.type === "array") return `Array<${typeOf(schema.items)}>`;
  if (schema.type === "object" || schema.properties) {
    const properties = fields(schema);
    if (properties) return `{ ${properties} }`;
    return `Record<string, ${typeOf(schema.additionalProperties)}>`;
  }
  if (schema.type === "integer") return "number";
  switch (schema.type) {
    case "string":
    case "number":
    case "boolean":
    case "null":
      return schema.type;
    default:
      return "unknown";
  }
}

export function codeModeSignatures(
  tools: ReadonlyArray<{
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  }>,
  full: boolean,
): string {
  const methods = [];
  let remaining = full ? Infinity : 1600;
  for (const tool of tools) {
    const method = signature(tool);
    if (method.length + 1 > remaining) continue;
    methods.push(method);
    remaining -= method.length + 1;
  }
  function signature({
    name,
    description,
    parameters,
  }: (typeof tools)[number]) {
    const summary = (description.trim().split(/\n|(?<=[.!?])\s/)[0] ?? "")
      .replaceAll("*/", "* /")
      .slice(0, 120);
    const optional =
      Array.isArray(parameters.required) && parameters.required.length
        ? ""
        : "?";
    const properties = fields(parameters);
    const input = properties ? `{ ${properties} }` : typeOf(parameters);
    return `  ${identifier(name)}(args${optional}: ${input}): Promise<string>;${full && summary ? ` // ${summary}` : ""}`;
  }
  return [
    "Tool signatures for reference. Write scripts in JavaScript.",
    "```ts",
    "declare const tools: {",
    ...methods,
    "};",
    "```",
  ].join("\n");
}
