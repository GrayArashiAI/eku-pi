import { type AppSettings, appSettingsInputSchema, appSettingsSchema } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import { appSettings } from '../db/schema.js';
import { type Clock, RealClock } from '../util/clock.js';
import { type RuntimeSettings, runtimeSettings } from './runtime-settings.js';

const SETTINGS_KEY = 'app';

export type AppSettingsListener = (next: RuntimeSettings, prev: RuntimeSettings) => void;

/** The owner's settings, stored as one JSON row; readers get the cached runtime settings. */
export class AppSettingsService {
  private cached: { owner: AppSettings; runtime: RuntimeSettings } | null = null;
  private readonly listeners = new Set<AppSettingsListener>();

  constructor(
    private readonly handle: DatabaseHandle,
    private readonly clock: Clock = new RealClock(),
  ) {}

  /** Throws when the stored row does not validate; nothing falls back to defaults silently. */
  get(): RuntimeSettings {
    return this.current().runtime;
  }

  /** What the settings page edits. */
  owner(): AppSettings {
    return this.current().owner;
  }

  /** Validates the owner's complete settings, persists them and notifies every listener. */
  replace(input: unknown): AppSettings {
    const owner = appSettingsInputSchema.parse(input);
    const prev = this.get();
    const now = this.clock.now();
    const valueJson = JSON.stringify(owner);
    this.handle.db
      .insert(appSettings)
      .values({ key: SETTINGS_KEY, valueJson, updatedAt: now })
      .onConflictDoUpdate({ target: appSettings.key, set: { valueJson, updatedAt: now } })
      .run();
    this.cached = { owner, runtime: runtimeSettings(owner) };
    this.notify(this.cached.runtime, prev);
    return owner;
  }

  /**
   * Runs this instance on other values, the fixed ones included, until the next replace(). They
   * are neither validated nor stored: replays and tests use it, the server does not.
   */
  override(next: RuntimeSettings): void {
    const { owner, runtime: prev } = this.current();
    this.cached = { owner, runtime: next };
    this.notify(next, prev);
  }

  /** Returns an unsubscribe function. */
  onChange(listener: AppSettingsListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private current(): { owner: AppSettings; runtime: RuntimeSettings } {
    if (!this.cached) {
      const row = this.handle.db
        .select({ valueJson: appSettings.valueJson })
        .from(appSettings)
        .where(eq(appSettings.key, SETTINGS_KEY))
        .get();
      const owner = appSettingsSchema.parse(row ? JSON.parse(row.valueJson) : {});
      this.cached = { owner, runtime: runtimeSettings(owner) };
    }
    return this.cached;
  }

  private notify(next: RuntimeSettings, prev: RuntimeSettings): void {
    // Every listener runs even if one throws; the settings already apply either way.
    const errors: unknown[] = [];
    for (const listener of [...this.listeners]) {
      try {
        listener(next, prev);
      } catch (err) {
        errors.push(err);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'App settings listeners failed');
  }
}
