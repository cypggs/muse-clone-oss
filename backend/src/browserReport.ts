// Preserve explicit presentation constraints across delegation. Carry only a
// bounded heading template, never chat history or the user's draft.
export function reportPreference(text: string): string {
  const language = /[\u3400-\u9fff]/u.test(text) ? "Respond in Chinese unless the user requested another language. " : "";
  if (!/(?:只|仅|最后|回答|输出|返回|回复|格式)[^。！？\n]{0,15}一行|(?:one|single)[ -]line\b/i.test(text)) return language.trim();
  const template = text.match(/(?:一行|格式|format)[^\n「“"‘`]{0,24}[「“"‘`]([^\n」”"’`]{1,140})[」”"’`]/i)?.[1];
  const safe = template && /[|｜]/.test(template) && !/密码|令牌|口令|secret|password|token|https?:|@|\d{6}/i.test(template);
  return language + "Return exactly one line." + (safe ? " Field template: " + template : "");
}

export function formattedLine(summary: string, preference: string): string | undefined {
  if (!preference.includes("Return exactly one line.")) return summary;
  const template = preference.split(" Field template: ")[1];
  const delimiter = template?.includes("｜") ? "｜" : "|";
  const lines = summary.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (!template) return lines.length === 1 ? lines[0] : undefined;
  const fields = template.split(delimiter).length;
  const matches = lines.map(s => s.split(/[｜|]/).map(f => f.trim()))
    .filter(parts => parts.length === fields && parts.every(Boolean));
  if (matches.length !== 1 || matches[0]!.join(delimiter) === template) return;
  return matches[0]!.join(delimiter);
}
