import { stat } from 'node:fs/promises';
import type { CheckContext, CheckPlugin, CheckResult } from '../types/check.js';

export const sanityCheckPlugin: CheckPlugin = {
  id: 'config/workspace-sanity',
  name: 'Workspace Sanity Check',
  category: 'config',
  requiresServer: false,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    try {
      const stats = await stat(ctx.targetPath);
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

      if (!stats.isDirectory()) {
        return {
          id: 'config/workspace-sanity',
          passed: false,
          severity: 'high',
          summary: 'Target path exists but is not a directory.',
          evidence: `Resolved targetPath "${ctx.targetPath}" is not a directory.`,
          affectedTarget: ctx.targetPath,
          fixHint: 'Pass a valid project directory path to `crashbuddy run [path]`.',
          durationMs,
        };
      }

      return {
        id: 'config/workspace-sanity',
        passed: true,
        severity: 'info',
        summary: 'Target directory is accessible and CrashBuddy pipeline is operational.',
        evidence: `Verified readable directory at "${ctx.targetPath}" (isNextJs=${String(ctx.discovery.isNextJs)}, router=${ctx.discovery.routerType}).`,
        affectedTarget: ctx.targetPath,
        durationMs,
      };
    } catch (error: unknown) {
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      const detail = error instanceof Error ? error.message : String(error);
      return {
        id: 'config/workspace-sanity',
        passed: false,
        severity: 'high',
        summary: 'Target directory could not be accessed.',
        evidence: `Filesystem stat failed for "${ctx.targetPath}": ${detail}`,
        affectedTarget: ctx.targetPath,
        fixHint: 'Verify that the target repository path exists and has read permissions.',
        durationMs,
      };
    }
  },
};
