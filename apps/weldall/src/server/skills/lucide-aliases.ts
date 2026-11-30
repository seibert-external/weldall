import * as lucideReact from "lucide-react";
import { lucideIconNames, lucideIconTags } from "./appearance-icons";

// Kept apart from appearance-icons.ts: the namespace import loads every Lucide component,
// which only the skill form needs.

const toPascalCase = (name: string) =>
  name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");

/**
 * Deprecated Lucide names mapped to their current name, for example `area-chart` to
 * `chart-area`. Both names export the same component, whose `displayName` is the current one.
 */
export const lucideIconAliases: Record<string, string> = (() => {
  const exports = lucideReact as unknown as Record<string, { displayName?: string } | undefined>;
  const canonicalByDisplayName = new Map(
    Object.keys(lucideIconTags).map((name) => [exports[toPascalCase(name)]?.displayName, name]),
  );
  return Object.fromEntries(
    lucideIconNames.flatMap((name) => {
      if (name in lucideIconTags) return [];
      const canonical = canonicalByDisplayName.get(exports[toPascalCase(name)]?.displayName);
      return canonical ? [[name, canonical]] : [];
    }),
  );
})();
