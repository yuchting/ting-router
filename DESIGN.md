# ting-router Design System

This document is the single visual specification for the `ting-router` web console and standalone recovery/callback pages. Every new or modified page, component, or stylesheet must follow this specification and pass the dual-theme screenshot inspection workflow in [`.agents/skills/frontend-design/SKILL.md`](.agents/skills/frontend-design/SKILL.md).

## 1. Design Principles

`ting-router` pairs two locked layers into one design language:

1. **Structural foundation**: **Atlassian Design System (ADS)** 8px `rem`-native spacing scale (`space.0`–`space.1000`), main-content-only responsive grid (`1296px` wide / `864px` narrow), breakpoints, radius, elevation, and border rules (`https://atlassian.design/foundations/spacing`).
2. **Dual-theme visual aesthetic (A + C)**:
   - **Style A — Linear / Vercel Crisp Light** (default light tokens in `@theme`): pure white canvas, razor-thin `#e5e7eb` hairline borders, `#fafafa` quiet rail, high-contrast `#111827` primary actions, subtle emerald links and status accents.
   - **Style C — Supabase / Linear Developer Dark** (dark overrides in `:root[data-theme="dark"]` and `@media (prefers-color-scheme: dark)`): deep obsidian `#090b0e` canvas, elevated `#11141a` cards, `#1f242d` hairline borders, `#10b981` emerald primary accent, high-legibility `#f3f4f6` / `#9ca3af` text.
   - **Always-dark console/code surfaces**: SDK quickstart snippet boxes and the Console Log viewport use dedicated `console*` tokens (`#0b0d11` background, `#161b22` surface, `#1f242d` border, `#9ca3af` subtle ink) so they remain crisp and legible in **both** Light and Dark modes.

Core principles:

- **Single-system token discipline**: Lock all Light and Dark visual values in [`shared/design-tokens.ts`](shared/design-tokens.ts) and [`app/globals.css`](app/globals.css). Never mix competing design systems, raw color palettes, off-scale utilities, arbitrary brackets, or inline styles.
- **8px `rem`-native spacing rhythm**: Anchor all padding, margins, and gaps to the 14 ADS spacing tokens (`space.0`–`space.1000`) so hierarchy emerges naturally from proximity and whitespace rather than extra dividers.
- **Main-content-only responsive grid**: Apply the responsive grid strictly to `<main>` (`Fixed-wide` `1296px` / `Fixed-narrow` `864px`), keep the sidebar and overlays outside the grid, and evaluate breakpoints from the full viewport width.
- **Mount-safe, self-hosted variable typography**: Load `Inter Variable` (`@fontsource-variable/inter`) and `JetBrains Mono Variable` (`@fontsource-variable/jetbrains-mono`) via CSS imports so Next.js emits CSS-relative `url(../media/*.woff2)` URLs compatible with `assetPrefix: "."` under `/`, `/ting`, `/tools/ting`, and strict CSP. Standalone plain-HTML server pages use native system font stacks via `STANDALONE_PAGE_CSS`.
- **Zero-FOUC, privacy-preserving theme switching**: [`app/layout.tsx`](app/layout.tsx) runs a nonce-protected, **read-only** `THEME_INIT_SCRIPT` that reads `localStorage.getItem("ting-theme")` (never writes storage or cookies on passive load). [`components/theme-toggle.tsx`](components/theme-toggle.tsx) exposes `System` / `Light` / `Dark` choices and writes/removes `localStorage["ting-theme"]` only on explicit click.
- **Crisp iconography**: Use `lucide-react` (`aria-hidden="true"`) for shell navigation, buttons, empty states, copy controls, theme controls, and dialog close icons. Vendor brand marks live in [`components/vendor-icon.tsx`](components/vendor-icon.tsx) inside a bordered frame with exactly one `<svg aria-hidden="true">`.
- **Consistent Information Architecture (IA)**: Keep the console clean and scannable with a grouped icon sidebar, consistent `PageHeader`, overview KPI cards, modal `Dialog` creation flows, `Badge` status pills, `SegmentedNav` filters, `EmptyState` placeholders, `CopyButton` controls, pure-SVG charts, and a terminal-framed Console Log.
- **Dual-theme verification**: Every frontend change must render and pass automated and visual screenshot checks in **Light and Dark** themes across desktop (`1280×800`), tablet (`768×1024`), and mobile (`375×812`) with zero horizontal overflow.

## 2. Information Architecture and Page Patterns

The console consolidates into 10 single-segment pages grouped in the left rail (`components/shell-frame.tsx`):

- **GENERAL**: `Overview` (`/management`), `Endpoint` (`/endpoint`)
- **ACCESS**: `Providers` (`/providers`), `Quota tracker` (`/quota`)
- **ROUTING**: `Combo Models` (`/combos`), `Context modifiers` (`/modifiers`)
- **OBSERVABILITY**: `Usage` (`/usage`), `System pricing` (`/pricing`), `Console log` (`/logs`), `Settings` (`/settings`)

Shared UI primitives live in [`components/ui.tsx`](components/ui.tsx), [`components/dialog.tsx`](components/dialog.tsx), [`components/copy-button.tsx`](components/copy-button.tsx), and [`components/theme-toggle.tsx`](components/theme-toggle.tsx):

- **Page header**: Every shell page opens with `PageHeader` (`<h1>`, optional description, optional right-aligned action slot) separated from content by a crisp bottom hairline.
- **Modal-first creation flows**: Entity creation lives inside `Dialog` modals opened from a prominent primary button (`Create key`, `Create Combo`, `Create profile`, `Add price`, `Add Anthropic Compatible`, `Add OpenAI Compatible`), keeping index tables above the fold.
- **Status & filters**: Use `Badge` (`success` / `neutral` / `warning` / `danger`, optional 6px dot) for state values and `SegmentedNav` for compact route-backed filters.
- **Empty states**: Use `EmptyState` with a `lucide-react` icon, concise title, optional explanation, and optional primary action (only when it does not duplicate required action counts).
- **Clipboard & code**: Pair API keys, base URLs, device user-codes, and SDK quickstart snippets with `CopyButton` (pass `variant="console"` on always-dark console headers).
- **Charts & logs**: Render charts as pure CSP-safe SVG using semantic tokens (`stroke-chart-grid`, `fill-chart-primary`, `fill-chart-problem`) with zero inline styles; render logs inside the always-dark terminal viewport (`bg-console`, `border-console-line`).

## 3. Grid Layout and Page Containers

Per ADS Grid rules:

- The layout grid applies **only to the main content area**. The sidebar navigation (`w-sidebar`, `15rem` / `240px`) and floating overlays (`<dialog>`, mobile drawer backdrop) sit outside the grid.
- Breakpoints are always evaluated against the **full viewport width**, never the remaining width beside the sidebar.
- Top-level content containers (cards, notices, tables, forms) align to the grid and share a consistent left edge inside `<main>`. Small interactive elements (buttons, inputs, badges, links) use spacing tokens rather than grid columns.

### Container Width Tokens

| Token | CSS / Tailwind | Value | Usage |
| --- | --- | --- | --- |
| `wide` | `max-w-wide` (`--container-wide`) | `81rem` (`1296px`) | ADS Fixed-Wide default shell cap for operational and dashboard pages: `/management`, `/endpoint`, `/providers`, `/quota`, `/combos`, `/modifiers`, `/usage`, `/pricing`, `/logs` |
| `narrow` | `max-w-narrow` (`--container-narrow`) | `54rem` (`864px`) | ADS Fixed-Narrow via `<PageSection width="narrow">` for prose/settings pages: `/settings` |
| `auth` | `max-w-auth` (`--container-auth`) | `30rem` (`480px`) | Centered single-card surfaces: `/login`, `/setup`, `/oauth-callback`, and loopback sign-in results |
| `dialog` | `w-dialog` (`--container-dialog`) | `min(36rem, calc(100vw - 2rem))` | Modal `<dialog>` overlays through the shared `Dialog` |
| `form-sm` | `max-w-form-sm` | `30rem` (`480px`) | Short single-column forms (change password, narrow prompts) |
| `form-md` | `max-w-form-md` | `36rem` (`576px`) | Standard multi-field forms (provider connection, egress proxy, history retention, OAuth app config) |
| `form-lg` | `max-w-form-lg` | `44rem` (`704px`) | Complex stacked editors (Combo candidate ordering, price rate grids) |

## 4. Spacing Scale (8px Base Unit)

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

- **Small (`0–8px`, `space.0`–`space.100`)**: optical checkbox/log offsets (`025`), label-to-input gap (`050`), sidebar item gap (`050`), icon-to-text gap (`075`/`100`), inline action button gaps (`100`).
- **Medium (`12–24px`, `space.150`–`space.300`)**: input/button horizontal padding (`150`/`200`), form field vertical stack (`200`), card/grid gutters (`150`/`200`), card internal padding (`200` on mobile, `300` on desktop), vertical gap between cards and below `PageHeader` (`300`).
- **Large (`32–80px`, `space.400`–`space.1000`)**: desktop `<main>` outer padding (`400`), auth page vertical offset (`400` mobile / `600` desktop).

## 5. Component Alignment Rules

- **Control height parity**: Standard `<input>`, `<select>`, `<Button>`, and sidebar navigation links share `h-control-md` / `min-h-control-md` (`2.5rem` / `40px`). Compact inline table actions, segmented filter links, and toolbar controls use `h-control-sm` / `min-h-control-sm` (`2rem` / `32px`). Mobile menu controls respect `h-touch` (`3rem` / `48px`) or `min-h-control-md`.
- **Horizontal form/toolbar alignment**: Place side-by-side labeled fields and action buttons inside `flex flex-wrap items-end gap-100` (or `gap-150`) so bottom edges align flush along a shared baseline.
- **Shared left axis**: `PageHeader` (`<h1>`), `Notice` banners, and top-level `Card` sections sit on the exact same left edge (`<= 2px` delta) inside `<main>`.
- **Text and tabular alignment**: Left-align headings, prose, labels, and text columns. Use `tabular-nums` for counts, durations, prices, versions, and timestamps. Use `align-top` on table rows that can wrap across lines.
- **Checkbox optical alignment**: Pair checkboxes with multi-line labels using `flex items-start gap-100` and `mt-050` on the checkbox so it aligns optically with the first line of text. Single-line checkboxes use `flex items-center gap-100`.
- **Optical adjustments**: Minor balance adjustments must still come exclusively from the ADS spacing scale (for example, `space.025` or `space.050`), never arbitrary pixel offsets.

## 6. Visual Hierarchy and Typography

Console pages self-host `Inter Variable` (sans-serif, `font-feature-settings: "cv02", "cv03", "cv04", "cv11"`) and `JetBrains Mono Variable` (monospace) via `@fontsource-variable/*`, bundled into relative `../media/*.woff2` assets under strict CSP with zero external font requests. All sizes and line heights are `rem`-based and locked in `@theme`.

| Token | Tailwind Class | Size / Line-height | Weight | Usage |
| --- | --- | --- | --- | --- |
| `heading-xl` | `text-heading-xl` | `1.75rem / 2rem` (`28px / 32px`) | `700` bold | Standalone brand title on `/login` |
| `heading-lg` | `text-heading-lg` | `1.5rem / 1.75rem` (`24px / 28px`) | `700` bold | Single `<h1>` page title (`PageHeader` / `PageTitle`) and standalone `/setup` heading |
| `heading-md` | `text-heading-md` | `1.25rem / 1.5rem` (`20px / 24px`) | `600` semibold | Major section / entity detail heading (`SectionTitle` / `SectionHeader`) |
| `heading-sm` | `text-heading-sm` | `1rem / 1.25rem` (`16px / 20px`) | `600` semibold | `Card` title, `<dialog>` title, sidebar brand label |
| `heading-xs` | `text-heading-xs` | `0.875rem / 1.25rem` (`14px / 20px`) | `600` semibold | Table column headers (`<th>`) and compact subheadings |
| `body-lg` | `text-body-lg` | `1rem / 1.5rem` (`16px / 24px`) | `400` regular | Extended prose (use sparingly) |
| `body-md` | `text-body-md` | `0.875rem / 1.25rem` (`14px / 20px`) | `400` / `500` | Default UI body text, inputs, buttons, table cells, navigation links |
| `body-sm` | `text-body-sm` | `0.75rem / 1rem` (`12px / 16px`) | `400` regular | Helper text, footnotes, badges, section group labels, secondary metadata (minimum readable size) |
| `metric-md` | `text-metric-md` | `1.5rem / 1.75rem` (`24px / 28px`) | `700` bold | Overview KPI values |
| `metric-sm` | `text-metric-sm` | `1rem / 1.25rem` (`16px / 20px`) | `700` bold | Usage summary tile values and device-code displays |
| `code` | `text-code` | `0.875rem / 1.25rem` (`14px / 20px`) | `400` regular | Console log rows, endpoints, model IDs, SDK snippets (`font-mono`) |

Rules:

- Render exactly one visible `<h1>` per page.
- Maintain strictly descending heading levels (`h1` → `h2` → `h3`); never skip levels.
- Keep visible text at or above `12px` (`text-body-sm`).

## 7. Whitespace and Composition Principles

Follow the five ADS layout guidelines:

1. **Group by similarity**: Give peer items (table rows, list entries, KPI tiles, action buttons) identical internal padding and gaps.
2. **Group by proximity**: Always keep spacing strictly hierarchical — inner element gap (`space.050`–`space.100`) < group gap (`space.150`–`space.200`) < section gap (`space.300`) < page outer margin (`space.400` on desktop).
3. **Create order and hierarchy**: Reserve larger typography, higher contrast, and generous whitespace for primary tasks; keep secondary actions `variant="secondary"` (`quiet`) and helper text `text-body-sm text-ink-subtle`.
4. **Introduce visual rhythm**: Alternate compact data rows with generous card boundaries so dense operational screens remain scannable.
5. **Use optical adjustment**: Adjust spacing only with ADS scale tokens to maintain visual balance (for example, `mt-050` on checkboxes next to multi-line labels).

Prefer whitespace over extra divider borders. Reserve `1px` borders for card containers, inputs, notices, and table/list row boundaries.

## 8. Responsive Breakpoint Rules

Breakpoints follow the exact ADS viewport table:

| ADS Breakpoint | Tailwind Prefix | Viewport Width | Grid Columns | Gutter | Page Margin | Shell Behavior |
| --- | --- | --- | --- | --- | --- | --- |
| `xxs` | *(base)* | `0–479px` | 2 | `space.150` (`12px`) | `space.200` (`16px`) | Sticky mobile topbar (`h-topbar`) + slide-over navigation drawer; single-column forms, filters, KPI tiles, and `<dl>` lists |
| `xs` | `xs:` | `480–767px` | 6 | `space.150` (`12px`) | `space.200` (`16px`) | Mobile topbar + slide-over drawer; 2-column rate inputs, filter grids, and KPI tiles |
| `s` | `sm:` | `768–1023px` | 6 | `space.150` (`12px`) | `space.200` (`16px`) | Mobile topbar + slide-over drawer; 2-column `<dl>` fact lists (`sm:grid-cols-facts`) and structured header-rule rows (`sm:grid-cols-header-row`) |
| `m` | `md:` | `1024–1439px` | 12 | `space.200` (`16px`) | `space.400` (`32px`) | Sticky left sidebar (`w-sidebar`, `240px`) + fluid main content area capped at `max-w-wide`; 3–4 column filter/KPI grids |
| `l` | `lg:` | `1440–1767px` | 12 | `space.200` (`16px`) | `space.400` (`32px`) | Same sticky sidebar; Fixed-Wide container inside `<main>` |
| `xl` | `xl:` | `1768px+` | 12 | `space.200` (`16px`) | `space.400` (`32px`) | Same sticky sidebar; Fixed-Wide container prevents stretched prose lines |

Mobile adaptation invariants:

- Zero horizontal page overflow (`document.documentElement.scrollWidth <= window.innerWidth`) on every viewport including `320px` and `375px`.
- Only **one** `<aside>` and **one** `<nav aria-label="Main">` exist in the DOM; responsive classes toggle presentation between the sticky desktop sidebar and the mobile slide-over drawer.
- All data tables are wrapped in `overflow-x-auto` (`DataTable`) so wide datasets scroll locally instead of expanding the viewport.
- Action bars and inline filter forms use `flex-wrap` so controls never clip or collide on narrow screens.

## 9. Shape, Border, Elevation, Focus, and Dual-Theme Color Tokens

### Radius Tokens

| Token | Value | Usage |
| --- | --- | --- |
| `none` | `0px` | Full-bleed bars, sticky mobile topbar, sidebar shell |
| `xs` | `2px` | Checkboxes and tiny detail indicators |
| `sm` | `4px` | Compact tags, inline code highlights, segmented controls |
| `md` | `6px` | Interactive controls: buttons, inputs, selects, textareas, nav links, KPI tiles, data tables |
| `lg` | `8px` | Containment surfaces: cards, notices, console log box, empty states |
| `xl` | `12px` | Modal dialogs (`Dialog`) |
| `full` | `999px` | Circular/pill `Badge` indicators and icon rings |

### Borders, Focus Ring, Elevation, and Z-Index

- **Border width**: `1px` default (`border`) for cards, inputs, tables, notices; `2px` (`border-2`) for selected/focused indicators.
- **Focus ring**: `outline: 2px solid var(--color-focus); outline-offset: var(--spacing-025);`.
- **Elevation**: `shadow-raised` for cards, active segmented items, and standalone panels; `shadow-overlay` for modal dialogs and the open mobile drawer.
- **Z-index**: `z-nav` (`200`) for sticky mobile topbar, `z-blanket` (`500`) for drawer/dialog backdrop, `z-modal` (`510`) for open mobile drawer / modal surfaces.

### Dual-Theme Semantic Color Tokens

Raw Tailwind palette classes (`bg-slate-900`, `text-teal-800`, `bg-white`, etc.) are disabled by `--color-*: initial;`. Always use semantic tokens synchronized between [`shared/design-tokens.ts`](shared/design-tokens.ts) and [`app/globals.css`](app/globals.css):

| Token | Light (Style A) | Dark (Style C) | Role |
| --- | --- | --- | --- |
| `canvas` | `#ffffff` | `#090b0e` | Page background behind cards |
| `surface` | `#ffffff` | `#11141a` | Card, input, select, dialog background |
| `surface-sunken` | `#f9fafb` | `#161b22` | KPI tiles, table headers, empty states, endpoint chips |
| `surface-subtle` | `#f3f4f6` | `#1c2129` | Secondary hover, neutral badge background |
| `surface-subtle-hover` | `#e5e7eb` | `#262c36` | Subtle interactive hover background |
| `nav` | `#fafafa` | `#0b0d11` | Sidebar and mobile topbar background |
| `nav-hover` | `#f3f4f6` | `#161b22` | Sidebar item hover background |
| `nav-active` | `#eceef2` | `#161f21` | Active navigation item background |
| `nav-ink` | `#4b5563` | `#9ca3af` | Default sidebar link text |
| `nav-ink-active` | `#111827` | `#f9fafb` | Active/hovered sidebar link text |
| `nav-accent` | `#111827` | `#10b981` | Sidebar icon / brand accent |
| `console` | `#0b0d11` | `#0b0d11` | Always-dark terminal/code viewport background |
| `console-surface` | `#161b22` | `#161b22` | Buttons/surfaces inside always-dark console headers |
| `console-hover` | `#262c36` | `#262c36` | Hover/active tab inside always-dark console headers |
| `console-line` | `#1f242d` | `#1f242d` | Borders/dividers inside always-dark console/code blocks |
| `console-ink-subtle` | `#9ca3af` | `#9ca3af` | Inactive tabs / muted text on always-dark console headers |
| `brand` | `#111827` | `#10b981` | Primary action button fill |
| `brand-hover` | `#1f2937` | `#059669` | Primary action button hover fill |
| `success-subtle` | `#ecfdf5` | `#0d2820` | Success badge/notice background |
| `success-ink` | `#047857` | `#34d399` | Success badge text and copy check icon |
| `success-line` | `#a7f3d0` | `#065f46` | Success badge/notice border |
| `warning-subtle` | `#fffbeb` | `#2b210b` | Warning badge and notice background |
| `warning-ink` | `#92400e` | `#fbbf24` | Warning badge text |
| `danger-subtle` | `#fef2f2` | `#2d1216` | Danger badge/button background |
| `danger-line` | `#fecaca` | `#7f1d1d` | Danger badge/button border |
| `ink` | `#111827` | `#f3f4f6` | Primary text |
| `ink-subtle` | `#4b5563` | `#9ca3af` | Secondary text, labels, table headers |
| `ink-inverse` | `#f3f4f6` | `#f3f4f6` | Text on always-dark `console` backgrounds |
| `ink-on-brand` | `#ffffff` | `#052e1c` | Text on `brand` buttons |
| `link` | `#0f766e` | `#34d399` | Inline links |
| `link-hover` | `#115e59` | `#6ee7b7` | Hovered link text |
| `link-inverse` | `#34d399` | `#34d399` | Links inside always-dark console log |
| `danger` | `#b91c1c` | `#f87171` | Error and danger action text |
| `danger-inverse` | `#fca5a5` | `#fca5a5` | Error level label inside dark console |
| `warning-inverse` | `#fcd34d` | `#fcd34d` | Warning level label inside dark console |
| `info-inverse` | `#34d399` | `#34d399` | Info level label inside dark console |
| `line` | `#e5e7eb` | `#1f242d` | Default card and container border |
| `line-subtle` | `#f3f4f6` | `#181d25` | Table row and list item divider |
| `line-input` | `#d1d5db` | `#2d333f` | Form control border |
| `line-warning` | `#f59e0b` | `#78490a` | Notice and warning border |
| `focus` | `#2563eb` | `#10b981` | Keyboard focus ring color |
| `backdrop` | `rgb(15 23 42 / 0.45)` | `rgb(0 0 0 / 0.72)` | Modal dialog and mobile drawer scrim |
| `chart-primary` | `#111827` | `#10b981` | Usage bar chart total series |
| `chart-problem` | `#ef4444` | `#f87171` | Usage bar chart incomplete series |
| `chart-grid` | `#e5e7eb` | `#1f242d` | Usage bar chart dashed grid lines |

## 10. Token Governance and Prohibitions

The following are strictly forbidden in `app/` and `components/` and enforced by [`tests/unit/design-tokens.test.ts`](tests/unit/design-tokens.test.ts):

1. Inline `style={...}` attributes (also blocked by strict CSP).
2. Arbitrary Tailwind bracket classes (for example, `p-[13px]`, `rounded-[5px]`, `text-[15px]`, `w-[220px]`, `grid-cols-[10rem_1fr]`). Attribute state variants like `aria-[current=page]:` and `aria-[current=true]:` are allowed.
3. Legacy Tailwind spacing (`p-4`, `gap-2`, `mb-6`, etc.), bare `rounded` / `rounded-2xl` / `rounded-3xl`, legacy font sizes (`text-sm`, `text-lg`, `text-2xl`, etc.), legacy `max-w-*` (`max-w-4xl`, `max-w-xl`, etc.), and raw palette classes (`bg-slate-900`, `text-teal-800`, `bg-white`, etc.).
4. Never mix `nav-hover` or `ink-subtle` inside `bg-console` containers; use `console-surface`, `console-hover`, `console-line`, `console-ink-subtle`, `ink-inverse`, and `CopyButton`/`Button` with `variant="console"`.
5. Standalone plain-HTML server pages (`server/recovery-page.ts`, `server/accounts/callback-page.ts`, `server/accounts/loopback-listener.ts`) must reuse dual-theme `STANDALONE_PAGE_CSS` from `shared/design-tokens.ts`.
6. Never write to `localStorage`, `sessionStorage`, or cookies on passive page load for theme initialization; only read `localStorage["ting-theme"]`.
7. Do not introduce external font CDNs, external images, build-time `basePath`, or multi-segment page routes; keep every console page one segment below the mount root.

## 11. Mandatory Frontend Verification Workflow

Whenever creating or modifying any frontend page, layout, stylesheet, or component:

1. Read `DESIGN.md`, `app/globals.css`, and `components/ui.tsx` before editing.
2. Build strictly with shared ADS + A/C dual-theme tokens, `lucide-react` icons, and shared primitives from `components/ui.tsx`.
3. Run static verification (`npm run lint && npm run typecheck && node --test tests/unit/design-tokens.test.ts && npm run build`).
4. Run `node .agents/skills/frontend-design/scripts/visual-check.ts --out /tmp/ting-visual-check` to render **Light and Dark** screenshots across Desktop (`1280×800`), Tablet (`768×1024`), and Mobile (`375×812`) plus dialogs and drawers, and execute automated DOM geometry audits.
5. Open and visually inspect the rendered Light and Dark PNG screenshots against [`.agents/skills/frontend-design/references/visual-checklist.md`](.agents/skills/frontend-design/references/visual-checklist.md). Fix any alignment, whitespace, hierarchy, contrast, or mobile issue, rebuild, and re-verify before handoff.
