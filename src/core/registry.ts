import type { CheckContext, CheckPlugin, CheckResult } from '../types/check.js';
import { redactAuthSecretsFromText } from './auth-config.js';
import { writeScrubbedWarning } from './warnings.js';

function formatThrownError(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? `${error.name}: ${error.message}`;
  }
  return `Non-Error value thrown: ${String(error)}`;
}

function createAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return new Error(
    typeof reason === 'string' && reason.trim() !== ''
      ? reason
      : 'CrashTest check execution aborted.',
  );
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

  public async runAll(ctx: CheckContext, signal?: AbortSignal): Promise<CheckResult[]> {
    const effectiveSignal = signal ?? ctx.signal;
    const results: CheckResult[] = [];
    for (const plugin of this.plugins.values()) {
      if (effectiveSignal?.aborted === true) {
        throw createAbortError(effectiveSignal);
      }
      const result = await this.executeIsolated(plugin, ctx, effectiveSignal);
      results.push(result);
    }
    return results;
  }

  private async executeIsolated(
    plugin: CheckPlugin,
    ctx: CheckContext,
    signal?: AbortSignal,
  ): Promise<CheckResult> {
    const startedAt = performance.now();
    try {
      return await plugin.run(ctx);
    } catch (error: unknown) {
      // A cancelled audit is not a crashed check: surface it as cancellation, never as a finding.
      if (signal?.aborted === true) {
        throw createAbortError(signal);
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
