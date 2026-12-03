import type { MarketSyncStatus } from '../../shared/types';

/** 行情库页面按钮/提示的派生状态 */
export interface MarketSyncActions {
  /** 上次增量未完成，可按增量入口继续 */
  isInterruptedIncremental: boolean;
  /** 存在未完成的全量回填任务 */
  hasUnfinishedFullBackfill: boolean;
  /** 已追平最新交易日 */
  isUpToDate: boolean;
  canRunIncremental: boolean;
  canStartFullBackfill: boolean;
  incrementalButtonLabel: '继续增量更新' | '增量更新';
  fullBackfillButtonLabel: '继续全量回填' | '开始全量回填';
  hint: string | null;
  hintKind: 'success' | 'warning' | null;
}

/**
 * 把同步状态收敛为按钮与提示。
 *
 * 关键点：`sync_mode` 在增量完成后仍保留为 `incremental`，
 * 因此“中断的增量”必须同时满足 `pending > 0`，不能只看 mode。
 */
export function resolveMarketSyncActions(
  status: MarketSyncStatus | null,
  busy = false
): MarketSyncActions {
  const mode = status?.mode ?? null;
  const pending = status?.pending ?? 0;
  const running = status?.running ?? 0;
  const latestTradeDate = status?.latestTradeDate ?? null;
  const incrementalTaskCount = status?.incrementalTaskCount ?? 0;
  const isRunning = status?.state === 'running';

  const isInterruptedIncremental =
    mode === 'incremental' && !isRunning && pending > 0;
  const hasUnfinishedFullBackfill =
    (pending > 0 || running > 0) && !isInterruptedIncremental;
  const isUpToDate =
    !busy &&
    !isRunning &&
    latestTradeDate !== null &&
    !isInterruptedIncremental &&
    !hasUnfinishedFullBackfill &&
    incrementalTaskCount === 0;

  const canRunIncremental =
    !busy &&
    !isRunning &&
    latestTradeDate !== null &&
    (incrementalTaskCount > 0 || isInterruptedIncremental) &&
    !hasUnfinishedFullBackfill;

  const canStartFullBackfill = !busy && !isRunning && !isInterruptedIncremental;

  let hint: string | null = null;
  let hintKind: MarketSyncActions['hintKind'] = null;
  if (isUpToDate) {
    hint = '已是最新，无需增量更新。';
    hintKind = 'success';
  } else if (isInterruptedIncremental) {
    hint = '上次增量未完成，可继续增量更新。';
    hintKind = 'warning';
  } else if (hasUnfinishedFullBackfill && !isRunning) {
    hint = '全量回填尚未完成，完成前不可执行增量更新。';
    hintKind = 'warning';
  }

  return {
    isInterruptedIncremental,
    hasUnfinishedFullBackfill,
    isUpToDate,
    canRunIncremental,
    canStartFullBackfill,
    incrementalButtonLabel: isInterruptedIncremental ? '继续增量更新' : '增量更新',
    fullBackfillButtonLabel:
      mode === 'full' && pending > 0 ? '继续全量回填' : '开始全量回填',
    hint,
    hintKind,
  };
}
