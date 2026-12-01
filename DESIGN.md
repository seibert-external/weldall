---
version: alpha
name: Weldall Border-First Admin Interface
description: A neutral administration UI with flat, bordered cards on a soft body wash.
colors:
  background-body: "#eef0f4"
  background-surface: "#ffffff"
  background-muted: "#f1f1f1"
  text-primary: "#171717"
  text-secondary: "#737373"
  border: "#ebebeb"
  primary: "#5730cc"
  on-primary: "#ffffff"
typography:
  display:
    fontFamily: Geist, Figtree, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif
    fontSize: 2.625rem
    fontWeight: "400"
    lineHeight: "1.2381"
  heading-1:
    fontFamily: Geist, Figtree, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif
    fontSize: 1.5rem
    fontWeight: "600"
    lineHeight: "1.3333"
  heading-2:
    fontFamily: Geist, Figtree, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif
    fontSize: 1.25rem
    fontWeight: "600"
    lineHeight: "1.4"
  body:
    fontFamily: Geist, Figtree, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif
    fontSize: 0.875rem
    fontWeight: "400"
    lineHeight: "1.4286"
  supporting:
    fontFamily: Geist, Figtree, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif
    fontSize: 0.75rem
    fontWeight: "400"
    lineHeight: "1.6667"
rounded:
  sm: 0.375rem
  md: 0.625rem
  lg: 1rem
  page: 1.5rem
  full: 9999px
spacing:
  xs: 4px
  sm: 8px
  md: 16px
  lg: 24px
  xl: 32px
components:
  surface-panel:
    backgroundColor: "{colors.background-surface}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.lg}"
    padding: "{spacing.md}"
  muted-panel:
    backgroundColor: "{colors.background-muted}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.lg}"
    padding: "{spacing.md}"
  input-field:
    backgroundColor: "{colors.background-surface}"
    textColor: "{colors.text-primary}"
    typography: "{typography.body}"
    rounded: "{rounded.md}"
    height: 36px
    padding: 8px 12px
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.body}"
    rounded: "{rounded.full}"
    height: 36px
    padding: 8px 12px
  button-secondary:
    backgroundColor: "{colors.background-surface}"
    textColor: "{colors.text-primary}"
    typography: "{typography.body}"
    rounded: "{rounded.full}"
    height: 36px
    padding: 8px 12px
  button-ghost:
    backgroundColor: transparent
    textColor: "{colors.text-primary}"
    typography: "{typography.body}"
    rounded: "{rounded.full}"
    height: 36px
    padding: 8px 12px
  button-destructive:
    backgroundColor: destructive
    textColor: on-destructive
    typography: "{typography.body}"
    rounded: "{rounded.full}"
    height: 36px
    padding: 8px 12px
---

## Overview

Weldall uses a calm, neutral admin interface based on the Astryx design framework. The UI should feel precise and operational rather than decorative. Structure comes from spacing, typography, and a small number of intentional surfaces.

Content sits in flat cards on a soft body wash: each admin table, form, and detail panel is one Astryx `Card` (surface fill, 1px border, `rounded.lg`) placed directly on `background-body`. Cards do not cast shadows, and simple sections or layout divs inside a card are not turned into further bordered boxes.

## Colors

Use Astryx neutral theme tokens whenever possible.

- **Body:** `background-body` is the page wash behind navigation and content.
- **Surface:** `background-surface` is the fill of cards, which hold forms, tables, and panels.
- **Muted:** `background-muted` is only for secondary grouping or low-emphasis areas.
- **Borders:** `border` (`#ebebeb`) is the only allowed border color for UI boundaries in every color mode.
- **Primary:** the lilac accent (`#5730cc`, `#828be2` in dark mode) fills primary buttons.
- **Text:** keep primary copy on `text-primary`; use `text-secondary` for metadata, descriptions, labels, and table support text.

## Typography

Typography should be functional and quiet. Use Astryx `Text` styles or equivalent Tailwind sizing. Avoid oversized decorative headings outside marketing/auth screens.

- Page titles use `heading-1`.
- Section titles use `heading-2` or body text with semibold weight.
- Labels, helper text, metadata, and table captions use `supporting` with `text-secondary`.

## Layout

Use generous but consistent spacing. Panels usually use 16px padding (`p-4`) and forms may use 20px (`p-5`) when field density needs more breathing room.

Content should align to a simple vertical stack of cards with clear gaps between them. Admin tables, forms, and detail sections each sit in one Astryx `Card`. Inside a card, structure comes from heading hierarchy, spacing, `<hr className="border-border" />` separators, row dividers, and muted backgrounds, not from nested bordered wrapper divs.

All admin content areas are full width within the app shell padding, including detail, edit, and create routes. Do not center or cap admin content with dynamic width utilities such as `mx-auto`, `max-w-3xl`, `max-w-5xl`, or `max-w-6xl`. The admin headline and the content below must share the same left/right padding so their edges sit flush.

## Elevation & Depth

Weldall is **border-first and flat**: cards are set apart from the body wash by their surface fill and a 1px border, not by elevation.

- Static surfaces (cards, panels, forms, tables) never cast a shadow; do not add Tailwind `shadow-*` or framework elevation props to them.
- The only drop shadow is the hover state of clickable cards in the skill directory, which lifts slightly to signal that the whole card is a link. Inset rings (`box-shadow: inset 0 0 0 1px …`) are fine for focus, selection, and thin outlines.
- Simple sections, layout divs, and content groups inside a card should not get a border just to make a box; prefer `<hr className="border-border" />` between adjacent sections.
- Wrapping content in an extra bordered div is an absolute no-go; one component owns its surface, and nested border wrappers are not allowed.
- Do not use black, white-alpha, theme-dark, semantic, or emphasized border colors for surfaces and controls.
- Separate adjacent regions with `<hr className="border-border" />`, row dividers, spacing, or muted backgrounds first; use a border only when it belongs to the component itself.
- Popovers and dialogs should still prefer a visible border over drop shadows when custom styling is available.

## Shapes

Use the Astryx radius scale.

- Cards and panels: `--radius-container` / `1rem`.
- Controls and compact rectangles: `rounded-md` / `0.625rem`.
- Buttons, navigation items, tags, pills, and avatars: `rounded-full`.

## Components

### Herocrumbs

Admin routes use `AdminPageChrome` and `Herocrumbs` for the headline row. Herocrumbs are neutral: the route title and the action target sit directly on the body wash, with no gradient, texture, or animation. They own the route title (overridable through `HerocrumbsTitle`) and the action target. Top-level admin pages render a single route title. Nested create and detail routes remain within the same shared page chrome instead of implementing their own headline. Do not render metadata, descriptions, or status text in the headline row.

`AdminPageChrome` must render Herocrumbs for every authenticated admin route. Pages place actions in the shared headline through `HerocrumbsActions`; they must not wrap themselves in another Herocrumbs container or build their own headline.

Keep Herocrumbs full-bleed to the app shell edge, then render page content below at full width using the same horizontal padding. Do not add per-page max-width wrappers below it.

### Table handling

Use Astryx table primitives for visual structure and TanStack Table for state/data handling. Prefer `TableHeader`, `TableBody`, `TableRow`, `TableHeaderCell`, `TableCell`, and `TableContext` over Astryx `<Table>` when Weldall needs to own sorting, filtering, visibility, pagination, virtualization, or server/client state. Keep column definitions explicit with TanStack `ColumnDef`, render through `flexRender`, and wire row models/state via `useReactTable`.

Persist table state in URL query params with `nuqs` (`useQueryState`/`useQueryStates`) so sorting, filters, pagination, and visibility can be shared and restored. Use compact, readable query values where possible (for example `sort=lastActivityAt.desc&q=martin`), clear default/empty values from the URL, and keep TanStack as the source of row-model behavior.

Table cells should stay atomic: use separate columns for separate facts (name, email, team names, last activity date, identity counts, activity counts) instead of stacking unrelated metadata into one cell. A table sits in one Astryx `Card`, and the table component owns its row/grid dividers; never add another bordered div between the card and the table. Do not migrate unrelated tables opportunistically; convert one table surface at a time.

### Surface panels

Use the Astryx `Card` for every surface instead of hand-built bordered divs:

```tsx
<Card padding={6}>...</Card>
```

Admin forms, tables, and detail sections each get one card and stay full width. Inside it, structure content with headings, spacing, separators, and bordered form controls.

One component owns its surface: do not put a bordered wrapper inside a card or around a section, form, table, or div that already has its own structure. Never add `shadow-sm`, `shadow`, or other `shadow-*` utilities to these containers.

### Inputs and forms

Inputs should look inset through their own border and background, matching the login screen’s card treatment. Prefer Astryx form components where available; otherwise use a 1px border, surface fill, and clear focus state.

### Buttons

Use Astryx `Button` for application actions and links styled as actions. Button styling is limited to the four Astryx variants: `primary`, `secondary`, `ghost`, and `destructive`.

- **Primary:** the main action in the current view, such as creating, saving, running, or opening the primary edit flow.
- **Secondary:** supporting actions with normal emphasis.
- **Ghost:** low-emphasis actions that should stay visually quiet.
- **Destructive:** dangerous or irreversible actions.

Do not create bespoke button-like anchors or Tailwind button classes (`rounded border px-*`, custom black fills, red text buttons, etc.). Use `Button href="..."` for navigation that should look like a button.

During async work, keep the button label stable and set the component's `isLoading` prop; do not swap the text to "Saving…", "Creating…", "Running…", etc. or manually disable the button just because it is loading. Reserve `isDisabled` for non-loading business rules such as invalid form state or missing permissions.

### Navigation

The sidebar follows the same border-first language: a surface-colored column with a 1px right border. Navigation items are neutral pills; the selected item gets a grey pill fill and semibold text, with no per-section colors. The expanded sidebar shows the Weldall logo, the collapsed one the W mark.

## Do's and Don'ts

**Do**

- Put each admin table, form, and detail section in one Astryx `Card` on the body wash.
- Keep simple sections inside a card borderless and let spacing, typography, `<hr />` separators, row dividers, and muted backgrounds create hierarchy.
- Keep backgrounds flat and token-based.
- Use Astryx examples and components as the source of interaction behavior.

**Don't**

- Add drop shadows or `shadow-*` to static surfaces; the skill directory's card hover is the only exception.
- Add colored gradients or textures to the admin headline or navigation.
- Introduce custom colors when an Astryx token exists.
- Nest bordered boxes inside a card, or wrap simple sections and layout divs in bordered boxes.
- Use borderless white panels on white backgrounds.
