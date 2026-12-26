# ting-router Design System

This document is the single visual specification for the `ting-router` web console and standalone recovery/callback pages. Every new or modified page, component, or stylesheet must follow this specification and pass the screenshot inspection workflow in [`.agents/skills/frontend-design/SKILL.md`](.agents/skills/frontend-design/SKILL.md).

## 1. Design Principles

`ting-router` follows **Atlassian Design System (ADS)** as its sole visual foundation (`https://atlassian.design/foundations/spacing`, plus Grid, Radius, Typography, Border, Elevation, and Layout Primitives).

Core principles:

- **Single-system token discipline**: Lock all visual values in [`shared/design-tokens.ts`](shared/design-tokens.ts) and [`app/globals.css`](app/globals.css). Never mix competing design systems, raw color palettes, off-scale utilities, arbitrary brackets, or inline styles.
- **8px `rem`-native spacing rhythm**: Anchor all padding, margins, and gaps to the 14 ADS spacing tokens (`space.0`–`space.1000`) so hierarchy emerges naturally from proximity and whitespace rather than extra dividers.
- **Main-content-only responsive grid**: Apply the responsive grid strictly to `<main>` (`Fixed-wide` `1296px` / `Fixed-narrow` `864px`), keep the sidebar and overlays outside the grid, and evaluate breakpoints from the full viewport width.
- **CSP-safe, role-driven typography**: Use native system sans-serif and monospace stacks with explicit `Heading`, `Body` (`14px` default), `Metric`, and `Code` roles and tabular numerals for operational data.
- **Contextual shape and elevation**: Communicate containment consistently through radius (`6px` controls, `8px` cards/notices, `12px` dialogs), `1px` default / `2px` focus borders, and raised vs overlay shadows.
- **Verified across desktop and mobile**: Every frontend change must render and pass automated and visual screenshot checks across desktop (`1280×800`), tablet (`768×1024`), and mobile (`375×812`) with zero horizontal overflow.

## 2. Grid Layout and Page Containers

Per ADS Grid rules:

- The layout grid applies **only to the main content area**. The sidebar navigation (`w-sidebar`, `15rem` / `240px`) and floating overlays (`<dialog>`, mobile drawer backdrop) sit outside the grid.
- Breakpoints are always evaluated against the **full viewport width**, never the remaining width beside the sidebar.
- Top-level content containers (cards, notices, tables, forms) align to the grid and share a consistent left edge inside `<main>`. Small interactive elements (buttons, inputs, badges, links) use spacing tokens rather than grid columns.

### Container Width Tokens

| Token | CSS / Tailwind | Value | Usage |
| --- | --- | --- | --- |
| `wide` | `max-w-wide` (`--container-wide`) | `81rem` (`1296px`) | ADS Fixed-Wide default shell cap for data-dense pages: `/providers`, `/quota`, `/combos`, `/modifiers`, `/usage`, `/pricing`, `/logs` |
| `narrow` | `max-w-narrow` (`--container-narrow`) | `54rem` (`864px`) | ADS Fixed-Narrow via `<PageSection width="narrow">` for prose/settings pages: `/management`, `/endpoint`, `/settings` |
| `auth` | `max-w-auth` (`--container-auth`) | `30rem` (`480px`) | Centered single-card surfaces: `/login`, `/setup`, `/oauth-callback`, and loopback sign-in results |
| `dialog` | `w-dialog` (`--container-dialog`) | `min(36rem, calc(100vw - 2rem))` | Modal `<dialog>` overlays through the shared `Dialog` (for example, `AuthorizationDialog`, `ProviderDraftDialog`) |
| `form-sm` | `max-w-form-sm` | `30rem` (`480px`) | Short single-column forms (create key, change password, create modifier profile) |
| `form-md` | `max-w-form-md` | `36rem` (`576px`) | Standard multi-field forms (provider connection, egress proxy, history retention, OAuth app config) |
| `form-lg` | `max-w-form-lg` | `44rem` (`704px`) | Complex stacked editors (Combo candidate ordering) |

## 3. Spacing Scale (8px Base Unit)

Every margin, padding, and gap uses one of the 14 ADS spacing tokens anchored at `space.100` (`0.5rem` / `8px`). Legacy Tailwind numeric spacing (`p-4`, `gap-2`, `mb-6`, etc.) and arbitrary bracket values (`p-[13px]`) are disabled via `--spacing: initial;` and blocked by automated tests.

| ADS Token | Multiplier | `rem` | `px` | CSS Variable | Tailwind Suffix |
| --- | --- | --- | --- | --- | --- |
| `space.0` | `0×` | `0rem` | `0px` | `--spacing-0` | `-0` |
| `space.025` | `0.25×` | `0.125rem` | `2px` | `--spacing-025` | `-025` |
| `space.050` | `0.5×` | `0.25rem` | `4px` | `--spacing-050` | `-050` |
| `space.075` | `0.75×` | `0.375rem` | `6px` | `--spacing-075` | `-075` |
| `space.100` | `1×` | `0.5rem` | `8px` | `--spacing-100` | `-100` |
| `space.150` | `1.5×` | `0.75rem` | `12px` | `--spacing-150` | `-150` |
| `space.200` | `2×` | `1rem` | `16px` | `--spacing-200` | `-200` |
| `space.250` | `2.5×` | `1.25rem` | `20px` | `--spacing-250` | `-250` |
| `space.300` | `3×` | `1.5rem` | `24px` | `--spacing-300` | `-300` |
| `space.400` | `4×` | `2rem` | `32px` | `--spacing-400` | `-400` |
| `space.500` | `5×` | `2.5rem` | `40px` | `--spacing-500` | `-500` |
| `space.600` | `6×` | `3rem` | `48px` | `--spacing-600` | `-600` |
| `space.800` | `8×` | `4rem` | `64px` | `--spacing-800` | `-800` |
| `space.1000` | `10×` | `5rem` | `80px` | `--spacing-1000` | `-1000` |

### Spacing Usage Tiers

- **Small (`0–8px`, `space.0`–`space.100`)**: optical checkbox/log offsets (`025`), label-to-input gap (`050`), sidebar list item gap (`050`), inline action button gaps (`100`), compact icon-to-text spacing (`100`).
- **Medium (`12–24px`, `space.150`–`space.300`)**: input/button horizontal padding (`150`/`200`), form field vertical stack (`200`), card/grid gutters (`150`/`200`), card internal padding (`200` on mobile, `300` on desktop), vertical gap between cards and below `PageTitle` (`300`).
- **Large (`32–80px`, `space.400`–`space.1000`)**: desktop `<main>` outer padding (`400`), auth page vertical offset (`400` mobile / `600` desktop).

## 4. Component Alignment Rules

- **Control height parity**: Standard `<input>`, `<select>`, `<Button>`, and sidebar navigation links share `h-control-md` / `min-h-control-md` (`2.5rem` / `40px`). Compact inline table actions and editable table inputs use `h-control-sm` / `min-h-control-sm` (`2rem` / `32px`). Mobile menu controls respect `h-touch` (`3rem` / `48px`) or `min-h-control-md` with comfortable horizontal padding.
- **Horizontal form/toolbar alignment**: Place side-by-side labeled fields and action buttons inside `flex flex-wrap items-end gap-100` (or `gap-150`) so bottom edges align flush along a shared baseline.
- **Shared left axis**: `PageTitle`, page-level introductory paragraphs, `Notice` banners, and `Card` sections sit on the exact same left edge (`<= 2px` delta) inside `<main>`.
- **Text and tabular alignment**: Left-align headings, prose, labels, and text columns. Use `tabular-nums` for counts, durations, prices, versions, and timestamps. Use `align-top` on table rows that can wrap across lines.
- **Checkbox optical alignment**: Pair checkboxes with multi-line labels using `flex items-start gap-100` and `mt-050` on the checkbox so it aligns optically with the first line of text. Single-line checkboxes use `flex items-center gap-100`.
- **Optical adjustments**: Minor balance adjustments must still come exclusively from the ADS spacing scale (for example, `space.025` or `space.050`), never arbitrary pixel offsets.

## 5. Visual Hierarchy and Typography

`ting-router` runs under a strict Content Security Policy with zero external font requests, so typography uses native system sans-serif and monospace stacks. All sizes and line heights are `rem`-based and locked in `@theme`.

| Token | Tailwind Class | Size / Line-height | Weight | Usage |
| --- | --- | --- | --- | --- |
| `heading-xl` | `text-heading-xl` | `1.75rem / 2rem` (`28px / 32px`) | `700` bold | Standalone brand title on `/login` |
| `heading-lg` | `text-heading-lg` | `1.5rem / 1.75rem` (`24px / 28px`) | `700` bold | Single `<h1>` page title (`PageTitle`) and standalone `/setup` heading |
| `heading-md` | `text-heading-md` | `1.25rem / 1.5rem` (`20px / 24px`) | `600` semibold | Major section / entity detail heading (`SectionTitle`, or `SectionHeader` for a linkable section with actions) |
| `heading-sm` | `text-heading-sm` | `1rem / 1.25rem` (`16px / 20px`) | `600` semibold | `Card` title, `<dialog>` title, sidebar brand label |
| `heading-xs` | `text-heading-xs` | `0.875rem / 1.25rem` (`14px / 20px`) | `600` semibold | Table column headers (`<th>`) and compact subheadings |
| `body-lg` | `text-body-lg` | `1rem / 1.5rem` (`16px / 24px`) | `400` regular | Extended prose (use sparingly) |
| `body-md` | `text-body-md` | `0.875rem / 1.25rem` (`14px / 20px`) | `400` / `500` | Default UI body text, inputs, buttons, table cells, navigation links |
| `body-sm` | `text-body-sm` | `0.75rem / 1rem` (`12px / 16px`) | `400` regular | Helper text, footnotes, secondary metadata (minimum readable size) |
| `metric-md` | `text-metric-md` | `1.5rem / 1.75rem` (`24px / 28px`) | `700` bold | Emphasized standalone numeric KPI values |
| `metric-sm` | `text-metric-sm` | `1rem / 1.25rem` (`16px / 20px`) | `700` bold | Usage summary tile values and device-code displays |
| `code` | `text-code` | `0.875rem / 1.25rem` (`14px / 20px`) | `400` regular | Console log rows, endpoints, model IDs, JSON payloads (`font-mono`) |

Rules:

- Render exactly one visible `<h1>` per page.
- Maintain strictly descending heading levels (`h1` → `h2` → `h3`); never skip levels.
- Keep visible text at or above `12px` (`text-body-sm`).

## 6. Whitespace and Composition Principles

Follow the five ADS layout guidelines:

1. **Group by similarity**: Give peer items (table rows, list entries, KPI tiles, action buttons) identical internal padding and gaps.
2. **Group by proximity**: Always keep spacing strictly hierarchical — inner element gap (`space.050`–`space.100`) < group gap (`space.150`–`space.200`) < section gap (`space.300`) < page outer margin (`space.400` on desktop).
3. **Create order and hierarchy**: Reserve larger typography, higher contrast, and generous whitespace for primary tasks; keep secondary actions `quiet` and helper text `text-body-sm text-ink-subtle`.
4. **Introduce visual rhythm**: Alternate compact data rows with generous card boundaries so dense operational screens remain scannable.
5. **Use optical adjustment**: Adjust spacing only with ADS scale tokens to maintain visual balance (for example, `mt-050` on checkboxes next to multi-line labels).

Prefer whitespace over extra divider borders. Reserve `1px` borders for card containers, inputs, notices, and table/list row boundaries.

## 7. Responsive Breakpoint Rules

Breakpoints follow the exact ADS viewport table:

| ADS Breakpoint | Tailwind Prefix | Viewport Width | Grid Columns | Gutter | Page Margin | Shell Behavior |
| --- | --- | --- | --- | --- | --- | --- |
| `xxs` | *(base)* | `0–479px` | 2 | `space.150` (`12px`) | `space.200` (`16px`) | Sticky mobile topbar (`h-topbar`) + slide-over navigation drawer; single-column forms, filters, KPI tiles, and `<dl>` lists |
| `xs` | `xs:` | `480–767px` | 6 | `space.150` (`12px`) | `space.200` (`16px`) | Mobile topbar + slide-over drawer; 2-column rate inputs, filter grids, and KPI tiles |
| `s` | `sm:` | `768–1023px` | 6 | `space.150` (`12px`) | `space.200` (`16px`) | Mobile topbar + slide-over drawer; 2-column `<dl>` fact lists (`sm:grid-cols-facts`) and structured header-rule rows (`sm:grid-cols-header-row`) |
| `m` | `md:` | `1024–1439px` | 12 | `space.200` (`16px`) | `space.400` (`32px`) | Sticky left sidebar (`w-sidebar`, `240px`) + fluid main content area capped at `max-w-wide`; 3-column filter/KPI grids |
| `l` | `lg:` | `1440–1767px` | 12 | `space.200` (`16px`) | `space.400` (`32px`) | Same sticky sidebar; centered Fixed-Wide container inside `<main>` |
| `xl` | `xl:` | `1768px+` | 12 | `space.200` (`16px`) | `space.400` (`32px`) | Same sticky sidebar; centered Fixed-Wide container prevents stretched prose lines |

Mobile adaptation invariants:

- Zero horizontal page overflow (`document.documentElement.scrollWidth <= window.innerWidth`) on every viewport including `320px` and `375px`.
- Only **one** `<aside>` and **one** `<nav aria-label="Main">` exist in the DOM; responsive classes toggle presentation between the sticky desktop sidebar and the mobile slide-over drawer.
- All data tables are wrapped in `overflow-x-auto` (`DataTable`) so wide datasets scroll locally instead of expanding the viewport.
- Action bars and inline filter forms use `flex-wrap` so controls never clip or collide on narrow screens.

## 8. Shape, Border, Elevation, Focus, and Color Tokens

### Radius Tokens

| Token | Value | Usage |
| --- | --- | --- |
| `none` | `0px` | Full-bleed bars, sticky mobile topbar, sidebar shell |
| `xs` | `2px` | Checkboxes and tiny detail indicators |
| `sm` | `4px` | Compact tags, inline code highlights |
| `md` | `6px` | Interactive controls: buttons, inputs, selects, textareas, nav links, KPI tiles |
| `lg` | `8px` | Containment surfaces: cards, notices, console log box, detail blocks |
| `xl` | `12px` | Modal dialogs (`Dialog`) |
| `full` | `999px` | Circular/pill indicators |

### Borders, Focus Ring, Elevation, and Z-Index

- **Border width**: `1px` default (`border`) for cards, inputs, tables, notices; `2px` (`border-2`) for selected/focused indicators.
- **Focus ring**: `outline: 2px solid var(--color-focus); outline-offset: var(--spacing-025);` (ADS `border.width.focused` + `2px` offset).
- **Elevation**: `shadow-raised` for cards and standalone panels; `shadow-overlay` for modal dialogs and the open mobile drawer.
- **Z-index**: `z-nav` (`200`) for sticky mobile topbar, `z-blanket` (`500`) for drawer/dialog backdrop, `z-modal` (`510`) for open mobile drawer / modal surfaces.

### Semantic Color Tokens

Raw Tailwind palette classes (`bg-slate-900`, `text-teal-800`, `bg-white`, etc.) are disabled by `--color-*: initial;`. Always use semantic tokens:

| Token | Value | Role |
| --- | --- | --- |
| `canvas` | `#f1f5f9` | Page background behind cards |
| `surface` | `#ffffff` | Card, input, select, dialog background |
| `surface-sunken` | `#f8fafc` | KPI tiles, `<pre>` detail blocks, user-code chip |
| `surface-subtle` | `#e2e8f0` | Quiet button background |
| `surface-subtle-hover` | `#cbd5e1` | Quiet button hover background |
| `nav` | `#0f172a` | Sidebar and mobile topbar background |
| `nav-hover` | `#334155` | Sidebar item hover / subtle dark divider |
| `nav-active` | `#0f766e` | Active navigation item background |
| `console` | `#0f172a` | Console log viewport background |
| `brand` | `#0f766e` | Primary action button fill |
| `brand-hover` | `#115e59` | Primary action button hover fill |
| `warning-subtle` | `#fef3c7` | Status notices, risk notices, one-time key banner |
| `ink` | `#0f172a` | Primary text |
| `ink-subtle` | `#475569` | Secondary text, labels, table headers |
| `ink-inverse` | `#f8fafc` | Text on `nav` / `console` backgrounds |
| `ink-on-brand` | `#ffffff` | Text on `brand` buttons |
| `link` | `#115e59` | Inline links (WCAG AA on `surface` and `canvas`) |
| `link-hover` | `#0f766e` | Hovered link text |
| `link-inverse` | `#7dd3fc` | Links inside dark console log |
| `danger` | `#991b1b` | Error text on light surfaces |
| `danger-inverse` | `#fecaca` | Error text inside dark sidebar/console |
| `warning-inverse` | `#fcd34d` | Warning level label inside dark console |
| `info-inverse` | `#5eead4` | Info level label inside dark console |
| `line` | `#cbd5e1` | Default card and container border |
| `line-subtle` | `#e2e8f0` | Table row and list item divider |
| `line-input` | `#64748b` | Form control border (high contrast) |
| `line-warning` | `#d97706` | Notice and host-change warning border |
| `focus` | `#0284c7` | Keyboard focus ring color |
| `chart-primary` | `#14b8a6` | Usage bar chart total series |
| `chart-problem` | `#1e293b` | Usage bar chart incomplete series |

## 9. Token Governance and Prohibitions

The following are strictly forbidden in `app/` and `components/` and enforced by [`tests/unit/design-tokens.test.ts`](tests/unit/design-tokens.test.ts):

1. Inline `style={...}` attributes (also blocked by strict CSP).
2. Arbitrary Tailwind bracket classes (for example, `p-[13px]`, `rounded-[5px]`, `text-[15px]`, `w-[220px]`, `grid-cols-[10rem_1fr]`). Attribute state variants like `aria-[current=page]:` are allowed.
3. Legacy Tailwind spacing (`p-4`, `gap-2`, `mb-6`, etc.), bare `rounded` / `rounded-2xl` / `rounded-3xl`, legacy font sizes (`text-sm`, `text-lg`, `text-2xl`, etc.), legacy `max-w-*` (`max-w-4xl`, `max-w-xl`, etc.), and raw palette classes (`bg-slate-900`, `text-teal-800`, `bg-white`, etc.).
4. Standalone plain-HTML server pages (`server/recovery-page.ts`, `server/accounts/callback-page.ts`, `server/accounts/loopback-listener.ts`) must reuse `STANDALONE_PAGE_CSS` from `shared/design-tokens.ts` rather than duplicating magic numbers.
5. Do not introduce external font CDNs, external images, build-time `basePath`, or multi-segment page routes; keep every console page one segment below the mount root.

## 10. Mandatory Frontend Verification Workflow

Whenever creating or modifying any frontend page, layout, stylesheet, or component:

1. Read `DESIGN.md`, `app/globals.css`, and `components/ui.tsx` before editing.
2. Build strictly with shared ADS tokens and primitives from `components/ui.tsx`.
3. Run static verification (`npm run lint && npm run typecheck && node --test tests/unit/design-tokens.test.ts && npm run build`).
4. Run `node .agents/skills/frontend-design/scripts/visual-check.ts --out /tmp/ting-visual-check` to render Desktop (`1280×800`), Tablet (`768×1024`), and Mobile (`375×812`) screenshots and execute automated DOM geometry audits.
5. Open and visually inspect the rendered PNG screenshots against [`.agents/skills/frontend-design/references/visual-checklist.md`](.agents/skills/frontend-design/references/visual-checklist.md). Fix any alignment, whitespace, hierarchy, contrast, or mobile issue, rebuild, and re-verify before handoff.
