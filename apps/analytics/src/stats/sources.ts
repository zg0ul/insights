// Campaign tags and referrer hosts name the same places differently
// (utm_source=linkedin, linkedin.com, lnkd.in). Reports group them under one
// name. Raw events keep what was sent, so the mapping can change later.

const NAMES: [RegExp, string][] = [
  [/^(www\.)?google(\.[a-z]{2,3}){1,2}$|^google$/, "Google"],
  [/^(www\.)?bing\.com$|^bing$/, "Bing"],
  [/^(www\.)?duckduckgo\.com$|^duckduckgo$|^ddg$/, "DuckDuckGo"],
  [/^((www|[a-z]{2})\.)?linkedin\.com$|^lnkd\.in$|^linkedin$/, "LinkedIn"],
  [/^(www\.)?(x|twitter)\.com$|^t\.co$|^(x|twitter)$/, "X"],
  [/^((www|m|l|lm)\.)?facebook\.com$|^fb$|^facebook$/, "Facebook"],
  [/^((www|l)\.)?instagram\.com$|^instagram$|^ig$/, "Instagram"],
  [/^(www\.|old\.)?reddit\.com$|^reddit$/, "Reddit"],
  [/^news\.ycombinator\.com$|^(hn|hackernews|hacker news)$/, "Hacker News"],
  [/^github\.com$|^github$/, "GitHub"],
  [/^((www|m)\.)?youtube\.com$|^youtu\.be$|^youtube$/, "YouTube"],
  [/^chatgpt\.com$|^chat\.openai\.com$|^chatgpt(\.com)?$/, "ChatGPT"],
  [/^(www\.)?perplexity\.ai$|^perplexity$/, "Perplexity"],
  [/^claude\.ai$|^claude$/, "Claude"],
];

/** A display name for a campaign source or referrer host. */
export function sourceName(raw: string): string {
  const key = raw.trim().toLowerCase();
  for (const [pattern, name] of NAMES) if (pattern.test(key)) return name;
  return key;
}

/** Renames sources and adds up the ones that now share a name. */
export function groupSources(
  rows: { name: string; visits: number }[],
): { name: string; visits: number }[] {
  const totals = new Map<string, number>();
  for (const { name, visits } of rows) {
    const label = name === "(direct)" ? name : sourceName(name);
    totals.set(label, (totals.get(label) ?? 0) + visits);
  }
  return [...totals]
    .map(([name, visits]) => ({ name, visits }))
    .sort((a, b) => b.visits - a.visits || a.name.localeCompare(b.name));
}
