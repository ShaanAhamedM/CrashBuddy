import type { CheckContext, CheckPlugin, CheckResult } from '../types/check.js';
import { createAbortError } from './abort.js';
import { redactAuthSecretsFromText } from './auth-config.js';
import { writeScrubbedWarning } from './warnings.js';

function formatThrownError(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? `${error.name}: ${error.message}`;
  }
  return `Non-Error value thrown: ${String(error)}`;
}

const CHECK_ABORT_MESSAGE = 'CrashBuddy check execution aborted.';

/** Observers for a check run. `index` is 1-based. */
export interface CheckRunHooks {
  readonly onCheckStart?: (plugin: CheckPlugin, index: number, total: number) => void;
  readonly onCheckDone?: (
    plugin: CheckPlugin,
    result: CheckResult,
    index: number,
    total: number,
  ) => void;
}

export class CheckRegistry {
  private readonly plugins = new Map<string, CheckPlugin>();

  public register(plugin: CheckPlugin): void {
    if (this.plugins.has(plugin.id)) {
      throw new Error(`Duplicate check plugin id "${plugin.id}" cannot be registered.`);
    }
    this.plugins.set(plugin.id, plugin);
  }

  public getPlugins(): readonly CheckPlugin[] {
    return Array.from(this.plugins.values());
  }

  /**
   * Runs every registered check in order. Optional `hooks` observe progress; they run in the
   * caller's context, so a hook must not throw (the audit runner wraps its own hooks safely).
   */
  public async runAll(
    ctx: CheckContext,
    signal?: AbortSignal,
    hooks?: CheckRunHooks,
    options?: { readonly runNotApplicable?: boolean },
  ): Promise<CheckResult[]> {
    const effectiveSignal = signal ?? ctx.signal;
    const results: CheckResult[] = [];
    const active = this.applicablePlugins(ctx, options?.runNotApplicable === true);
    const total = active.length;
    let index = 0;
    for (const plugin of active) {
      if (effectiveSignal?.aborted === true) {
        throw createAbortError(effectiveSignal, CHECK_ABORT_MESSAGE);
      }
      index += 1;
      hooks?.onCheckStart?.(plugin, index, total);
      const result = await this.executeIsolated(plugin, ctx, effectiveSignal);
      results.push(result);
      hooks?.onCheckDone?.(plugin, result, index, total);
    }
    return results;
  }

  /** The plugins that have something to look at. A check that cannot tell is treated as applicable. */
  private applicablePlugins(ctx: CheckContext, includeAll: boolean): CheckPlugin[] {
    const all = Array.from(this.plugins.values());
    if (includeAll) {
      return all;
    }
    return all.filter((plugin) => {
      try {
        return plugin.appliesTo?.(ctx) !== false;
      } catch {
        // A check that cannot even tell whether it applies still gets its chance to run.
        return true;
      }
    });
  }

  private async executeIsolated(
    plugin: CheckPlugin,
    ctx: CheckContext,
    signal?: AbortSignal,
  ): Promise<CheckResult> {
    const startedAt = performance.now();
    if (
      plugin.needsApiRoutes === true &&
      !ctx.discovery.isNextJs &&
      ctx.discovery.apiRoutes.length === 0
    ) {
      return {
        id: plugin.id,
        passed: true,
        skipped: true,
        severity: 'info',
        summary:
          'Skipped: no API routes were found in your code, so there is nothing to attack. CrashBuddy reads Express, NestJS, Flask, FastAPI, Django, Laravel, Rails, Go and Spring routes.',
        evidence: '',
        durationMs: 0,
      };
    }
    try {
      return await plugin.run(ctx);
    } catch (error: unknown) {
      // A cancelled audit is not a crashed check: surface it as cancellation, never as a finding.
      if (signal?.aborted === true) {
        throw createAbortError(signal, CHECK_ABORT_MESSAGE);
      }
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      const rawEvidence = formatThrownError(error);
      return {
        id: plugin.id,
        passed: false,
        severity: 'critical',
        summary: `Check "${plugin.name}" crashed with an unhandled exception.`,
        evidence:
          ctx.auth !== undefined
            ? rawEvidence
                .replace(/\r\n/g, '\n')
                .split('\n')
                .map((line) => redactAuthSecretsFromText(line, ctx.auth))
                .join('\n')
            : rawEvidence,
        fixHint: 'Inspect the check plugin implementation and handle unexpected runtime errors.',
        durationMs,
      };
    } finally {
      // Guarantee chaos mode never leaks into subsequent checks if a plugin threw or forgot to reset.
      if (ctx.cage !== undefined && ctx.cage.getCurrentChaosMode() !== 'passthrough') {
        try {
          await ctx.cage.setChaosMode({ mode: 'passthrough' });
        } catch (resetError: unknown) {
          const detail = resetError instanceof Error ? resetError.message : String(resetError);
          writeScrubbedWarning(
            `Warning: failed resetting Cage chaos mode after "${plugin.id}": ${detail}`,
            ctx.auth,
          );
        }
      }
    }
  }
}
