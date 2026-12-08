/**
 * 形态相似性分析库 —— 公开入口
 *
 * 与 `shared/patterns` 同构：全部为纯函数、无 IO、不依赖 electron，
 * 渲染进程只从本文件 import，不直接引用子模块。
 */
export * from './similarity';
export * from './forwardReturn';
export * from './context';
