import type { VendorInfo } from "../../shared/account-types.ts";

const CHATGPT_DOCS = "https://developers.openai.com/siwc/token-sharing-open-source";

/**
 * Vendors that were examined, with the reason why their accounts cannot be used.
 * This release has no adapter for any vendor. chatgpt.ts is not imported by the
 * server: see docs/accounts.md for what has to exist before that can change.
 */
export const UNAVAILABLE_VENDORS: readonly VendorInfo[] = [
  {
    id: "chatgpt",
    name: "ChatGPT plans",
    summary: "Not available. ting-router can be reached remotely and shares its models with every API key, and OpenAI has not approved plan usage for such a service.",
    capabilities: [
      { area: "Authorization", state: "unavailable", detail: "OpenAI documents a preview for open-source apps that run locally, or on a private VM for the same user and workspace. For paid or remotely hosted apps it asks for an interest form. A reachable callback address is no approval, so no sign-in is offered." },
      { area: "Inference", state: "unavailable", detail: "Any API key of this server could use the plan of the person who signed in. Nothing here limits a plan to its owner yet, so no request is sent with one." },
      { area: "Quota", state: "unavailable", detail: "Unknown. OpenAI documents no way for an application to read the limits of a plan. They are shown in the ChatGPT settings." },
    ],
    alternative: "An API key from the OpenAI Platform, entered as a provider with the format OpenAI Responses and the base URL https://api.openai.com/v1.",
    sources: [
      { label: "ChatGPT plan usage", url: CHATGPT_DOCS },
      { label: "Self-hosted VMs", url: `${CHATGPT_DOCS}/self-hosted-vms` },
      { label: "Preview limitations", url: `${CHATGPT_DOCS}/preview-limitations` },
    ],
  },
  {
    id: "github-copilot",
    name: "GitHub Copilot",
    summary: "The Copilot SDK controls an agent. It offers no model endpoint that could be passed on.",
    capabilities: [
      { area: "Authorization", state: "documented", detail: "A GitHub App or OAuth app that you register can obtain user tokens for the Copilot SDK. Without inference there is nothing to use them for, so no sign-in is offered." },
      { area: "Inference", state: "unavailable", detail: "The SDK starts the Copilot CLI or connects to one, and sends prompts to an agent session. It has no documented interface with messages, tools and answers of the OpenAI or Anthropic protocols, and ting-router runs no agent process for a request." },
      { area: "Network route", state: "unavailable", detail: "The CLI opens its own connections. The SDK's proxy callback is experimental and skips SOCKS proxies, so the proxy setting of this server could not be guaranteed." },
      { area: "Renewal and revocation", state: "documented", detail: "GitHub documents both for tokens of registered apps." },
      { area: "Quota", state: "documented", detail: "The SDK has an experimental method account.getQuota. It works only through the running CLI." },
    ],
    alternative: "API keys of the model vendors. The Copilot SDK itself can use them too.",
    sources: [
      { label: "GitHub OAuth setup", url: "https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/github-oauth" },
      { label: "Backend services setup", url: "https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/backend-services" },
      { label: "Copilot SDK", url: "https://github.com/github/copilot-sdk" },
    ],
  },
  {
    id: "claude",
    name: "Claude subscriptions",
    summary: "Anthropic does not permit other applications to offer a Claude.ai sign-in or to pass requests through Free, Pro, Max or Ultra plans.",
    capabilities: [
      { area: "Authorization", state: "unavailable", detail: "The sign-in is for Claude Code and Anthropic's own applications. Developers may not collect, store or pass on its credentials." },
      { area: "Inference", state: "unavailable", detail: "Not permitted with a subscription." },
      { area: "Quota", state: "unavailable", detail: "Without a permitted sign-in there is nothing to read." },
    ],
    alternative: "An API key from the Claude Console, entered as a provider with the format Anthropic Messages and the base URL https://api.anthropic.com.",
    sources: [{ label: "Legal and compliance", url: "https://code.claude.com/docs/en/legal-and-compliance" }],
  },
  {
    id: "google-ai",
    name: "Google AI Ultra and Antigravity",
    summary: "Google limits both to applications that it names. ting-router is not one of them.",
    capabilities: [
      { area: "Authorization", state: "unavailable", detail: "The Google AI Ultra pilot, announced until January 9, 2027, is for a fixed list of coding agents. Google warns that proxies and other applications can lose access." },
      { area: "Inference", state: "unavailable", detail: "Antigravity may not be used as a model proxy, and its tokens and those of Gemini CLI may not be used in other software." },
      { area: "Quota", state: "unavailable", detail: "Only the listed applications can show the allowance." },
    ],
    alternative: "A Gemini API key, entered as a provider with the format OpenAI Chat Completions and the base URL https://generativelanguage.googleapis.com/v1beta/openai.",
    sources: [
      { label: "Google AI Ultra in other apps", url: "https://aistudio.google.com/docs/google-ai-plan-in-other-apps" },
      { label: "Antigravity FAQ", url: "https://antigravity.google/docs/faq" },
      { label: "Gemini CLI terms", url: "https://github.com/google-gemini/gemini-cli/blob/main/docs/resources/tos-privacy.md" },
    ],
  },
  {
    id: "xai",
    name: "Grok subscriptions",
    summary: "xAI documents a command line agent, and an OAuth program for selected partners. Neither is a model endpoint for a subscription.",
    capabilities: [
      { area: "Authorization", state: "unavailable", detail: "OAuth applications are open to selected partners only. Their scopes control agents and team data, not inference." },
      { area: "Inference", state: "unavailable", detail: "Headless mode and ACP run the Grok agent as a process. ting-router runs no agent process for a request." },
      { area: "Quota", state: "documented", detail: "The Management API reports the balance and spending limit of an API team. It needs a management key, which can also create API keys and spend credit, so ting-router does not ask for one." },
    ],
    alternative: "An xAI API key, entered as a provider with the format OpenAI Responses or OpenAI Chat Completions and the base URL https://api.grok.com/v1.",
    sources: [
      { label: "Headless and scripting", url: "https://docs.x.ai/build/cli/headless-scripting" },
      { label: "OAuth applications", url: "https://docs.grok.com/build/agents-window/security/oauth-applications" },
      { label: "Management API", url: "https://docs.x.ai/developers/management-api-guide" },
    ],
  },
];
