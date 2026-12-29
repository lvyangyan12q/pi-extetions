import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Capability hints only. Active names are not proof of a tool's provenance. */
export function detectActiveCapabilities(pi: ExtensionAPI) {
  const active = new Set(pi.getActiveTools?.() ?? []);
  return {
    hasFff: active.has("fffind") && active.has("ffgrep"),
    hasShellTask: active.has("shell_task"),
    hasMiniSubagent: active.has("agent_spawn") && active.has("agent_status"),
    hasPiBot: active.has("bot_manage") && active.has("bot_inbox"),
  };
}
