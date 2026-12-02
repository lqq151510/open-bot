const MCP_STARTUP_ISSUES = ["command-not-found", "not-executable", "exited", "protocol", "timeout", "unknown"] as const;

/** Safe diagnostic on a local MCP server listing or failed connection test. */
export type McpStartupIssue = typeof MCP_STARTUP_ISSUES[number];

export function isMcpStartupIssue(value: unknown): value is McpStartupIssue {
  return MCP_STARTUP_ISSUES.some((issue) => issue === value);
}
