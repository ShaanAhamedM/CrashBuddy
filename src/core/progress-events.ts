import type { CheckResult } from '../types/check.js';

/** Big steps of an audit that the live screen shows as a checklist. */
export type AuditStageId = 'discovery' | 'server' | 'checks' | 'cleanup';

export type AuditStageStatus = 'start' | 'done' | 'skipped' | 'failed';

/**
 * Structured progress of a running audit, for live terminal screens and other front ends.
 * Results carried here have already had auth secrets scrubbed, so they are safe to print.
 */
export type AuditProgressEvent =
  | {
      readonly type: 'stage';
      readonly stage: AuditStageId;
      readonly status: AuditStageStatus;
      /** Short one-line note such as the server URL or the reason a stage was skipped. */
      readonly detail?: string;
    }
  | {
      readonly type: 'check-start';
      readonly id: string;
      readonly name: string;
      /** 1-based position of this check in the run. */
      readonly index: number;
      readonly total: number;
    }
  | {
      readonly type: 'check-done';
      readonly result: CheckResult;
      readonly index: number;
      readonly total: number;
    };

export type AuditProgressListener = (event: AuditProgressEvent) => void;
