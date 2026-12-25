import React, { useEffect, useMemo, useState } from 'react';
import { I18nText } from '../i18n';
import { ModDir } from '../types';
import { vscode } from '../vscode';

interface Props {
  t: I18nText;
  modDirs: ModDir[];
}

type ReviewStatus = 'idle' | 'queued' | 'running' | 'clean' | 'issues' | 'error';
type ReviewScope = 'mod';

interface ReviewTarget {
  targetId: string;
  targetPath: string;
  outputPath: string;
  label: string;
  scope: ReviewScope;
}

interface ReviewState extends ReviewTarget {
  status: ReviewStatus;
  issueCount?: number;
}

const REVIEW_OUTPUT_DIRECTORY = '.mcdev/reviews';
const REVIEW_PROJECT_URL = 'https://github.com/GitHub-Zero123/mcdk-assistant';

const createReportName = (dirPath: string, index: number) => {
  const normalizedPath = dirPath.trim().replace(/[\\/]+$/, '');
  const folderName = normalizedPath && normalizedPath !== '.'
    ? normalizedPath.split(/[\\/]/).pop()
    : 'workspace';
  const safeName = (folderName || `mod-${index + 1}`)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/[. ]+$/g, '') || `mod-${index + 1}`;
  return `${String(index + 1).padStart(2, '0')}-${safeName}.md`;
};

export const CodeReviewBlock: React.FC<Props> = ({ t, modDirs }) => {
  const [reviewStates, setReviewStates] = useState<Record<string, ReviewState>>({});
  const [reviewLauncherOpen, setReviewLauncherOpen] = useState(false);
  const [selectedReviewTarget, setSelectedReviewTarget] = useState<string | null>(null);

  const availableReviewTargets: ReviewTarget[] = useMemo(
    () =>
      modDirs.map((dir, index) => ({
        targetId: `mod:${index}:${dir.path}`,
        targetPath: dir.path,
        outputPath: `${REVIEW_OUTPUT_DIRECTORY}/${createReportName(dir.path, index)}`,
        label: (() => {
          const normalizedPath = dir.path.trim().replace(/[\\/]+$/, '');
          return normalizedPath && normalizedPath !== '.'
            ? normalizedPath.split(/[\\/]/).pop() || normalizedPath
            : './';
        })(),
        scope: 'mod' as const,
      })),
    [modDirs],
  );

  // 自动保持选中有效目标（默认自动选中第一个模组目录）
  useEffect(() => {
    if (availableReviewTargets.length === 0) {
      setSelectedReviewTarget(null);
      return;
    }
    if (
      !selectedReviewTarget ||
      !availableReviewTargets.some((item) => item.targetId === selectedReviewTarget)
    ) {
      setSelectedReviewTarget(availableReviewTargets[0].targetId);
    }
  }, [availableReviewTargets, selectedReviewTarget]);

  useEffect(() => {
    const validIds = new Set(availableReviewTargets.map((item) => item.targetId));
    setReviewStates((prev) => {
      let changed = false;
      const next: Record<string, ReviewState> = {};
      for (const [key, val] of Object.entries(prev)) {
        if (validIds.has(key)) {
          next[key] = val;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [availableReviewTargets]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const message = event.data;
      const validStatuses: ReviewStatus[] = [
        'idle', 'queued', 'running', 'clean', 'issues', 'error',
      ];
      if (
        message?.type !== 'codeReviewStatus' ||
        typeof message.targetId !== 'string' ||
        !validStatuses.includes(message.status)
      ) {
        return;
      }

      setReviewStates((current) => {
        const existing = current[message.targetId];
        if (!existing) {
          return current;
        }
        return {
          ...current,
          [message.targetId]: {
            ...existing,
            status: message.status,
            issueCount: typeof message.issueCount === 'number'
              ? message.issueCount
              : undefined,
            outputPath: typeof message.outputPath === 'string'
              ? message.outputPath
              : existing.outputPath,
          },
        };
      });
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, []);

  const selectedTarget = availableReviewTargets.find(
    ({ targetId }) => targetId === selectedReviewTarget,
  ) ?? availableReviewTargets[0];

  const selectedState = selectedTarget ? reviewStates[selectedTarget.targetId] : undefined;
  const selectedActive = selectedState?.status === 'queued' || selectedState?.status === 'running';

  const anyReviewActive = Object.values(reviewStates).some(
    ({ status }) => status === 'queued' || status === 'running',
  );

  const getReviewLabel = (state: ReviewState) => {
    switch (state.status) {
      case 'queued': return t.reviewQueued;
      case 'running': return t.reviewRunning;
      case 'clean': return t.reviewClean;
      case 'issues': return `${state.issueCount ?? 0} ${t.reviewIssues}`;
      case 'error': return t.reviewFailed;
      default: return t.reviewIdle;
    }
  };

  const getReviewIcon = (status: ReviewStatus) => {
    switch (status) {
      case 'queued': return 'codicon-clock';
      case 'running': return 'codicon-loading';
      case 'clean': return 'codicon-pass';
      case 'issues': return 'codicon-warning';
      case 'error': return 'codicon-error';
      default: return 'codicon-circle-outline';
    }
  };

  const startReview = (target: ReviewTarget) => {
    setReviewStates((current) => ({
      ...current,
      [target.targetId]: { ...target, status: 'queued' },
    }));
    vscode.postMessage({
      type: 'runCodeReview',
      ...target,
      outputDirectory: REVIEW_OUTPUT_DIRECTORY,
    });
  };

  return (
    <>
      <button
        type="button"
        className={`btn-secondary cluster-action-btn${reviewLauncherOpen ? ' is-open' : ''}`}
        disabled={modDirs.length === 0}
        aria-expanded={reviewLauncherOpen}
        onClick={() => setReviewLauncherOpen((current) => !current)}
        title={t.codeReview}
      >
        <span className={`codicon ${anyReviewActive ? 'codicon-loading codicon-modifier-spin' : 'codicon-search-fuzzy'}`}></span>
        <span>{anyReviewActive ? t.reviewRunning : t.codeReview}</span>
      </button>

      {reviewLauncherOpen && (
        <div className="review-launcher cluster-review-launcher">
          <div className="review-launcher-header">
            <span>{t.selectReviewTarget}</span>
            <button
              type="button"
              className="btn-icon"
              onClick={() => setReviewLauncherOpen(false)}
              title={t.clear}
            >
              <span className="codicon codicon-close" aria-hidden="true"></span>
            </button>
          </div>
          <div className="review-target-list" role="radiogroup" aria-label={t.selectReviewTarget}>
            {availableReviewTargets.map((target) => {
              const isSelected = selectedTarget?.targetId === target.targetId;
              const state = reviewStates[target.targetId];
              const canOpenReport = state?.status === 'clean' || state?.status === 'issues';
              return (
                <div
                  key={target.targetId}
                  className={`review-target-option${isSelected ? ' selected' : ''}`}
                  role="radio"
                  tabIndex={0}
                  aria-checked={isSelected}
                  onClick={() => setSelectedReviewTarget(target.targetId)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedReviewTarget(target.targetId);
                    }
                  }}
                >
                  <span className="codicon codicon-symbol-folder" aria-hidden="true"></span>
                  <span className="review-target-copy">
                    <strong>{target.label}</strong>
                    <small>{target.targetPath}</small>
                  </span>
                  {state && (
                    <button
                      type="button"
                      className={`mod-review-status review-report-status ${state.status}`}
                      disabled={!canOpenReport}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (canOpenReport) {
                          vscode.postMessage({
                            type: 'openReviewReport',
                            path: state.outputPath,
                          });
                        }
                      }}
                      title={canOpenReport ? t.openReviewReport : getReviewLabel(state)}
                    >
                      <span className={`codicon ${getReviewIcon(state.status)}`}></span>
                      <span>{getReviewLabel(state)}</span>
                    </button>
                  )}
                  <span className="review-target-radio" aria-hidden="true"></span>
                </div>
              );
            })}
          </div>
          <div className="review-launcher-footer">
            <span className="review-output-preview">
              <span className="codicon codicon-file" aria-hidden="true"></span>
              <code>{selectedState?.outputPath ?? selectedTarget?.outputPath ?? `${REVIEW_OUTPUT_DIRECTORY}/`}</code>
            </span>
            <button
              type="button"
              className="btn-primary"
              disabled={!selectedTarget || selectedActive || anyReviewActive}
              onClick={() => selectedTarget && startReview(selectedTarget)}
            >
              <span
                className={`codicon ${
                  selectedActive ? 'codicon-loading codicon-modifier-spin' : 'codicon-play'
                }`}
                aria-hidden="true"
              ></span>
              {selectedActive ? t.reviewRunning : t.runReview}
            </button>
          </div>
          <div className="review-source-footer">
            <span className="codicon codicon-github-inverted" aria-hidden="true"></span>
            <span>
              {t.staticReviewBasedOn}{' '}
              <button
                type="button"
                className="review-source-link"
                onClick={() => vscode.postMessage({
                  type: 'openExternal',
                  url: REVIEW_PROJECT_URL,
                })}
              >
                mcdk-assistant
              </button>
              {' '}{t.reviewRulesMayChange}
            </span>
          </div>
        </div>
      )}
    </>
  );
};
