"use client";

import { useMemo, useRef, useState, type CSSProperties } from "react";
import { Button } from "@astryxdesign/core/Button";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { BrandIconOption } from "@/server/skills/brand-icons";
import { SkillIconTile } from "../../_components/skill-icon-tile";
import {
  gradientFromColor,
  hexPair,
  relativeLuminance,
  SKILL_COLOR_SWATCHES,
  type SkillGradient,
} from "../../_components/skill-gradient";
import type { AppearanceValues } from "./skill-meta";

type IconFilter = "all" | "icons" | "brands";

interface PickerItem {
  kind: "icon" | "brand";
  key: string;
  label: string;
  search: string;
  hex?: string;
}

const PAGE_SIZE = 120;
const GRADIENT_FIELDS = [
  "gradientFrom",
  "gradientTo",
  "darkGradientFrom",
  "darkGradientTo",
] as const;

const lucideIconUrl = (name: string) => `/api/lucide-icons/${encodeURIComponent(name)}`;
const brandIconUrl = (slug: string) => `/api/brand-icons/${encodeURIComponent(slug)}`;

export function SkillAppearancePicker({
  seed,
  values,
  onChange,
  isReadOnly,
  iconTags,
  iconAliases,
  brandOptions,
}: {
  seed: string;
  values: AppearanceValues;
  onChange: (next: Partial<AppearanceValues>) => void;
  isReadOnly: boolean;
  iconTags: Record<string, string>;
  /** Deprecated Lucide names mapped to the current name the grid lists. */
  iconAliases: Record<string, string>;
  brandOptions: BrandIconOption[];
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<IconFilter>("all");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const iconNames = useMemo(() => Object.keys(iconTags), [iconTags]);
  const gridRef = useRef<HTMLDivElement>(null);

  const brandsBySlug = useMemo(
    () => new Map(brandOptions.map((brand) => [brand.slug, brand])),
    [brandOptions],
  );
  const allItems = useMemo<PickerItem[]>(
    () => [
      ...iconNames.map((name) => ({
        kind: "icon" as const,
        key: name,
        label: name,
        search: `${name} ${iconTags[name] ?? ""}`.toLocaleLowerCase(),
      })),
      ...brandOptions.map((brand) => ({
        kind: "brand" as const,
        key: brand.slug,
        label: brand.title,
        search: `${brand.slug} ${brand.title}`.toLocaleLowerCase(),
        hex: brand.hex,
      })),
    ],
    [brandOptions, iconNames, iconTags],
  );
  const items = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase();
    const terms = normalizedQuery.split(/\s+/u).filter(Boolean);
    const matches = allItems.filter(
      (item) =>
        (filter === "all" || (filter === "icons" ? item.kind === "icon" : item.kind === "brand")) &&
        terms.every((term) => item.search.includes(term)),
    );
    if (!normalizedQuery) return matches;
    const rank = (item: PickerItem) => {
      const label = item.label.toLocaleLowerCase();
      return label === normalizedQuery || item.key === normalizedQuery
        ? 2
        : label.startsWith(normalizedQuery)
          ? 1
          : 0;
    };
    return [...matches].sort((a, b) => rank(b) - rank(a));
  }, [allItems, filter, query]);

  // Unknown stored names (from IaC or an older catalog) are treated like missing ones, as on
  // the directory pages: an unknown brand falls back to the icon, an unknown icon to the
  // automatic one.
  const brand = values.brandIcon ? brandsBySlug.get(values.brandIcon) : undefined;
  const isBrand = brand !== undefined;
  const iconName = iconAliases[values.icon] ?? values.icon;
  const isKnownIcon = Object.hasOwn(iconTags, iconName);
  const currentGradient = gradientOf(values);
  const selectedSwatch = currentGradient
    ? SKILL_COLOR_SWATCHES.find((swatch) =>
        sameGradient(gradientFromColor(swatch.color), currentGradient),
      )
    : undefined;
  const hasCustomGradient = !isBrand && currentGradient !== undefined && !selectedSwatch;
  const isColorLocked = isReadOnly || isBrand;
  const appearance = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== ""));
  const previewIconUrl = brand
    ? brandIconUrl(brand.slug)
    : isKnownIcon
      ? lucideIconUrl(iconName)
      : undefined;
  const previewBrand = brand ? { hex: brand.hex } : undefined;
  // Without a skill ID the slug-based fallback is not known yet, so the preview shows a
  // neutral placeholder instead of a fallback for an arbitrary seed.
  const hasSeed = seed.trim() !== "";
  const automaticIcon = !isKnownIcon && !isBrand;
  const automaticGradient = !isBrand && currentGradient === undefined;
  const previewAppearance =
    !hasSeed && automaticGradient ? { ...appearance, ...PLACEHOLDER_GRADIENT } : appearance;
  const previewTileIconUrl =
    previewIconUrl ?? (!hasSeed && automaticIcon ? lucideIconUrl("sparkles") : undefined);

  // A new search or filter starts at the top, where the best matches are.
  const resetPaging = () => {
    setVisibleCount(PAGE_SIZE);
    gridRef.current?.scrollTo({ top: 0 });
  };
  const chooseIcon = (name: string) => onChange({ icon: name, brandIcon: "" });
  // A brand only sets `brandIcon`: `icon` and the stored gradients stay untouched, so clients
  // without brand support keep their icon and the colours return when the brand is removed.
  const chooseBrand = (option: BrandIconOption) => onChange({ brandIcon: option.slug });

  return (
    <div className="skill-appearance-picker">
      <div className="skill-appearance-picker-main">
        <TextInput
          hasClear
          isDisabled={isReadOnly}
          label="Icon"
          onChange={(value) => {
            setQuery(value);
            resetPaging();
          }}
          // The picker lives inside the skill form; Enter must not submit it.
          onKeyDown={(event) => {
            if (event.key === "Enter") event.preventDefault();
          }}
          placeholder="Search icons and brands, for example hubspot, mail or report"
          value={query}
          width="100%"
        />
        <div className="skill-appearance-picker-filter">
          <SegmentedControl
            label="Icon type"
            onChange={(value) => {
              setFilter(value as IconFilter);
              resetPaging();
            }}
            value={filter}
          >
            <SegmentedControlItem label="All" value="all" />
            <SegmentedControlItem label="Icons" value="icons" />
            <SegmentedControlItem label="Brands" value="brands" />
          </SegmentedControl>
          <Text color="secondary" size="sm">
            {query || filter !== "all"
              ? `${items.length} ${items.length === 1 ? "match" : "matches"}`
              : `${iconNames.length} icons and ${brandOptions.length} brands`}
          </Text>
        </div>
        <div className="skill-appearance-browser">
          <div
            aria-label="Icons and brands"
            className="skill-appearance-grid"
            ref={gridRef}
            onScroll={(event) => {
              const grid = event.currentTarget;
              if (grid.scrollTop + grid.clientHeight > grid.scrollHeight - 200) {
                setVisibleCount((count) => Math.min(items.length, count + PAGE_SIZE));
              }
            }}
            role="group"
          >
            {items.length === 0 ? (
              <Text color="secondary" size="sm">
                No icons or brands match “{query}”.
              </Text>
            ) : (
              items.slice(0, visibleCount).map((item) => {
                const isSelected =
                  item.kind === "brand"
                    ? values.brandIcon === item.key
                    : !isBrand && iconName === item.key;
                return (
                  <button
                    aria-label={item.label}
                    aria-pressed={isSelected}
                    className="skill-appearance-option"
                    disabled={isReadOnly}
                    key={`${item.kind}:${item.key}`}
                    onClick={() => {
                      if (item.kind === "icon") chooseIcon(item.key);
                      else {
                        const option = brandsBySlug.get(item.key);
                        if (option) chooseBrand(option);
                      }
                    }}
                    title={item.label}
                    type="button"
                  >
                    <span
                      className="skill-appearance-option-glyph"
                      data-brand={item.kind === "brand" ? "" : undefined}
                      style={glyphStyle(item)}
                    />
                    <span className="skill-appearance-option-label">{item.label}</span>
                  </button>
                );
              })
            )}
          </div>
          <aside aria-label="Preview" className="skill-appearance-preview">
            <span className="skill-appearance-colors-label">Preview</span>
            <div className="skill-appearance-preview-pair">
              <div className="skill-appearance-preview-mode" data-mode="light">
                <SkillIconTile
                  appearance={previewAppearance}
                  brand={previewBrand}
                  iconUrl={previewTileIconUrl}
                  mode="light"
                  seed={seed || "new-skill"}
                  size={56}
                />
                Light
              </div>
              <div className="skill-appearance-preview-mode" data-mode="dark">
                <SkillIconTile
                  appearance={previewAppearance}
                  brand={previewBrand}
                  iconUrl={previewTileIconUrl}
                  mode="dark"
                  seed={seed || "new-skill"}
                  size={56}
                />
                Dark
              </div>
            </div>
          </aside>
        </div>

        <div className="skill-appearance-colors">
          <span className="skill-appearance-colors-label" id="skill-appearance-color-label">
            Color
          </span>
          <div
            aria-labelledby="skill-appearance-color-label"
            className="skill-appearance-swatches"
            data-locked={isColorLocked || undefined}
            role="group"
          >
            {SKILL_COLOR_SWATCHES.map((swatch) => (
              <button
                aria-label={swatch.name}
                aria-pressed={!isBrand && selectedSwatch === swatch}
                className="skill-appearance-swatch"
                disabled={isColorLocked}
                key={swatch.name}
                onClick={() => onChange(gradientValues(gradientFromColor(swatch.color)))}
                style={{ background: swatch.color }}
                title={swatch.name}
                type="button"
              />
            ))}
            <label
              className="skill-appearance-swatch skill-appearance-swatch-custom"
              data-set={hasCustomGradient || undefined}
              style={
                hasCustomGradient && currentGradient
                  ? {
                      background: `linear-gradient(135deg, ${currentGradient.light[0]}, ${currentGradient.light[1]})`,
                    }
                  : undefined
              }
              title="Custom color"
            >
              <input
                aria-label="Choose a custom color"
                disabled={isColorLocked}
                onChange={(event) =>
                  onChange(gradientValues(gradientFromColor(event.target.value)))
                }
                type="color"
                value={currentGradient?.light[0] ?? "#5730cc"}
              />
            </label>
          </div>
          <Text color="secondary" size="sm">
            {colorHint(brand?.title, isBrand, hasCustomGradient, currentGradient !== undefined)}
          </Text>
        </div>

        <details className="skill-appearance-advanced">
          <summary>Advanced: edit gradient colors</summary>
          <div className="skill-appearance-advanced-fields">
            {GRADIENT_FIELDS.map((field) => (
              <TextInput
                isDisabled={isColorLocked}
                key={field}
                label={GRADIENT_LABELS[field]}
                onChange={(value) => onChange({ [field]: value })}
                placeholder="#5730CC"
                value={values[field]}
                width="100%"
              />
            ))}
          </div>
        </details>

        {!isReadOnly ? (
          <div className="flex flex-wrap gap-2">
            <Button
              isDisabled={values.icon === ""}
              label="Remove icon"
              onClick={() => onChange({ icon: "" })}
              type="button"
              variant="secondary"
            />
            <Button
              isDisabled={values.brandIcon === ""}
              label="Remove brand"
              onClick={() => onChange({ brandIcon: "" })}
              type="button"
              variant="secondary"
            />
            <Button
              label="Reset icons and colors"
              onClick={() => onChange({ icon: "", brandIcon: "", ...emptyGradient() })}
              type="button"
              variant="secondary"
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function colorHint(
  brandTitle: string | undefined,
  isBrand: boolean,
  hasCustomGradient: boolean,
  hasGradient: boolean,
): string {
  if (isBrand) {
    return `The color comes from the ${brandTitle ?? "selected"} brand and is fixed. The icon color adapts automatically.`;
  }
  if (hasCustomGradient) {
    return "Custom gradient. It is kept as it is until you choose another color.";
  }
  return hasGradient
    ? "The light and dark gradients are automatically generated from the selected color."
    : "Without a color, the skill gets an automatic gradient.";
}

const PLACEHOLDER_GRADIENT = {
  gradientFrom: "#8e919b",
  gradientTo: "#b4b7bf",
  darkGradientFrom: "#4b4e57",
  darkGradientTo: "#62656f",
};

const GRADIENT_LABELS: Record<(typeof GRADIENT_FIELDS)[number], string> = {
  gradientFrom: "Light gradient from",
  gradientTo: "Light gradient to",
  darkGradientFrom: "Dark gradient from",
  darkGradientTo: "Dark gradient to",
};

function glyphStyle(item: PickerItem): CSSProperties {
  const url = item.kind === "brand" ? brandIconUrl(item.key) : lucideIconUrl(item.key);
  const style: Record<string, string> = {
    maskImage: `url("${url}")`,
    WebkitMaskImage: `url("${url}")`,
  };
  if (item.hex) {
    // Brand colour in the grid unless it would vanish on the page background.
    const luminance = relativeLuminance(item.hex);
    style["--glyph-light"] = luminance > 0.6 ? "currentColor" : item.hex;
    style["--glyph-dark"] = luminance < 0.04 ? "currentColor" : item.hex;
  }
  return style as CSSProperties;
}

function gradientOf(values: AppearanceValues): SkillGradient | undefined {
  const light = hexPair(values.gradientFrom, values.gradientTo);
  if (!light) return undefined;
  return { light, dark: hexPair(values.darkGradientFrom, values.darkGradientTo) ?? light };
}

function sameGradient(a: SkillGradient, b: SkillGradient): boolean {
  return [...a.light, ...a.dark].every(
    (value, index) => value.toLowerCase() === [...b.light, ...b.dark][index]?.toLowerCase(),
  );
}

function gradientValues(gradient: SkillGradient): Partial<AppearanceValues> {
  return {
    gradientFrom: gradient.light[0],
    gradientTo: gradient.light[1],
    darkGradientFrom: gradient.dark[0],
    darkGradientTo: gradient.dark[1],
  };
}

function emptyGradient(): Partial<AppearanceValues> {
  return Object.fromEntries(GRADIENT_FIELDS.map((field) => [field, ""]));
}
