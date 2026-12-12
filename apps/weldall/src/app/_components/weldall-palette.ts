import type { SkillGradient } from "./skill-gradient";

/**
 * Automatic skill gradients drawn from Weldall's own lilac and lavender accent (the
 * accent tokens in styles.css). Colours are hex, as the contrast and ring checks in skill-gradient.ts only
 * read hex.
 */

const brand = {
  darkLilac: "#1e0f4b",
  lilac: "#5730cc",
  lavender500: "#616ad1",
  lavender400: "#828be2",
  lavender300: "#9ca3ec",
} as const;

const darken = {
  darkLilac: "#0f0726",
  lilac: "#2c1866",
  lavender500: "#31356a",
  lavender400: "#414671",
  lavender300: "#4e5276",
} as const;

export const weldallGradients = {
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
