const words = (list: string) => new Set(list.split(" "));

/** What stands for a personal act of will or hands out further access. */
const PERSONAL = words(
  "sign signing signature vote approve approval approvals consent decide merge publish admin " +
    "administer operator maintainer manage provision key keys credential credentials token tokens " +
    "secret secrets password passwords",
);
/** People are told that an agent cannot change, create, delete or send anything. */
const WRITING = words("write create edit update delete remove send");

/**
 * Why no agent may ever get the scope, or null. It judges only the name, so it catches slips and
 * does not replace the administrator's decision about every scope.
 */
export function neverDelegable(scopeKey: string): string | null {
  if (scopeKey.startsWith("weldall:")) return "it is a scope of Weldall itself";
  for (const word of scopeKey.toLowerCase().split(/[:._-]/)) {
    if (PERSONAL.has(word) || word.startsWith("impersonat"))
      return `"${word}" stands for a personal decision or for further access`;
    if (WRITING.has(word)) return `"${word}" says that it changes something`;
  }
  return null;
}
