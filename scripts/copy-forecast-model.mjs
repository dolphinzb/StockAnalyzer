/**
 * 构建期把预测模型产物复制到编译输出下
 * - shared/analysis/model/*.json → dist-electron/shared/analysis/model/
 *
 * 原因：tsc 只产出 .js/.d.ts，不会复制 .json；而 analysisWorker 按编译产物相对路径
 * 读取模型文件，打包白名单已包含 dist-electron 下的全部文件，会一并带进 asar。
 * 与 scripts/copy-migrations.mjs 同型。
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const sourceDir = join(projectRoot, 'shared', 'analysis', 'model');
const targetDir = join(projectRoot, 'dist-electron', 'shared', 'analysis', 'model');

if (!existsSync(sourceDir)) {
  console.error(`[copy-forecast-model] 模型目录不存在: ${sourceDir}`);
  process.exit(1);
}

const jsonFiles = readdirSync(sourceDir).filter(name => name.endsWith('.json'));
if (jsonFiles.length === 0) {
  console.error(`[copy-forecast-model] 模型目录中没有 .json 产物: ${sourceDir}`);
  process.exit(1);
}

rmSync(targetDir, { recursive: true, force: true });
mkdirSync(dirname(targetDir), { recursive: true });
cpSync(sourceDir, targetDir, { recursive: true });
console.log(`[copy-forecast-model] ${sourceDir} → ${targetDir} (${jsonFiles.length} 个模型文件)`);
