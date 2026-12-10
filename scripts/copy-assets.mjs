// 构建后端后拷贝运行期资产（打印卡中文字体）到 dist/server/assets
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(ROOT, 'server', 'assets');
const dst = path.join(ROOT, 'dist', 'server', 'assets');
if (fs.existsSync(src)) {
  fs.cpSync(src, dst, { recursive: true });
  console.log(`[build] assets copied: ${path.relative(ROOT, src)} -> ${path.relative(ROOT, dst)}`);
}
