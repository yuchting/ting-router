/**
 * Canonical Atlassian Design System (ADS) tokens for ting-router.
 * Keep app/globals.css @theme declarations strictly synchronized with these values;
 * tests/unit/design-tokens.test.ts verifies exact parity.
 */
export const DESIGN_TOKENS = {
  colors: {
    transparent: "transparent",
    current: "currentColor",
    canvas: "#f1f5f9",
    surface: "#ffffff",
    "surface-sunken": "#f8fafc",
    "surface-subtle": "#e2e8f0",
    "surface-subtle-hover": "#cbd5e1",
    nav: "#0f172a",
    "nav-hover": "#334155",
    "nav-active": "#0f766e",
    console: "#0f172a",
    brand: "#0f766e",
    "brand-hover": "#115e59",
    "warning-subtle": "#fef3c7",
    ink: "#0f172a",
    "ink-subtle": "#475569",
    "ink-inverse": "#f8fafc",
    "ink-on-brand": "#ffffff",
    link: "#115e59",
    "link-hover": "#0f766e",
    "link-inverse": "#7dd3fc",
    danger: "#991b1b",
    "danger-inverse": "#fecaca",
    "warning-inverse": "#fcd34d",
    "info-inverse": "#5eead4",
    line: "#cbd5e1",
    "line-subtle": "#e2e8f0",
    "line-input": "#64748b",
    "line-warning": "#d97706",
    focus: "#0284c7",
    "chart-primary": "#14b8a6",
    "chart-problem": "#1e293b",
  },
  spacing: {
    "0": "0rem",
    "025": "0.125rem",
    "050": "0.25rem",
    "075": "0.375rem",
    "100": "0.5rem",
    "150": "0.75rem",
    "200": "1rem",
    "250": "1.25rem",
    "300": "1.5rem",
    "400": "2rem",
    "500": "2.5rem",
    "600": "3rem",
    "800": "4rem",
    "1000": "5rem",
  },
  radius: {
    none: "0px",
    xs: "2px",
    sm: "4px",
    md: "6px",
    lg: "8px",
    xl: "12px",
    full: "999px",
  },
  typography: {
    "body-sm": { size: "0.75rem", lineHeight: "1rem" },
    "body-md": { size: "0.875rem", lineHeight: "1.25rem" },
    "body-lg": { size: "1rem", lineHeight: "1.5rem" },
    code: { size: "0.875rem", lineHeight: "1.25rem" },
    "heading-xs": { size: "0.875rem", lineHeight: "1.25rem" },
    "heading-sm": { size: "1rem", lineHeight: "1.25rem" },
    "heading-md": { size: "1.25rem", lineHeight: "1.5rem" },
    "heading-lg": { size: "1.5rem", lineHeight: "1.75rem" },
    "heading-xl": { size: "1.75rem", lineHeight: "2rem" },
    "metric-sm": { size: "1rem", lineHeight: "1.25rem" },
    "metric-md": { size: "1.5rem", lineHeight: "1.75rem" },
  },
  containers: {
    auth: "30rem",
    "form-sm": "30rem",
    "form-md": "36rem",
    "form-lg": "44rem",
    dialog: "36rem",
    narrow: "54rem",
    wide: "81rem",
  },
  widths: {
    sidebar: "15rem",
    "fact-label": "14rem",
    rank: "1.5rem",
    "log-level": "3.5rem",
    "log-source": "5.5rem",
  },
  heights: {
    topbar: "3.5rem",
    "control-sm": "2rem",
    "control-md": "2.5rem",
    touch: "3rem",
    chart: "8rem",
    "scroll-table": "24rem",
    console: "60vh",
  },
  breakpoints: {
    xs: "30rem",
    sm: "48rem",
    md: "64rem",
    lg: "90rem",
    xl: "110.5rem",
  },
  shadows: {
    raised: "0 1px 1px rgb(15 23 42 / 0.12), 0 0 1px rgb(15 23 42 / 0.18)",
    overlay: "0 8px 16px -4px rgb(15 23 42 / 0.16), 0 0 1px rgb(15 23 42 / 0.24)",
  },
  zIndex: {
    nav: "200",
    blanket: "500",
    modal: "510",
  },
} as const;

const c = DESIGN_TOKENS.colors;
const s = DESIGN_TOKENS.spacing;
const r = DESIGN_TOKENS.radius;
const t = DESIGN_TOKENS.typography;
const ct = DESIGN_TOKENS.containers;
const h = DESIGN_TOKENS.heights;
const sh = DESIGN_TOKENS.shadows;
const bp = DESIGN_TOKENS.breakpoints;

/**
 * Shared stylesheet for plain-HTML server pages (/setup, /oauth-callback, and loopback callback)
 * that render independently of Next.js and its asset bundle.
 */
export const STANDALONE_PAGE_CSS = [
  `*, *::before, *::after { box-sizing: border-box; }`,
  `body { margin: 0; background: ${c.canvas}; color: ${c.ink}; font: 400 ${t["body-md"].size}/${t["body-md"].lineHeight} -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; padding: ${s["200"]}; }`,
  `@media (min-width: ${bp.sm}) { body { padding: ${s["400"]}; } }`,
  `main { width: 100%; max-width: ${ct.auth}; margin: ${s["400"]} auto; padding: ${s["300"]}; background: ${c.surface}; border: 1px solid ${c.line}; border-radius: ${r.lg}; box-shadow: ${sh.raised}; }`,
  `h1 { margin: 0 0 ${s["200"]}; font-size: ${t["heading-lg"].size}; line-height: ${t["heading-lg"].lineHeight}; font-weight: 700; }`,
  `p { margin: 0 0 ${s["200"]}; }`,
  `p:last-child { margin-bottom: 0; }`,
  `label { display: block; margin: ${s["200"]} 0 ${s["050"]}; font-weight: 500; color: ${c.ink}; }`,
  `input { width: 100%; height: ${h["control-md"]}; padding: 0 ${s["150"]}; font: inherit; color: ${c.ink}; background: ${c.surface}; border: 1px solid ${c["line-input"]}; border-radius: ${r.md}; }`,
  `button { display: inline-flex; align-items: center; justify-content: center; margin: ${s["200"]} ${s["100"]} 0 0; min-height: ${h["control-md"]}; padding: ${s["100"]} ${s["200"]}; font: inherit; font-weight: 500; color: ${c["ink-on-brand"]}; background: ${c.brand}; border: 1px solid transparent; border-radius: ${r.md}; cursor: pointer; }`,
  `button:hover { background: ${c["brand-hover"]}; }`,
  `button.plain { color: ${c.ink}; background: ${c["surface-subtle"]}; border-color: ${c.line}; }`,
  `button.plain:hover { background: ${c["surface-subtle-hover"]}; }`,
  `a { color: ${c.link}; text-decoration: underline; text-underline-offset: ${s["025"]}; }`,
  `a:hover { color: ${c["link-hover"]}; }`,
  `:focus-visible { outline: 2px solid ${c.focus}; outline-offset: ${s["025"]}; }`,
  `code { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: ${t.code.size}; line-height: ${t.code.lineHeight}; overflow-wrap: anywhere; }`,
  `details { margin-top: ${s["200"]}; }`,
  `summary { cursor: pointer; font-weight: 500; }`,
  `#message { min-height: ${t["body-md"].lineHeight}; margin: ${s["200"]} 0 0; }`,
].join("\n");
