export function normalizeCodeModeInput(name: string, raw: string) {
  if (name !== "CodeMode" || !raw.trim()) return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return raw;
  } catch {}
  return JSON.stringify({ code: raw });
}
