const cell = (value: unknown): string => {
  if (value === null || value === undefined) {
    return "-";
  }
  const text =
    typeof value === "object" ? JSON.stringify(value) : String(value);
  // oxlint-disable-next-line no-control-regex -- terminal output must not execute control sequences
  return text.replaceAll(/[\u0000-\u001F\u007F-\u009F]/gu, " ");
};

export const formatOutput = (value: unknown, json = false): string => {
  if (json) {
    return JSON.stringify(value, null, 2);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return "No results.";
    }
    const rows: Record<string, unknown>[] = value.map((row) =>
      typeof row === "object" && row !== null
        ? (row as Record<string, unknown>)
        : { value: row }
    );
    const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))];
    const lines = [
      keys.map(cell),
      ...rows.map((row) => keys.map((key) => cell(row[key]))),
    ];
    const widths = keys.map((_, index) =>
      Math.max(...lines.map((line) => (line[index] ?? "").length))
    );
    return lines
      .map((line) =>
        line
          .map((entry, index) => entry.padEnd(widths[index] ?? 0))
          .join("  ")
          .trimEnd()
      )
      .join("\n");
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value)
      .map(([key, entry]) => `${cell(key)}: ${cell(entry)}`)
      .join("\n");
  }
  return value === null ? "Done." : cell(value);
};
