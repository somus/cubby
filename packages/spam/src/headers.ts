/** Values of every field called `name` in an RFC 5322 header block, unfolded and trimmed. */
export const headerValues = (block: string, name: string): string[] => {
  const wanted = name.toLowerCase();
  const values: string[] = [];
  for (const field of block.split(/\r?\n(?![ \t])/u)) {
    const colon = field.indexOf(":");
    if (colon > 0 && field.slice(0, colon).trim().toLowerCase() === wanted) {
      values.push(
        field
          .slice(colon + 1)
          .replaceAll(/\r?\n[ \t]+/gu, " ")
          .trim()
      );
    }
  }
  return values;
};
