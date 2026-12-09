import type { AreaScore, CoverageSummary } from '../core/score-summary.js';
import type { LaunchVerdictTier } from '../core/survival-score.js';
import { sanitizeSingleLineForTerminal } from '../core/terminal-text.js';
import type { CageTelemetrySummary } from '../types/cage.js';
import type { CheckResult, CheckSeverity } from '../types/check.js';
import { renderNotAvailable, renderThinBar } from './bars.js';
import { getSymbols, type Painter, type Symbols, type TerminalCapabilities } from './style.js';
import {
  padEndVisible,
  padStartVisible,
  truncateVisible,
  visibleWidth,
  wrapText,
} from './text-layout.js';
import type { ReportViewModel, SavedFileInfo } from './view-model.js';

const MARGIN = '  ';
const FINDING_NUMBER_WIDTH = 3;
const FINDING_SEVERITY_WIDTH = 9;
const FINDING_DETAIL_INDENT = ' '.repeat(
  MARGIN.length + FINDING_NUMBER_WIDTH + FINDING_SEVERITY_WIDTH,
);
const MAX_FIX_FIRST_FINDINGS = 5;
const MAX_FIX_HINT_LINES = 2;
const MAX_LISTED_SKIPPED_GROUPS = 3;

function colorByTier(tier: LaunchVerdictTier, painter: Painter): (text: string) => string {
  switch (tier) {
    case 'SHIP READY':
      return painter.green;
    case 'RISKY':
      return painter.yellow;
    case 'DO NOT SHIP':
      return painter.red;
  }
}

function colorByScore(score: number, painter: Painter): (text: string) => string {
  if (score >= 90) {
    return painter.green;
  }
  if (score >= 60) {
    return painter.yellow;
  }
  return painter.red;
}

function colorSeverity(severity: CheckSeverity, painter: Painter): string {
  switch (severity) {
    case 'critical':
    case 'high':
      return painter.red(severity);
    case 'medium':
    case 'low':
      return painter.yellow(severity);
    case 'info':
      return painter.dim(severity);
  }
}

function extractFirstSentence(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return '';
  }
  const match = /^(.*?[.!?])(?:\s+|$)/.exec(trimmed);
  return match?.[1] ?? trimmed;
}

function renderScoreSection(
  overall: number,
  verdict: LaunchVerdictTier,
  contentWidth: number,
  caps: TerminalCapabilities,
  painter: Painter,
): string[] {
  const clampedScore = Number.isFinite(overall)
    ? Math.max(0, Math.min(100, Math.round(overall)))
    : 0;
  const tierColor = colorByTier(verdict, painter);
  const scoreNumber = painter.bold(tierColor(String(clampedScore)));
  const scoreLine = `${MARGIN}${scoreNumber} ${painter.dim('/ 100')}   ${tierColor(verdict)}`;
  const barLine = `${MARGIN}${renderThinBar(clampedScore, contentWidth, caps, painter)}`;
  return [scoreLine, barLine];
}

function renderAreasSection(
  areas: readonly AreaScore[],
  caps: TerminalCapabilities,
  painter: Painter,
  ellipsis: string,
): string[] {
  if (areas.length === 0) {
    return [];
  }

  const sanitizedLabels = areas.map((area) => sanitizeSingleLineForTerminal(area.label).trim());
  const maxLabelWidth = sanitizedLabels.reduce(
    (max, label) => Math.max(max, visibleWidth(label)),
    11,
  );
  const labelColumnWidth = maxLabelWidth + 3;

  return areas.map((area, idx) => {
    const label = sanitizedLabels[idx] ?? '';
    const paddedLabel = padEndVisible(label, labelColumnWidth);

    let formattedScore: string;
    if (area.score === null) {
      formattedScore = padStartVisible(renderNotAvailable(painter), 3);
    } else {
      const clamped = Math.max(0, Math.min(100, Math.round(area.score)));
      const colored = colorByScore(clamped, painter)(String(clamped));
      formattedScore = padStartVisible(colored, 3);
    }

    const line = `${MARGIN}${paddedLabel}${formattedScore}`;
    return truncateVisible(line, caps.width, ellipsis);
  });
}

function formatCoverageText(coverage: CoverageSummary, symbols: Symbols): string {
  const base = `${coverage.ran} of ${coverage.total} checks ran`;
  if (coverage.skipped <= 0) {
    return base;
  }

  // Skip reasons are full sentences, so the short line names the skipped groups instead, such as
  // "(browser)". Each check's own reason stays available in the JSON report.
  let detail = '';
  const groups = new Set<string>();
  for (const item of coverage.skippedChecks) {
    const safeId = sanitizeSingleLineForTerminal(item.id).trim();
    const group = (safeId.split('/')[0] ?? '').trim();
    if (group.length > 0) {
      groups.add(group);
    }
  }
  if (groups.size > 0) {
    const listed = Array.from(groups).slice(0, MAX_LISTED_SKIPPED_GROUPS);
    const extra = groups.size - listed.length;
    const suffix = extra > 0 ? `, +${extra} more` : '';
    detail = ` (${listed.join(', ')}${suffix})`;
  }

  return `${base}  ${symbols.dot}  ${coverage.skipped} skipped${detail}`;
}

function renderCoverageSection(
  coverage: CoverageSummary,
  contentWidth: number,
  symbols: Symbols,
  painter: Painter,
): string[] {
  const text = formatCoverageText(coverage, symbols);
  if (visibleWidth(text) <= contentWidth) {
    return [`${MARGIN}${painter.dim(text)}`];
  }
  return wrapText(text, contentWidth).map((line) => `${MARGIN}${painter.dim(line)}`);
}

function renderFindingEntry(
  finding: CheckResult,
  index: number,
  caps: TerminalCapabilities,
  painter: Painter,
  ellipsis: string,
): string[] {
  const lines: string[] = [];
  const detailWidth = Math.max(16, caps.width - FINDING_DETAIL_INDENT.length);

  const numberCol = padEndVisible(String(index), FINDING_NUMBER_WIDTH);
  const severityCol = padEndVisible(
    colorSeverity(finding.severity, painter),
    FINDING_SEVERITY_WIDTH,
  );
  const prefix = `${MARGIN}${numberCol}${severityCol}`;

  const rawTitle = sanitizeSingleLineForTerminal(finding.summary).trim();
  const titleText =
    rawTitle.length > 0 ? rawTitle : sanitizeSingleLineForTerminal(finding.id).trim();
  const wrappedTitle = wrapText(titleText, detailWidth);

  if (wrappedTitle.length === 0) {
    lines.push(truncateVisible(prefix.trimEnd(), caps.width, ellipsis));
  } else {
    const firstLine = wrappedTitle[0] ?? '';
    lines.push(truncateVisible(`${prefix}${firstLine}`, caps.width, ellipsis));
    for (let i = 1; i < wrappedTitle.length; i += 1) {
      const cont = wrappedTitle[i];
      if (cont !== undefined) {
        lines.push(`${FINDING_DETAIL_INDENT}${cont}`);
      }
    }
  }

  if (finding.affectedTarget !== undefined) {
    const safeTarget = sanitizeSingleLineForTerminal(finding.affectedTarget).trim();
    if (safeTarget.length > 0) {
      const truncatedTarget = truncateVisible(safeTarget, detailWidth, ellipsis);
      lines.push(`${FINDING_DETAIL_INDENT}${painter.dim(truncatedTarget)}`);
    }
  }

  if (finding.fixHint !== undefined) {
    const safeHint = sanitizeSingleLineForTerminal(finding.fixHint).trim();
    const firstSentence = extractFirstSentence(safeHint);
    if (firstSentence.length > 0) {
      const wrappedHint = wrapText(firstSentence, detailWidth);
      if (wrappedHint.length <= MAX_FIX_HINT_LINES) {
        for (const hintLine of wrappedHint) {
          lines.push(`${FINDING_DETAIL_INDENT}${painter.dim(hintLine)}`);
        }
      } else {
        const line0 = wrappedHint[0] ?? '';
        const remaining = wrappedHint.slice(1).join(' ');
        const line1 = truncateVisible(remaining, detailWidth, ellipsis);
        lines.push(`${FINDING_DETAIL_INDENT}${painter.dim(line0)}`);
        lines.push(`${FINDING_DETAIL_INDENT}${painter.dim(line1)}`);
      }
    }
  }

  return lines;
}

function renderFindingsSection(
  findings: readonly CheckResult[],
  skippedCount: number,
  contentWidth: number,
  caps: TerminalCapabilities,
  painter: Painter,
  ellipsis: string,
): string[] {
  if (findings.length === 0) {
    const lines = [`${MARGIN}No issues found.`];
    if (skippedCount > 0) {
      const note = 'Skipped checks were not tested, so a clean score is not a guarantee.';
      for (const line of wrapText(note, contentWidth)) {
        lines.push(`${MARGIN}${painter.dim(line)}`);
      }
    }
    return lines;
  }

  const lines: string[] = [`${MARGIN}${painter.bold('Fix first')}`, ''];
  const shown = findings.slice(0, MAX_FIX_FIRST_FINDINGS);

  for (let i = 0; i < shown.length; i += 1) {
    const finding = shown[i];
    if (finding === undefined) {
      continue;
    }
    if (i > 0) {
      lines.push('');
    }
    lines.push(...renderFindingEntry(finding, i + 1, caps, painter, ellipsis));
  }

  if (findings.length > MAX_FIX_FIRST_FINDINGS) {
    const remaining = findings.length - MAX_FIX_FIRST_FINDINGS;
    const moreText = `+ ${remaining} more in the full report (--dossier fixes.md)`;
    lines.push('');
    for (const line of wrapText(moreText, contentWidth)) {
      lines.push(`${MARGIN}${painter.dim(line)}`);
    }
  }

  return lines;
}

const MAX_TECHNICAL_EVIDENCE_LINES = 6;

function pushLabelled(
  lines: string[],
  label: string,
  text: string,
  detailWidth: number,
  painter: Painter,
): void {
  const labelText = `${label} `;
  const bodyWidth = Math.max(10, detailWidth - labelText.length);
  const wrapped = wrapText(text, bodyWidth);
  wrapped.forEach((part, index) => {
    const lead = index === 0 ? labelText : ' '.repeat(labelText.length);
    lines.push(`${FINDING_DETAIL_INDENT}${painter.dim(`${lead}${part}`)}`);
  });
}

function renderTechnicalFinding(
  finding: CheckResult,
  index: number,
  caps: TerminalCapabilities,
  painter: Painter,
  ellipsis: string,
): string[] {
  const lines: string[] = [];
  const detailWidth = Math.max(16, caps.width - FINDING_DETAIL_INDENT.length);
  const numberCol = padEndVisible(String(index), FINDING_NUMBER_WIDTH);
  const severityCol = padEndVisible(
    colorSeverity(finding.severity, painter),
    FINDING_SEVERITY_WIDTH,
  );
  const safeId = sanitizeSingleLineForTerminal(finding.id).trim();
  lines.push(
    truncateVisible(
      `${MARGIN}${numberCol}${severityCol}${painter.bold(safeId)}`,
      caps.width,
      ellipsis,
    ),
  );

  for (const part of wrapText(sanitizeSingleLineForTerminal(finding.summary).trim(), detailWidth)) {
    lines.push(`${FINDING_DETAIL_INDENT}${part}`);
  }

  if (finding.affectedTarget !== undefined) {
    const target = sanitizeSingleLineForTerminal(finding.affectedTarget).trim();
    if (target.length > 0) {
      pushLabelled(lines, 'where   ', target, detailWidth, painter);
    }
  }

  const evidenceLines = finding.evidence
    .split(/\r?\n/)
    .map((line) => sanitizeSingleLineForTerminal(line).trim())
    .filter((line) => line.length > 0);
  evidenceLines.slice(0, MAX_TECHNICAL_EVIDENCE_LINES).forEach((line, lineIndex) => {
    pushLabelled(lines, lineIndex === 0 ? 'evidence' : '        ', line, detailWidth, painter);
  });
  if (evidenceLines.length > MAX_TECHNICAL_EVIDENCE_LINES) {
    const rest = evidenceLines.length - MAX_TECHNICAL_EVIDENCE_LINES;
    pushLabelled(
      lines,
      '        ',
      `+ ${rest} more line(s) in --json or --dossier`,
      detailWidth,
      painter,
    );
  }

  if (finding.fixHint !== undefined) {
    const hint = sanitizeSingleLineForTerminal(finding.fixHint).trim();
    if (hint.length > 0) {
      pushLabelled(lines, 'fix     ', hint, detailWidth, painter);
    }
  }
  return lines;
}

function renderTechnicalFindingsSection(
  findings: readonly CheckResult[],
  caps: TerminalCapabilities,
  painter: Painter,
  ellipsis: string,
): string[] {
  if (findings.length === 0) {
    return [`${MARGIN}No issues found.`];
  }
  const lines: string[] = [`${MARGIN}${painter.bold(`Findings (${String(findings.length)})`)}`, ''];
  findings.forEach((finding, i) => {
    if (i > 0) {
      lines.push('');
    }
    lines.push(...renderTechnicalFinding(finding, i + 1, caps, painter, ellipsis));
  });
  return lines;
}

function renderSkippedDetailsSection(
  coverage: CoverageSummary,
  caps: TerminalCapabilities,
  painter: Painter,
  ellipsis: string,
): string[] {
  if (coverage.skippedChecks.length === 0) {
    return [];
  }
  const lines: string[] = [`${MARGIN}${painter.bold('Not tested')}`, ''];
  for (const item of coverage.skippedChecks) {
    const id = sanitizeSingleLineForTerminal(item.id).trim();
    const reason = sanitizeSingleLineForTerminal(item.reason)
      .trim()
      .replace(/^Skipped:\s*/i, '');
    lines.push(
      truncateVisible(
        `${MARGIN}${padEndVisible(id, 36)}${painter.dim(reason)}`,
        caps.width,
        ellipsis,
      ),
    );
  }
  return lines;
}

function renderCageSection(
  telemetry: CageTelemetrySummary,
  contentWidth: number,
  symbols: Symbols,
  painter: Painter,
  ellipsis: string,
): string[] {
  const heap = `${telemetry.peakHeapMb.toFixed(1)} MB / ${Math.round(telemetry.memoryLimitMb)} MB`;
  const lag = `${telemetry.maxEventLoopP99Ms.toFixed(1)} ms`;
  const text = `Cage  peak heap ${heap}  ${symbols.dot}  event loop p99 ${lag}`;
  return [`${MARGIN}${painter.dim(truncateVisible(text, contentWidth, ellipsis))}`];
}

function renderSavedFilesSection(
  savedFiles: readonly SavedFileInfo[],
  contentWidth: number,
  painter: Painter,
  ellipsis: string,
): string[] {
  const sanitized = savedFiles.map((file) => ({
    label: sanitizeSingleLineForTerminal(file.label).trim(),
    path: sanitizeSingleLineForTerminal(file.path).trim(),
  }));

  const maxLabelWidth = sanitized.reduce((max, item) => Math.max(max, visibleWidth(item.label)), 0);

  return sanitized.map((item) => {
    const paddedLabel = padEndVisible(item.label, maxLabelWidth);
    const line = `Saved  ${paddedLabel}  ${item.path}`;
    return `${MARGIN}${painter.dim(truncateVisible(line, contentWidth, ellipsis))}`;
  });
}

export function renderReport(
  model: ReportViewModel,
  caps: TerminalCapabilities,
  painter: Painter,
): string {
  const symbols = getSymbols(caps);
  const ellipsis = caps.unicode ? '…' : '...';
  const contentWidth = Math.max(10, caps.width - MARGIN.length);

  const sections: string[][] = [];

  sections.push(
    renderScoreSection(model.summary.overall, model.summary.verdict, contentWidth, caps, painter),
  );

  const areasLines = renderAreasSection(model.summary.areas, caps, painter, ellipsis);
  if (areasLines.length > 0) {
    sections.push(areasLines);
  }

  sections.push(renderCoverageSection(model.summary.coverage, contentWidth, symbols, painter));

  if (model.style === 'technical') {
    sections.push(renderTechnicalFindingsSection(model.summary.findings, caps, painter, ellipsis));
    const skippedLines = renderSkippedDetailsSection(
      model.summary.coverage,
      caps,
      painter,
      ellipsis,
    );
    if (skippedLines.length > 0) {
      sections.push(skippedLines);
    }
  } else {
    sections.push(
      renderFindingsSection(
        model.summary.findings,
        model.summary.coverage.skipped,
        contentWidth,
        caps,
        painter,
        ellipsis,
      ),
    );
  }

  if (model.cageTelemetry !== undefined && model.cageTelemetry.sampleCount > 0) {
    sections.push(renderCageSection(model.cageTelemetry, contentWidth, symbols, painter, ellipsis));
  }

  if (model.savedFiles.length > 0) {
    sections.push(renderSavedFilesSection(model.savedFiles, contentWidth, painter, ellipsis));
  }

  return `${sections.map((section) => section.join('\n')).join('\n\n')}\n`;
}
