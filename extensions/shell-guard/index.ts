import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type ShellGuardConfig } from "./config.ts";
import { registerShellGuard as registerGuardOnly, type RegisterShellGuardOptions } from "./guard-only.ts";

/** Interactive default entry: foreground guard + background bash tools and policy hints. */
export default async function shellGuardExtension(pi: ExtensionAPI): Promise<void> {
  registerGuardOnly(pi, { includeBackgroundPolicy: true });
  const { registerBackgroundShell } = await import("./background.ts");
  registerBackgroundShell(pi);
}

// Preserve the historical top-level entry behavior: background policy hints are included by default.
export function registerShellGuard(
  pi: ExtensionAPI,
  optionsOrConfig?: ShellGuardConfig | RegisterShellGuardOptions,
): void {
  const candidate = optionsOrConfig as Partial<ShellGuardConfig> | undefined;
  if (candidate && typeof candidate === "object" && candidate.scopeGuard && candidate.timeouts && candidate.policy) {
    registerGuardOnly(pi, { configOverride: optionsOrConfig as ShellGuardConfig, includeBackgroundPolicy: true });
    return;
  }
  const options = (optionsOrConfig as RegisterShellGuardOptions | undefined) ?? {};
  registerGuardOnly(pi, {
    ...options,
    includeBackgroundPolicy: options.includeBackgroundPolicy ?? true,
  });
}
