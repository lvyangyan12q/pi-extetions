export const READONLY_CORE_TOOLS = ["read", "grep", "find", "ls"] as const;
export const KNOWN_READONLY_SEARCH_TOOLS = ["fffind", "ffgrep"] as const;
export const KNOWN_MUTATING_TOOLS = [
  "edit", "write", "bash", "powershell", "agent_spawn", "agent_send", "agent_close", "shell_task", "codemode",
] as const;

/** Callers must verify the provider before passing extension search tools in extraAllowedTools. */
export function evaluateReadonlyTool(toolName: string, input: Record<string, unknown> = {}, extraAllowedTools: readonly string[] = []): boolean {
  if (KNOWN_MUTATING_TOOLS.some(name => name === toolName)) return false;
  if (READONLY_CORE_TOOLS.some(name => name === toolName) || toolName === "agent_status") return true;
  // The manager still checks the worker's live identity, team, can_spawn and task assignment.
  switch (toolName) {
    case "bot_manage": return input.action === "status" || (input.action === "start" && input.mode === "readonly" && !input.can_spawn);
    case "bot_task": return ["list", "get", "create", "update"].includes(String(input.action));
    case "bot_inbox": return true;
    case "bot_send": return input.to !== "all" && !input.wait_ms;
    default: return extraAllowedTools.includes(toolName);
  }
}
