# Visual Inspection Checklist (ADS + Style A/C Dual Theme)

Use this rubric while reviewing Light and Dark PNG screenshots produced by `scripts/visual-check.ts`.

## 1. Grid & Margins
- Desktop (`1280×800`, `>= 1024px`): sticky left sidebar (`240px`) anchored at `x = 0`; `<main>` starts right of the sidebar with `32px` (`space.400`) padding and caps content at `max-w-wide` (`1296px`) or `max-w-narrow` (`864px`).
- Tablet (`768×1024`) and Mobile (`375×812`): sticky topbar (`56px`) spans full viewport width; `<aside>` is hidden until toggled by **Menu**; `<main>` spans full viewport width with `16px` (`space.200`) horizontal margin.
- Narrow pages (`/settings`) read comfortably without overly long prose lines.

## 2. Alignment
- `PageHeader` (`<h1>`), `Notice` banners, and top-level `Card` sections share a crisp left edge (`<= 2px` variance).
- Inline forms and toolbars (`items-end`) align inputs, selects, and buttons flush along their bottom edge on desktop; wrap cleanly on narrow viewports without overlapping.
- Checkboxes next to multi-line text align optically with the first line of text (`mt-050`).
- Table headers and cell content align on consistent vertical columns; multi-line rows start at the top (`align-top`); numeric columns read cleanly (`tabular-nums`).

## 3. Whitespace & Proximity
- Inner element spacing (`space.050`–`space.100`) is visibly tighter than form/group spacing (`space.150`–`space.200`), which is tighter than section/card separation (`space.300`) and desktop outer margins (`space.400`).
- Cards, notices, empty states, and tables have comfortable breathing room; no text touches container borders.
- Dividers are minimal (`1px` hairline container edges, table rows, list separators); whitespace does most of the grouping.

## 4. Information Architecture & Visual Hierarchy
- Every page has a single, unmistakable `<h1>` inside `PageHeader` larger than card `<h2>` titles and body copy.
- Sidebar groups the 10 pages cleanly (`GENERAL`, `ACCESS`, `ROUTING`, `OBSERVABILITY`) with crisp `lucide-react` icons, active pill highlight, `ThemeToggle`, and `Sign out`.
- Index pages (`/endpoint`, `/combos`, `/modifiers`, `/pricing`) show data tables immediately above the fold, with entity creation in modal `Dialog` overlays.
- Primary actions (`bg-brand`) stand out cleanly from secondary actions (`variant="secondary"`), danger actions (`variant="danger"`), and dark console toolbar controls (`variant="console"`).
- `Badge` status pills, `SegmentedNav` filters, and `EmptyState` cards share consistent sizing and alignment.
- KPI tiles in `/management` and `/usage` highlight numbers with `tabular-nums` and quiet labels.

## 5. Dual-Theme Contrast & Readability (Light + Dark)
- **Light (Style A)**: `#ffffff` canvas/cards, `#fafafa` quiet rail, `#e5e7eb` hairline borders, `#111827` primary buttons and text, `#4b5563` secondary text, `#047857` / `#92400e` / `#b91c1c` status accents.
- **Dark (Style C)**: `#090b0e` canvas, `#11141a` elevated cards, `#0b0d11` rail, `#1f242d` hairline borders, `#10b981` primary buttons with `#052e1c` text, `#f3f4f6` primary text, `#9ca3af` secondary text.
- **Always-dark console/code blocks** (SDK quickstart on `/endpoint`, terminal log on `/logs`): dark `#0b0d11` background with `#1f242d` borders, readable inactive tab text (`#9ca3af`), crisp active tab fill (`#262c36`), and `variant="console"` buttons in **both** Light and Dark modes.
- Self-hosted `Inter Variable` and `JetBrains Mono Variable` render cleanly with zero external font fallback warnings.
- Pure-SVG chart on `/usage` shows crisp dashed grid lines, external Y-axis ticks, rounded bars, and legend swatches in both themes.
- Focus rings remain sharp and visible (`#2563eb` in Light, `#10b981` in Dark).

## 6. Mobile Adaptation (`375×812`) & CSP
- Zero horizontal page overflow (`document.documentElement.scrollWidth <= window.innerWidth`).
- Opening **Menu** displays the slide-over drawer (`light-mobile-drawer.png`, `dark-mobile-drawer.png`) with backdrop scrim, grouped links, clear active route highlight, theme toggle, Close button, and Sign out action.
- Multi-column `<dl>` fact lists, price rate inputs, usage filter forms, and KPI grids stack cleanly to 1 column on `xxs` (`< 480px`).
- Wide tables scroll inside their own `overflow-x-auto` card container without pushing the page wider.
- Dialogs fit cleanly inside the viewport on desktop and mobile with visible close button.
- Zero console errors/warnings, zero `pageerror`, zero failed (`>= 400`) requests, zero external requests, zero unexpected RSC requests, and zero theme storage writes on passive page load.
