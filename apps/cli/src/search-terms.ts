/** The words of a text, lowercased. */
export const words = (value: string): string[] =>
  value.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * The words a search text is matched by: each once, and in a text of several
 * words only those of three letters or more.
 */
export const searchTerms = (value: string): string[] => {
  const terms = [...new Set(words(value))];
  return terms.length > 1 ? terms.filter((term) => term.length >= 3) : terms;
};
