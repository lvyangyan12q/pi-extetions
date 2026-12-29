export type PollDecision = "ok" | "warn" | "break";

/** Key order must not masquerade as progress. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

export class PollGuard {
  private readonly targets = new Map<string, { fingerprint: string; count: number }>();
  private seconds = 0;

  poll(tool: string, target: string, fingerprint: unknown): PollDecision {
    const key = JSON.stringify([tool, target]);
    const value = canonical(fingerprint);
    const previous = this.targets.get(key);
    const count = previous && previous.fingerprint === value ? previous.count + 1 : 1;
    this.targets.set(key, { fingerprint: value, count });
    return count >= 3 ? "break" : count === 2 ? "warn" : "ok";
  }

  sleep(seconds: number): "ok" | "break" {
    this.seconds = seconds > 0 ? this.seconds + seconds : 0;
    return this.seconds >= 30 ? "break" : "ok";
  }

  /** A send is progress for other observers. Repeating the identical send+wait still counts. */
  resetExcept(tool: string, target: string): void {
    const key = JSON.stringify([tool, target]);
    const keep = this.targets.get(key);
    this.reset();
    if (keep) this.targets.set(key, keep);
  }

  reset(): void {
    this.targets.clear();
    this.seconds = 0;
  }
}
