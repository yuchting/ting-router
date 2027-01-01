export type McpClientKind = "claude" | "codex" | "opencode";

export interface McpClientSnippet {
  label: string;
  hint: string;
  code: string;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Generates copyable MCP setup snippets for supported coding agents using the
 * runtime `<PublicUrl>/mcp` endpoint. Always references `TING_API_KEY` from
 * the environment so a real API key never appears in a snippet.
 */
export function buildMcpSnippets(mcpUrl: string, serverName = "ting-router"): Record<McpClientKind, McpClientSnippet> {
  const openCodeConfig = {
    mcp: {
      servers: {
        [serverName]: {
          type: "remote",
          url: mcpUrl,
          oauth: false,
          codemode: false,
          headers: {
            Authorization: "Bearer {env:TING_API_KEY}",
          },
        },
      },
    },
  };

  return {
    claude: {
      label: "Claude Code",
      hint: "Run in your terminal with TING_API_KEY exported in your shell environment.",
      code: [
        `claude mcp add --transport http ${serverName} ${shellQuote(mcpUrl)} \\`,
        `  --header 'Authorization: Bearer \${TING_API_KEY}'`,
      ].join("\n"),
    },
    codex: {
      label: "Codex CLI",
      hint: "Registers the Streamable HTTP endpoint reading the bearer token from TING_API_KEY.",
      code: [
        `codex mcp add ${serverName} --url ${shellQuote(mcpUrl)} \\`,
        `  --bearer-token-env-var TING_API_KEY`,
      ].join("\n"),
    },
    opencode: {
      label: "OpenCode",
      hint: 'Merge into opencode.json. Keep "codemode": false so OpenCode exposes both MCP tools directly for strictMcpCheck.',
      code: JSON.stringify(openCodeConfig, null, 2),
    },
  };
}
