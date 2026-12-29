export function interpolateTemplate(
  text: string,
  variables: Record<string, string> = {}
): string {
  return text.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => {
    return variables[key] ?? `{{${key}}}`;
  });
}

export function extractTemplatePlaceholders(text: string): string[] {
  const keys: string[] = [];
  const regex = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const key = match[1];
    if (key) {
      keys.push(key);
    }
  }
  return keys;
}
