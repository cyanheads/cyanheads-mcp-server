/**
 * @fileoverview Spelling suggestions for unresolved catalog identifiers.
 * @module services/catalog/closest-names
 */

/** Rank canonical names across both namespaces, counting a server's stem as another spelling. */
export function closestNames(
  name: string,
  servers: Iterable<string>,
  tools: Iterable<string>,
): string[] {
  const query = name.toLowerCase();
  if (!query) return [];
  const limit = Math.max(1, Math.floor(query.length / 5));
  const row = new Uint32Array(query.length);
  const candidates = new Map<string, number>();

  /**
   * Levenshtein with one reusable row. The minimum in each successive row
   * cannot decrease, so an unrelated name usually costs just a few rows.
   */
  function distance(target: string): number {
    const gap = Math.abs(target.length - query.length);
    if (query.length >= 4 && target.startsWith(query)) return gap;
    if (gap > limit) return Infinity;
    for (let j = 0; j < query.length; j++) row[j] = j + 1;
    let left = query.length;
    for (let i = 0; i < target.length; i++) {
      const targetCode = target.charCodeAt(i);
      let diagonal = i;
      left = i + 1;
      let minimum = left;
      let j = 0;
      for (const above of row) {
        const cost = targetCode === query.charCodeAt(j) ? 0 : 1;
        left = Math.min(above + 1, left + 1, diagonal + cost);
        minimum = Math.min(minimum, left);
        row[j++] = left;
        diagonal = above;
      }
      if (minimum > limit) return Infinity;
    }
    return left <= limit ? left : Infinity;
  }

  for (const server of servers) {
    const full = server.toLowerCase();
    const suffix = '-mcp-server';
    const stem = full.endsWith(suffix) ? distance(full.slice(0, -suffix.length)) : Infinity;
    const score = Math.min(stem, distance(full));
    if (score !== Infinity) candidates.set(server, score);
  }
  for (const tool of tools) {
    const score = distance(tool.toLowerCase());
    if (score !== Infinity) candidates.set(tool, Math.min(score, candidates.get(tool) ?? Infinity));
  }
  return [...candidates]
    .sort(([a, da], [b, db]) => da - db || a.localeCompare(b))
    .slice(0, 3)
    .map(([candidate]) => candidate);
}
