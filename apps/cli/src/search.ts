const searchTerms = (phrase: string): string[] => {
  const terms = [...new Set(phrase.match(/[\p{L}\p{N}]+/gu) ?? [])];
  return terms.length > 1 ? terms.filter((term) => term.length >= 3) : terms;
};

/**
 * Ranks items against a free-text query without a network request. An exact phrase match ranks
 * first. Otherwise items match by individual terms, each weighted by how rare it is among the
 * items, so a distinctive word of a task ("gmail") outweighs its filler ("show", "last"). Items
 * scoring under half the best match share only filler with the query and are dropped, so discovery
 * does not activate unrelated sources. Ties keep the input order.
 */
export function rankBySearchTerms<T>(
  items: readonly T[],
  query: string,
  text: (item: T) => readonly string[],
): T[] {
  const phrase = query.trim().toLocaleLowerCase();
  if (!phrase) return [];
  const terms = searchTerms(phrase);
  const rows = items.map((item, index) => {
    const values = text(item).map((value) => value.toLocaleLowerCase());
    return {
      item,
      index,
      phrase: values.some((value) => value.includes(phrase)),
      terms: terms.filter((term) => values.some((value) => value.includes(term))),
    };
  });
  const matches = new Map(
    terms.map((term) => [term, rows.filter((row) => row.terms.includes(term)).length]),
  );
  const ranked = rows
    .map((row) => ({
      ...row,
      score: row.phrase
        ? terms.length + 1
        : row.terms.reduce((sum, term) => sum + 1 / matches.get(term)!, 0),
    }))
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index);
  const best = ranked[0]?.score ?? 0;
  return ranked.filter(({ score }) => score >= best / 2).map(({ item }) => item);
}
