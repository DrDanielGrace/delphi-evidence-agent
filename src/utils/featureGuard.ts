/**
 * FeatureGuard — crash-containment for the aggressive engine. Each optional
 * feature runs wrapped; >=3 errors in a rolling 10-minute window auto-
 * disables ONLY that feature (bot_state flag) and fires ONE urgent alert
 * naming the feature, error, file, and the env flag to re-enable. Every
 * other feature keeps running.
 */
import type { DelphiDb } from "../db/sqlite.js";
import type { TelegramNotifier } from "../notify/telegram.js";

const ERROR_WINDOW_MS = 10 * 60_000;
const ERROR_THRESHOLD = 3;

export interface FeatureGuardDeps {
  db: Pick<DelphiDb, "getState" | "setState">;
  telegram?: Pick<TelegramNotifier, "sendUrgent">;
}

export class FeatureGuard {
  private errors = new Map<string, number[]>();
  constructor(private deps: FeatureGuardDeps) {}

  /** Is this feature currently auto-disabled? */
  isDisabled(feature: string): boolean {
    return this.deps.db.getState(`feature_disabled_${feature}`) === "1";
  }

  /** All features currently auto-disabled (admin telemetry). */
  disabledFeatures(): string[] {
    return [...this.errors.keys()].filter((f) => this.isDisabled(f));
  }

  /** Clear the disabled flag (admin / env re-enable path). */
  enable(feature: string): void {
    this.deps.db.setState(`feature_disabled_${feature}`, "0");
    this.errors.delete(feature);
  }

  /**
   * Run `fn` guarded. Auto-disabled features return `undefined` without
   * calling fn. Errors feed the rolling window and rethrow-free — the guard
   * swallows them so one feature never takes down the tick.
   */
  async runGuarded<T>(
    feature: string,
    file: string,
    envFlag: string,
    fn: () => Promise<T> | T,
  ): Promise<T | undefined> {
    if (this.isDisabled(feature)) return undefined;
    try {
      return await fn();
    } catch (e) {
      this.recordError(feature, file, envFlag, e);
      return undefined;
    }
  }

  private recordError(
    feature: string,
    file: string,
    envFlag: string,
    e: unknown,
  ): void {
    const now = Date.now();
    const list = (this.errors.get(feature) ?? []).filter(
      (t) => now - t < ERROR_WINDOW_MS,
    );
    list.push(now);
    this.errors.set(feature, list);
    console.error(
      `[featureGuard] ${feature} error (${list.length}/${ERROR_THRESHOLD}): ` +
        `${e instanceof Error ? e.message : String(e)}`,
    );
    if (
      list.length >= ERROR_THRESHOLD &&
      this.deps.db.getState(`feature_disabled_${feature}`) !== "1"
    ) {
      this.deps.db.setState(`feature_disabled_${feature}`, "1");
      const msg =
        `⚠️ Feature <b>${feature}</b> auto-disabled after ` +
        `${list.length} errors in 10min.\n` +
        `Error: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}\n` +
        `File: ${file}\n` +
        `Re-enable: set ${envFlag}=true and clear ` +
        `feature_disabled_${feature}.`;
      void this.deps.telegram?.sendUrgent(msg).catch(() => false);
    }
  }
}
