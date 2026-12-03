import { describe, expect, it } from 'vitest';
import type { MarketSyncStatus } from '../../shared/types';
import { resolveMarketSyncActions } from '../../src/utils/marketSyncActions';

function status(overrides: Partial<MarketSyncStatus> = {}): MarketSyncStatus {
  return {
    state: 'idle',
    mode: null,
    total: 10,
    pending: 0,
    running: 0,
    success: 10,
    failed: 0,
    earliestMissingDate: null,
    latestTradeDate: '2026-12-01',
    incrementalTaskCount: 0,
    suspendedCount: 0,
    newlySuspendedCount: 0,
    resumedCount: 0,
    suspensionCoveredTaskCount: 0,
    suspensionCoveredEarliestDate: null,
    suspensionDataState: 'ok',
    suspensionDataUpdatedAt: null,
    currentTaskKey: null,
    currentStockCode: null,
    currentStockName: null,
    lastError: null,
    updatedAt: '2026-12-01T00:00:00.000Z',
    failedTasks: [],
    ...overrides,
  };
}

describe('行情库按钮与提示状态', () => {
  it('增量中断时：全量置灰，增量可继续', () => {
    const actions = resolveMarketSyncActions(
      status({ mode: 'incremental', pending: 5493, incrementalTaskCount: 5493 })
    );

    expect(actions.isInterruptedIncremental).toBe(true);
    expect(actions.hasUnfinishedFullBackfill).toBe(false);
    expect(actions.canStartFullBackfill).toBe(false);
    expect(actions.canRunIncremental).toBe(true);
    expect(actions.fullBackfillButtonLabel).toBe('开始全量回填');
    expect(actions.incrementalButtonLabel).toBe('继续增量更新');
    expect(actions.hint).toContain('上次增量未完成');
    expect(actions.hintKind).toBe('warning');
  });

  it('全量中断时：增量置灰，全量可继续', () => {
    const actions = resolveMarketSyncActions(
      status({ mode: 'full', pending: 100, incrementalTaskCount: 100 })
    );

    expect(actions.isInterruptedIncremental).toBe(false);
    expect(actions.hasUnfinishedFullBackfill).toBe(true);
    expect(actions.canStartFullBackfill).toBe(true);
    expect(actions.canRunIncremental).toBe(false);
    expect(actions.fullBackfillButtonLabel).toBe('继续全量回填');
    expect(actions.incrementalButtonLabel).toBe('增量更新');
    expect(actions.hint).toContain('全量回填尚未完成');
  });

  it('增量完成但 mode 残留时：全量按钮恢复，已是最新', () => {
    const actions = resolveMarketSyncActions(
      status({ mode: 'incremental', pending: 0, running: 0, incrementalTaskCount: 0 })
    );

    expect(actions.isInterruptedIncremental).toBe(false);
    expect(actions.canStartFullBackfill).toBe(true);
    expect(actions.fullBackfillButtonLabel).toBe('开始全量回填');
    expect(actions.isUpToDate).toBe(true);
    expect(actions.hint).toBe('已是最新，无需增量更新。');
    expect(actions.hintKind).toBe('success');
  });

  it('运行中：两个按钮都禁用，不显示误导提示', () => {
    const actions = resolveMarketSyncActions(
      status({
        state: 'running',
        mode: 'incremental',
        pending: 100,
        running: 1,
        incrementalTaskCount: 100,
      })
    );

    expect(actions.isInterruptedIncremental).toBe(false);
    expect(actions.hasUnfinishedFullBackfill).toBe(true);
    expect(actions.canStartFullBackfill).toBe(false);
    expect(actions.canRunIncremental).toBe(false);
    expect(actions.hint).toBeNull();
  });

  it('增量 pending 但已无真实缺口时仍允许继续以清理状态', () => {
    const actions = resolveMarketSyncActions(
      status({ mode: 'incremental', pending: 5, incrementalTaskCount: 0 })
    );

    expect(actions.isInterruptedIncremental).toBe(true);
    expect(actions.canStartFullBackfill).toBe(false);
    expect(actions.canRunIncremental).toBe(true);
    expect(actions.incrementalButtonLabel).toBe('继续增量更新');
  });
});
