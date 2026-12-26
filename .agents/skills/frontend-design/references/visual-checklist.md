# Visual Inspection Checklist (ADS)

Use this rubric while reviewing PNG screenshots produced by `scripts/visual-check.ts`.

## 1. Grid & Margins
- Desktop (`1280×800`, `>= 1024px`): sticky left sidebar (`240px`) anchored at `x = 0`; `<main>` starts right of the sidebar with `32px` (`space.400`) padding and caps content at `max-w-wide` (`1296px`) or `max-w-narrow` (`864px`).
- Tablet (`768×1024`) and Mobile (`375×812`): sticky topbar (`56px`) spans full viewport width; `<aside>` is hidden until toggled by **Menu**; `<main>` spans full viewport width with `16px` (`space.200`) horizontal margin.
- Narrow pages (`/management`, `/endpoint`, `/settings`) read comfortably without overly long prose lines.

## 2. Alignment
- `PageTitle` (`<h1>`), page intro paragraphs, `Notice` banners, and top-level `Card` sections share a crisp left edge (`<= 2px` variance).
- Inline forms and toolbars (`items-end`) align inputs, selects, and buttons flush along their bottom edge on desktop; wrap cleanly on narrow viewports without overlapping.
- Checkboxes next to multi-line text align optically with the first line of text (`mt-050`).
- Table headers and cell content align on consistent vertical columns; multi-line rows start at the top (`align-top`); numeric columns read cleanly (`tabular-nums`).

## 3. Whitespace & Proximity
- Inner element spacing (`space.050`–`space.100`) is visibly tighter than form/group spacing (`space.150`–`space.200`), which is tighter than section/card separation (`space.300`) and desktop outer margins (`space.400`).
- Cards, notices, and tables have comfortable breathing room; no text touches container borders.
- Dividers are minimal (`1px` container edges, table rows, list separators); whitespace does most of the grouping.

## 4. Visual Hierarchy
- Every page has a single, unmistakable `<h1>` page title larger than card `<h2>` titles and body copy.
- Primary actions (`bg-brand`) stand out cleanly from secondary actions (`quiet`, `bg-surface-subtle`).
- Helper notes and secondary metadata use muted `text-body-sm text-ink-subtle` without competing with primary labels or data.
- KPI tiles in `/usage` highlight numbers with `text-metric-sm font-bold tabular-nums` and quiet labels.

## 5. Mobile Adaptation (`375×812`)
- Zero horizontal page overflow (`document.documentElement.scrollWidth <= window.innerWidth`).
- Opening **Menu** displays the slide-over drawer (`mobile-drawer.png`) with backdrop scrim, clear active route highlight, Close button, and Sign out action.
- Multi-column `<dl>` fact lists, price rate inputs, usage filter forms, and KPI grids stack cleanly to 1 column on `xxs` (`< 480px`).
- Wide tables scroll inside their own `overflow-x-auto` card container without pushing the page wider.
- Long URLs, model IDs, trace IDs, and API keys break cleanly (`break-all` / `break-words`).

## 6. Contrast, States & CSP
- Text contrast is legible on both light surfaces (`ink` / `ink-subtle` on `surface` / `canvas`) and dark surfaces (`ink-inverse`, `info-inverse`, `warning-inverse`, `danger-inverse`, `link-inverse` on `nav` / `console`).
- Focus rings remain sharp and visible (`2px` `#0284c7` with `2px` offset).
- Zero console errors/warnings, zero `pageerror`, zero failed (`>= 400`) requests, zero external requests, and zero unexpected RSC requests.
