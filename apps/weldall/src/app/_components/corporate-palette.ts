import type { SkillGradient } from "./skill-gradient";

/**
 * Automatic skill gradients drawn from the Seibert corporate identity palette
 * (pine-green / teal-green / lake-teal / lilac / lavender / apple-green). Colours are
 * hex, as the contrast and ring checks in skill-gradient.ts only read hex.
 */

const brand = {
  pine700: "#02343e",
  pine600: "#02464b",
  pine500: "#1b595d",
  teal: "#098577",
  lake500: "#28ac9b",
  lake400: "#62c5ae",
  apple: "#bee600",
  darkLilac: "#1e0f4b",
  lilac: "#5730cc",
  lavender500: "#616ad1",
  lavender400: "#828be2",
  lavender300: "#9ca3ec",
} as const;

const darken = {
  pine700: "#011a20",
  pine600: "#012327",
  pine500: "#0d2e31",
  teal: "#04433a",
  lake500: "#145650",
  lake400: "#316357",
  apple: "#5f7300",
  darkLilac: "#0f0726",
  lilac: "#2c1866",
  lavender500: "#31356a",
  lavender400: "#414671",
  lavender300: "#4e5276",
} as const;

export const corporateGradients = {
  pine: { light: [brand.pine700, brand.pine500], dark: [darken.pine700, darken.pine500] },
  pineTeal: { light: [brand.pine600, brand.lake500], dark: [darken.pine600, darken.lake500] },
  teal: { light: [brand.teal, brand.lake500], dark: [darken.teal, darken.lake500] },
  lake: { light: [brand.lake500, brand.lake400], dark: [darken.lake500, darken.lake400] },
  pineApple: { light: [brand.pine500, brand.apple], dark: [darken.pine500, darken.apple] },
  darkLilac: { light: [brand.darkLilac, brand.lilac], dark: [darken.darkLilac, darken.lilac] },
  lilac: { light: [brand.lilac, brand.lavender500], dark: [darken.lilac, darken.lavender500] },
  lavender: {
    light: [brand.lavender500, brand.lavender400],
    dark: [darken.lavender500, darken.lavender400],
  },
  lavenderLight: {
    light: [brand.lavender400, brand.lavender300],
    dark: [darken.lavender400, darken.lavender300],
  },
} as const satisfies Record<string, SkillGradient>;
