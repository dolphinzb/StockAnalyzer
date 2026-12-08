/**
 * 形态相似性检索的 worker 运行时（主进程侧）
 *
 * - 每次检索新建一个 worker，结束后 terminate，不常驻（单飞）
 * - 取消：写 `SharedArrayBuffer` 标志位（毫秒级生效），5 s 未结束则强制终止
 * - 5 s 兜底：有上一次已完成结果则返回并标注"可能不是本次请求"，否则报可读错误
 * - 进度直接转发给渲染进程；错误按 oom / crash / startup 分类
 */

import { Worker } from 'worker_threads';
import path from 'path';
import type {
  PatternSimilarityProgress,
  PatternSimilarityRequest,
  PatternSimilarityResult,
  SimilarityHit,
} from '../../shared/types';
import type { AnalysisWorkerErrorKind } from '../workers/analysisWorker';

/** worker 堆上限（MB）；压力实测后如需调整只改这里 */
const WORKER_HEAP_LIMIT_MB = 1536;
/** 取消后等待执行体自行结束的宽限期 */
const CANCEL_GRACE_MS = 5000;

export interface AnalysisRunOptions {
  dbPath: string;
  request: PatternSimilarityRequest;
  onProgress?: (progress: PatternSimilarityProgress) => void;
}

export interface AnalysisRunOutcome {
  result: PatternSimilarityResult;
  /** 全量命中（path 已预计算），供主进程分页通道登记 */
  hits: SimilarityHit[];
}

interface ActiveRun {
  requestId: string;
  worker: Worker;
  cancelBuffer: SharedArrayBuffer;
  /** 取消宽限期超时后置位：exit 事件据此区分"取消超时"与"意外退出" */
  cancelTimedOut?: boolean;
}

let active: ActiveRun | null = null;
/** 最近一次成功完成的结果：取消超时兜底、以及重复取消的幂等判断 */
let lastCompleted: { requestId: string; result: PatternSimilarityResult; hits: SimilarityHit[] } | null =
  null;

export function getLastCompletedAnalysis(): {
  requestId: string;
  result: PatternSimilarityResult;
  hits: SimilarityHit[];
} | null {
  return lastCompleted;
}

/** 当前是否有检索在运行 */
export function hasActiveAnalysisRun(): boolean {
  return active !== null;
}

function describeWorkerError(kind: AnalysisWorkerErrorKind, message: string): string {
  if (kind === 'oom') {
    return `检索进程内存超限（${WORKER_HEAP_LIMIT_MB} MB），请提高相似度门槛或缩小检索范围后重试`;
  }
  if (kind === 'startup') {
    return `检索进程启动失败: ${message}`;
  }
  return `检索进程执行失败: ${message}`;
}

function spawnWorker(options: AnalysisRunOptions, requestId: string, cancelBuffer: SharedArrayBuffer): Worker {
  // 编译产物为 dist-electron/electron/services/analysisRuntime.js，
  // worker 在同级目录的 workers/ 下
  const workerPath = path.join(__dirname, '..', 'workers', 'analysisWorker.js');
  return new Worker(workerPath, {
    workerData: {
      requestId,
      dbPath: options.dbPath,
      request: options.request,
      cancelBuffer,
    },
    resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_LIMIT_MB },
  });
}

/**
 * 在 worker 中执行一次检索
 *
 * @throws 执行失败 / 启动失败 / 取消超时且无可返回结果时，抛可读错误
 */
export function runPatternSimilarityInWorker(options: AnalysisRunOptions): Promise<AnalysisRunOutcome> {
  // 单飞：新请求到达时终止旧执行体（旧 Promise 以可读错误结束，页面按 requestId 丢弃）
  if (active) {
    const stale = active;
    active = null;
    void stale.worker.terminate();
  }

  const requestId =
    options.request.requestId && options.request.requestId.trim() !== ''
      ? options.request.requestId
      : `ps-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const request: PatternSimilarityRequest = { ...options.request, requestId };

  const cancelBuffer = new SharedArrayBuffer(4);
  const worker = spawnWorker(options, requestId, cancelBuffer);
  const run = { requestId, worker, cancelBuffer };
  active = run;

  return new Promise<AnalysisRunOutcome>((resolve, reject) => {
    let settled = false;
    let cancelGraceTimer: NodeJS.Timeout | null = null;

    const finish = (action: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (cancelGraceTimer) {
        clearTimeout(cancelGraceTimer);
        cancelGraceTimer = null;
      }
      if (active && active.worker === worker) {
        active = null;
      }
      void worker.terminate();
      action();
    };

    worker.on('message', (message: {
      type: string;
      requestId?: string;
      progress?: PatternSimilarityProgress;
      result?: PatternSimilarityResult;
      hits?: SimilarityHit[];
      kind?: AnalysisWorkerErrorKind;
      message?: string;
    }) => {
      if (message.type === 'progress' && message.progress) {
        options.onProgress?.(message.progress);
        return;
      }
      if (message.type === 'done' && message.requestId === requestId && message.result) {
        lastCompleted = {
          requestId,
          result: message.result,
          hits: message.hits ?? message.result.hits,
        };
        finish(() => resolve({ result: message.result!, hits: lastCompleted!.hits }));
        return;
      }
      if (message.type === 'error' && message.requestId === requestId) {
        finish(() =>
          reject(new Error(describeWorkerError(message.kind ?? 'crash', message.message ?? '未知错误')))
        );
      }
    });

    worker.on('error', error => {
      finish(() => reject(new Error(`检索进程异常退出: ${error.message}`)));
    });

    worker.on('exit', code => {
      if (settled) {
        return;
      }
      const timedOut = active?.cancelTimedOut === true;
      if (timedOut && lastCompleted) {
        // 兜底策略：返回上一次已完成结果并明确标注"可能不是本次请求"
        const cached = lastCompleted;
        finish(() =>
          resolve({
            result: {
              ...cached.result,
              diagnostics: { ...cached.result.diagnostics, truncated: true },
              warnings: [
                ...cached.result.warnings,
                '本次检索取消超时被强制终止，以下展示的是上一次已完成的结果，可能不是本次请求',
              ],
            },
            hits: cached.hits,
          })
        );
        return;
      }
      finish(() =>
        reject(
          new Error(
            timedOut
              ? '取消超时，检索已被强制终止且没有可返回的历史结果'
              : `检索进程意外退出（code ${code}）`
          )
        )
      );
    });
  });
}

/**
 * 取消当前检索
 *
 * @returns 'signalled' 已写入标志位；'none' 当前没有匹配的检索在运行
 */
export function cancelPatternSimilarityInWorker(requestId: string): 'signalled' | 'none' {
  if (!active || active.requestId !== requestId) {
    return 'none';
  }
  Atomics.store(new Int32Array(active.cancelBuffer), 0, 1);

  // 兜底：5 s 内没等到 done（可能是单条长 SQL 或执行体挂死）则强制终止
  const staleWorker = active.worker;
  const graceTimer = setTimeout(() => {
    if (!active || active.worker !== staleWorker) {
      return;
    }
    active.cancelTimedOut = true;
    staleWorker.terminate();
  }, CANCEL_GRACE_MS);
  graceTimer.unref();

  return 'signalled';
}
