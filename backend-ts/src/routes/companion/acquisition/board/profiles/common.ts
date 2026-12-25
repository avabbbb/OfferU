// Shared helpers for board profiles. Each site supplies its own URLs and risk
// codes; this file only contains defensive payload flattening and field maps.

export function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function firstString(...values: unknown[]): string {
  for (const value of values) {
    const text = str(value);
    if (text) return text;
  }
  return "";
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** "上海-浦东新区" / "北京·朝阳区" / "深圳 南山区" -> "上海" / "北京" / "深圳". */
export function primaryLocation(value: unknown): string {
  const text = str(value);
  return (text.split(/[-·\s]+/u)[0] ?? "").replace(/(?:特别行政区|自治区|省|市)$/u, "");
}

/** Normalize a requested city name so "北京市" and "北京" use the same verified city code. */
export function normalizeCityName(value: unknown): string {
  return str(value).replace(/(?:特别行政区|自治区|省|市)$/u, "").trim();
}
