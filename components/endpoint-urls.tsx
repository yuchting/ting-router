"use client";

import { useState } from "react";
import { CopyButton } from "./copy-button.tsx";
import { Card } from "./ui.tsx";

type SdkKind = "openai" | "anthropic" | "curl";

export function EndpointUrls({ effectiveUrl, configured }: { effectiveUrl: string; configured: boolean }) {
  const [sdk, setSdk] = useState<SdkKind>("openai");
  const openaiBase = `${effectiveUrl}/v1`;
  const snippets: Record<SdkKind, { label: string; code: string }> = {
    openai: {
      label: "OpenAI SDK",
      code: [
        `import OpenAI from "openai";`,
        ``,
        `const client = new OpenAI({`,
        `  baseURL: "${openaiBase}",`,
        `  apiKey: process.env.TING_API_KEY,`,
        `});`,
        `const res = await client.chat.completions.create({`,
        `  model: "my-model",`,
        `  messages: [{ role: "user", content: "Hello" }],`,
        `});`,
      ].join("\n"),
    },
    anthropic: {
      label: "Anthropic SDK",
      code: [
        `import Anthropic from "@anthropic-ai/sdk";`,
        ``,
        `const client = new Anthropic({`,
        `  baseURL: "${effectiveUrl}",`,
        `  apiKey: process.env.TING_API_KEY,`,
        `});`,
        `const msg = await client.messages.create({`,
        `  model: "my-model",`,
        `  max_tokens: 1024,`,
        `  messages: [{ role: "user", content: "Hello" }],`,
        `});`,
      ].join("\n"),
    },
    curl: {
      label: "curl",
      code: [
        `curl ${openaiBase}/chat/completions \\`,
        `  -H "Authorization: Bearer $TING_API_KEY" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '{"model":"my-model","messages":[{"role":"user","content":"Hello"}]}'`,
      ].join("\n"),
    },
  };

  return (
    <Card
      title="Client base URLs"
      description="Use an API key from this console and a public model name or Combo alias."
    >
      <dl className="grid grid-cols-1 gap-150 md:grid-cols-2">
        <div className="flex flex-wrap items-center justify-between gap-100 rounded-md border border-line bg-surface-sunken px-150 py-150">
          <div className="min-w-0">
            <dt className="mb-050 text-body-sm font-medium text-ink-subtle">OpenAI-compatible clients</dt>
            <dd><code data-testid="openai-base" className="break-all text-ink">{openaiBase}</code></dd>
          </div>
          <CopyButton value={openaiBase} ariaLabel="Copy OpenAI base URL" />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-100 rounded-md border border-line bg-surface-sunken px-150 py-150">
          <div className="min-w-0">
            <dt className="mb-050 text-body-sm font-medium text-ink-subtle">Anthropic-compatible clients</dt>
            <dd><code data-testid="anthropic-base" className="break-all text-ink">{effectiveUrl}</code></dd>
          </div>
          <CopyButton value={effectiveUrl} ariaLabel="Copy Anthropic base URL" />
        </div>
      </dl>
      <div className="mt-250 overflow-hidden rounded-md border border-console-line bg-console text-ink-inverse">
        <div className="flex flex-wrap items-center justify-between gap-100 border-b border-console-line bg-console px-150 py-100">
          <div role="tablist" aria-label="SDK quickstart" className="flex flex-wrap gap-050">
            {(["openai", "anthropic", "curl"] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                role="tab"
                aria-selected={sdk === kind}
                onClick={() => setSdk(kind)}
                className={`min-h-control-sm rounded-sm px-150 text-body-sm font-medium transition-colors ${
                  sdk === kind ? "bg-console-hover text-ink-inverse" : "text-console-ink-subtle hover:text-ink-inverse"
                }`}
              >
                {snippets[kind].label}
              </button>
            ))}
          </div>
          <CopyButton variant="console" value={snippets[sdk].code} label="Copy snippet" ariaLabel={`Copy ${snippets[sdk].label} snippet`} />
        </div>
        <pre className="overflow-x-auto p-200 font-mono text-code text-ink-inverse"><code>{snippets[sdk].code}</code></pre>
      </div>
      <p className="mt-200 text-body-sm text-ink-subtle">
        Over plain HTTP, everyone on the network between can read keys and prompts.
        {!configured && " No public URL is configured, so the loopback default is shown. For access from other machines, set the public URL in Settings."}
      </p>
    </Card>
  );
}
