/**
 * 形态相似性检索 worker 入口
 *
 * - 以只读连接打开行情库（WAL 下与主进程读写连接共存）
 * - 取消通过 `SharedArrayBuffer` 标志位（`Atomics.load`），不依赖主进程消息
 * - 进度 / 结果 / 错误全部经 `postMessage` 回传主进程
 *
 * 本文件不引用 electron；`tsc -p tsconfig.node.json` 会把它编译到
 * `dist-electron/electron/workers/analysisWorker.js`。
 */

import { parentPort, workerData } from 'worker_threads';
import { SqliteDatabase } from '../sqliteEngine';
import { getLastRunHits, runPatternSimilarity } from '../services/analysisService';
import type { PatternSimilarityRequest, PatternSimilarityResult } from '../../shared/types';

export interface AnalysisWorkerData {
  requestId: string;
  dbPath: string;
  request: PatternSimilarityRequest;
  /** Int32Array(1)：主进程 `Atomics.store(…, 1)` 表示取消 */
  cancelBuffer: SharedArrayBuffer;
}

export type AnalysisWorkerErrorKind = 'oom' | 'crash' | 'startup';

export interface AnalysisWorkerDoneMessage {
  type: 'done';
  requestId: string;
  result: PatternSimilarityResult;
  /** 全量命中（path 已在扫描时预计算），供主进程分页通道使用 */
  hits: PatternSimilarityResult['hits'];
}

export interface AnalysisWorkerErrorMessage {
  type: 'error';
  requestId: string;
  kind: AnalysisWorkerErrorKind;
  message: string;
}

const data = workerData as AnalysisWorkerData;
const port = parentPort;
if (!port) {
  throw new Error('analysisWorker 必须以 Worker 线程启动');
}

const cancelFlag = new Int32Array(data.cancelBuffer);
const db = new SqliteDatabase(data.dbPath, { readonly: true });

try {
  const result = runPatternSimilarity({
    db,
    request: data.request,
    shouldCancel: () => Atomics.load(cancelFlag, 0) === 1,
    onProgress: progress => port.postMessage({ type: 'progress', progress }),
  });
  const done: AnalysisWorkerDoneMessage = {
    type: 'done',
    requestId: data.requestId,
    result,
    hits: getLastRunHits() ?? result.hits,
  };
  port.postMessage(done);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const kind: AnalysisWorkerErrorKind = /heap out of memory|内存超限|OOM/i.test(message)
    ? 'oom'
    : 'crash';
  const payload: AnalysisWorkerErrorMessage = {
    type: 'error',
    requestId: data.requestId,
    kind,
    message,
  };
  port.postMessage(payload);
} finally {
  db.close();
}
