---
name: frontend-design
description: >-
  Enforces ting-router's Atlassian Design System (ADS) spacing/grid foundation,
  Style A/C dual-theme tokens, Information Architecture patterns, and automated
  Light + Dark screenshot verification workflow. Use this skill whenever creating,
  modifying, refactoring, or reviewing any frontend page, layout, stylesheet, or
  UI component under app/, components/, or standalone HTML server pages.
---

# ting-router Frontend Design Skill

Follow this workflow for every frontend addition or edit so visual layout, dual-theme tokens, iconography, Information Architecture, alignment, whitespace, hierarchy, and mobile adaptation stay strictly unified.

## Workflow

1. **Read the Design Specification first**
   - Read [DESIGN.md](../../../DESIGN.md), [app/globals.css](../../../app/globals.css), and [components/ui.tsx](../../../components/ui.tsx) before writing any markup or CSS.
   - Do not mix other design systems or arbitrary Tailwind defaults into the locked ADS + Style A/C token set.

2. **Build with locked dual-theme tokens and shared primitives**
   - Reuse `PageSection`, `PageHeader`, `PageTitle`, `SectionTitle`, `SectionHeader`, `Card`, `Badge`, `SegmentedNav`, `EmptyState`, `Field`, `Select`, `TextArea`, `Notice`, `Button`, `ErrorText`, `DataTable`, `LINK`, `TABLE_ROW`, and `TABLE_CELL` from `components/ui.tsx`, `CopyButton` from `components/copy-button.tsx`, `ThemeToggle` from `components/theme-toggle.tsx`, and `Dialog` from `components/dialog.tsx`.
   - Use only semantic tokens synchronized between `shared/design-tokens.ts` and `app/globals.css` (`p-200`, `gap-100`, `rounded-md`, `text-body-md`, `bg-surface`, `text-ink`, `border-console-line`, etc.). Never use inline `style={...}`, arbitrary bracket values (except `aria-[...]`), legacy numeric spacing, bare `rounded`, legacy font sizes/max-widths, or raw Tailwind palettes.
   - On always-dark `bg-console` surfaces (SDK quickstart, Console Log), always use `console-surface`, `console-hover`, `console-line`, `console-ink-subtle`, `ink-inverse`, and `variant="console"` on `Button` / `CopyButton` — never `nav-hover` or `ink-subtle`.
   - Keep fonts self-hosted (`@fontsource-variable/inter`, `@fontsource-variable/jetbrains-mono`), icons via `lucide-react` (`aria-hidden="true"`), and theme initialization read-only (never write to `localStorage`, `sessionStorage`, or cookies on passive load).
   - Keep every console page exactly one path segment below the mount root; navigate with relative links (`./path`). Keep `<aside>` and `<nav aria-label="Main">` unique in the DOM.
   - Reuse dual-theme `STANDALONE_PAGE_CSS` from `shared/design-tokens.ts` for plain-HTML server pages (`/setup`, `/oauth-callback`, loopback callback).

3. **Run static token, lint, type, and production build checks**
   ```sh
   npm run lint && npm run typecheck && node --test tests/unit/design-tokens.test.ts && npm run build
   ```
   (Ensure Node 24+ is on `PATH`.)

4. **Render Light and Dark screenshots and run DOM geometry audits**
   Run [visual-check.ts](./scripts/visual-check.ts) against the production `.next` build:
   ```sh
   node .agents/skills/frontend-design/scripts/visual-check.ts --out /tmp/ting-visual-check
   ```
   Optional filters: `--pages /management,/usage`, `--themes light,dark`, and `--viewports desktop,tablet,mobile` (`desktop` `1280×800`, `tablet` `768×1024`, `mobile` `375×812`).

5. **Inspect screenshots visually in both themes and auto-fix issues**
   - Open both Light and Dark rendered PNG screenshots in `/tmp/ting-visual-check` using `read_file` and review them against [visual-checklist.md](./references/visual-checklist.md).
   - Check desktop (`1280×800`), tablet (`768×1024`), and mobile (`375×812`) views plus `light-mobile-drawer.png`, `dark-mobile-drawer.png`, and dialog states.
   - If any automated audit fails or visual review shows misalignment, awkward wrapping, cramped spacing, weak hierarchy, low contrast in either theme, or overflow: fix the root cause in code/tokens, rebuild, re-run `visual-check.ts`, and re-inspect the updated screenshots until zero issues remain.

6. **Clean up and run final verification**
   - Remove temporary screenshots outside Git (for example `rm -rf /tmp/ting-visual-check`).
   - Run `npm run check` before handoff when behavior or shared shell/UI primitives changed.
