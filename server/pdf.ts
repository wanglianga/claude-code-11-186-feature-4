// 长件分包比对卡 PDF 生成：纸面毫米级精确（1pt = 25.4/72 mm，全程 mm→pt 换算）。
// 每包一页，内容不跨页；标准格/校准线为 1:1，比例示意图单独标注缩小比例。
// 内嵌文泉驿正黑子集（GB2312），每次生成按实际用字二次子集化，单份 PDF 仅数十 KB。

import fs from 'node:fs';
import path from 'node:path';
import { PDFDocument, rgb, type PDFPage, type PDFFont, type RGB } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';

export const PT_PER_MM = 72 / 25.4;
const mm = (v: number) => v * PT_PER_MM;

export const PAPER_TYPES = {
  A4: { widthMm: 210, heightMm: 297 },
  A5: { widthMm: 148, heightMm: 210 },
} as const;
export type PaperType = keyof typeof PAPER_TYPES;

export const MEASURE_SOURCE_LABEL: Record<string, string> = {
  standard_grid: '标准格比对',
  steel_tape: '钢卷尺',
  laser: '激光测距',
};

// ---------- 字体 ----------
const FONT_CANDIDATES = [
  path.resolve(__dirname, 'assets/fonts/cjk-sans.ttf'),               // dist/server/assets（构建拷贝）或 tsx 直跑 server/
  path.resolve(__dirname, '../../server/assets/fonts/cjk-sans.ttf'),  // dist/server → 仓库 server/assets
  path.resolve(process.cwd(), 'server/assets/fonts/cjk-sans.ttf'),
];
let fontBytesCache: Buffer | null = null;
function loadFontBytes(): Buffer {
  if (fontBytesCache) return fontBytesCache;
  for (const p of FONT_CANDIDATES) {
    if (fs.existsSync(p)) {
      fontBytesCache = fs.readFileSync(p);
      return fontBytesCache;
    }
  }
  throw new Error(`未找到打印卡中文字体（查找路径：${FONT_CANDIDATES.join(', ')}）`);
}

// 服务启动时预热字体缓存，避免首次确认打印承担字体读取/解析开销
export function warmupPdfFont(): void {
  loadFontBytes();
}

// ---------- Code39 条码（原物关联码可扫码查回同一原物） ----------
// 9 元素（条空相间，条起条止），1=宽 0=窄
const C39: Record<string, string> = {
  '1': '100010001', '2': '001010001', '3': '101010000', '4': '000110001', '5': '100110000',
  '6': '001110000', '7': '000011001', '8': '100011000', '9': '001011000', '0': '000111000',
  A: '100000101', B: '001000101', C: '101000100', D: '000100101', E: '100100100',
  F: '001100100', G: '000001101', H: '100001100', I: '001001100', J: '000101100',
  K: '100000011', L: '001000011', M: '101000010', N: '000100011', O: '100100010',
  P: '001100010', Q: '000000111', R: '100000110', S: '001000110', T: '000100110',
  U: '110000001', V: '011000001', W: '111000000', X: '010010001', Y: '110010000',
  Z: '011010000', '-': '010001001', '.': '110001000', ' ': '011001000', $: '010101000',
  '/': '010100010', '+': '010001010', '%': '000101010', '*': '010011000',
};

function drawCode39(page: PDFPage, code: string, xMm: number, yTopMm: number, heightMm: number, pageHeightMm: number) {
  const narrow = 0.32, wide = 0.95, gap = narrow;
  let x = xMm;
  const text = `*${code}*`;
  for (const ch of text) {
    const pat = C39[ch];
    if (!pat) throw new Error(`关联码含 Code39 不支持的字符: ${ch}`);
    for (let i = 0; i < 9; i++) {
      const w = pat[i] === '1' ? wide : narrow;
      if (i % 2 === 0) {
        page.drawRectangle({
          x: mm(x), y: mm(pageHeightMm - yTopMm - heightMm), width: mm(w), height: mm(heightMm),
          color: rgb(0.1, 0.15, 0.25),
        });
      }
      x += w;
    }
    x += gap;
  }
  return x - xMm; // 总宽 mm
}

// ---------- 卡片内容模型 ----------
export interface CardPackage {
  id: string;
  seq: number;
  lengthMm: number;
  splitNote: string;
}
export interface CardItem {
  id: string;
  name: string;
  declaredMm: number;
  measuredMm: number;
  sourceLabel: string;
  sourceConfirmedBy: string;   // 管理员（工号 姓名）
  defer: boolean;
  deferNote: string;
  linkCode: string;
  packages: CardPackage[];
}
export interface RenderInput {
  batchId: string;
  batchTitle: string;
  paperType: PaperType;
  versionNo: number;
  confirmedBy: string;         // 工号 姓名
  generatedAt: Date;
  items: CardItem[];
}
export interface RenderedPrint {
  bytes: Uint8Array;
  pageCount: number;
  pageWidthMm: number;
  pageHeightMm: number;
  manifest: {
    batchId: string;
    versionNo: number;
    paperType: PaperType;
    pageWidthMm: number;
    pageHeightMm: number;
    generatedAt: string;
    confirmedBy: string;
    pages: Array<{
      page: number;
      itemId: string;
      itemName: string;
      packageId: string;
      packageSeq: number;
      packageCount: number;
      packageLengthMm: number;
      measuredLengthMm: number;
      linkCode: string;
    }>;
  };
}

const INK = rgb(0.09, 0.15, 0.23);
const MUTED = rgb(0.39, 0.46, 0.55);
const ACCENT = rgb(0.11, 0.44, 0.88);
const GRID_LINE = rgb(0.62, 0.68, 0.75);
const GRID_BORDER = rgb(0.3, 0.36, 0.44);
const CALIB_RED = rgb(1, 0, 0); // 纯红校准线：验收脚本按 `1 0 0 RG` 精确解析
const BAR_FILL = rgb(0.87, 0.92, 0.99);
const BAR_EDGE = rgb(0.35, 0.55, 0.85);
const PKG_FILL = rgb(0.85, 0.96, 0.9);
const PKG_EDGE = rgb(0.1, 0.6, 0.38);

export async function renderPrintCards(input: RenderInput): Promise<RenderedPrint> {
  const paper = PAPER_TYPES[input.paperType];
  if (!paper) throw new Error(`未知纸型 ${input.paperType}`);
  const W = paper.widthMm, H = paper.heightMm;
  const margin = input.paperType === 'A4' ? 12 : 10;
  const usableW = W - margin * 2;

  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(loadFontBytes(), { subset: true });

  doc.setTitle(`长件分包比对卡 ${input.batchId} V${input.versionNo}`);
  doc.setSubject(`${input.batchTitle} · 第 ${input.versionNo} 版 · ${input.paperType}`);
  doc.setCreator('luggage-station 长件办理');
  doc.setProducer('pdf-lib');
  doc.setKeywords([input.batchId, `V${input.versionNo}`, ...input.items.map((i) => i.linkCode)]);
  doc.setCreationDate(input.generatedAt);

  const manifestPages: RenderedPrint['manifest']['pages'] = [];
  const totalPages = input.items.reduce((s, i) => s + i.packages.length, 0);
  let pageNo = 0;

  for (const item of input.items) {
    for (const pkg of item.packages) {
      pageNo += 1;
      const page = doc.addPage([mm(W), mm(H)]);
      drawCard(page, font, input, item, pkg, pageNo, totalPages, W, H, margin, usableW);
      manifestPages.push({
        page: pageNo,
        itemId: item.id,
        itemName: item.name,
        packageId: pkg.id,
        packageSeq: pkg.seq,
        packageCount: item.packages.length,
        packageLengthMm: pkg.lengthMm,
        measuredLengthMm: item.measuredMm,
        linkCode: item.linkCode,
      });
    }
  }

  const bytes = await doc.save();
  return {
    bytes,
    pageCount: totalPages,
    pageWidthMm: W,
    pageHeightMm: H,
    manifest: {
      batchId: input.batchId,
      versionNo: input.versionNo,
      paperType: input.paperType,
      pageWidthMm: W,
      pageHeightMm: H,
      generatedAt: input.generatedAt.toISOString(),
      confirmedBy: input.confirmedBy,
      pages: manifestPages,
    },
  };
}

function drawCard(
  page: PDFPage, font: PDFFont, input: RenderInput, item: CardItem, pkg: CardPackage,
  pageNo: number, totalPages: number, W: number, H: number, margin: number, usableW: number,
) {
  const isA4 = input.paperType === 'A4';
  const s = isA4 ? 1 : 0.82;  // 字号缩放
  const g = isA4 ? 1 : 0.78;  // 间距缩放（A5 更紧凑，保证内容不跨页）
  const text = (str: string, xMm: number, baselineTopMm: number, sizePt: number, color = INK) => {
    page.drawText(str, { x: mm(xMm), y: mm(H - baselineTopMm), size: sizePt, font, color });
  };
  const textW = (str: string, sizePt: number) => font.widthOfTextAtSize(str, sizePt) / PT_PER_MM;
  const hline = (x1: number, x2: number, yTop: number, thickness: number, color: RGB) => {
    page.drawLine({ start: { x: mm(x1), y: mm(H - yTop) }, end: { x: mm(x2), y: mm(H - yTop) }, thickness, color });
  };

  let y = margin; // 当前基线（距顶 mm）

  // ---------- 页眉 ----------
  text('长件分包比对卡', margin, y + 5.2 * s, 15 * s, INK);
  const meta1 = `批次 ${input.batchId}`;
  const meta2 = `版本 V${input.versionNo} · 纸型 ${input.paperType} · 第 ${pageNo}/${totalPages} 页`;
  text(meta1, W - margin - textW(meta1, 7.5 * s), y + 1.8 * s, 7.5 * s, MUTED);
  text(meta2, W - margin - textW(meta2, 7.5 * s), y + 6.6 * s, 7.5 * s, MUTED);
  y += 9.5 * s;
  hline(margin, W - margin, y, 0.5, GRID_BORDER);
  y += 4 * g;

  // ---------- 原物信息 ----------
  const boxTitle = 6.5 * s;
  text('原物信息', margin, y + boxTitle, boxTitle, MUTED);
  y += boxTitle + 2.2 * g;
  const kv = 8.8 * s;
  text(`物品名称：${item.name}`, margin, y + kv, kv, INK);
  text(`原物关联码：${item.linkCode}`, margin + usableW * 0.46, y + kv, kv, ACCENT);
  y += kv + 1.6 * g;
  text(`申报长度：${item.declaredMm} mm`, margin, y + kv, kv, INK);
  text(`实测长度：${item.measuredMm} mm`, margin + usableW * 0.46, y + kv, kv, INK);
  y += kv + 1.6 * g;
  text(`实测来源：${item.sourceLabel}`, margin, y + kv, kv, INK);
  text(`来源确认（管理员）：${item.sourceConfirmedBy}`, margin + usableW * 0.46, y + kv, kv, INK);
  y += kv + 1.6 * g;
  const acceptText = item.defer ? `验收方式：延后验收 — ${item.deferNote}` : '验收方式：即时验收';
  text(acceptText, margin, y + kv, kv, item.defer ? rgb(0.72, 0.42, 0.05) : INK);
  y += kv + 3.5 * g;

  // ---------- 本包信息 ----------
  text('本包信息', margin, y + boxTitle, boxTitle, MUTED);
  y += boxTitle + 2.2 * g;
  text(`第 ${pkg.seq}/${item.packages.length} 包 · 包长 ${pkg.lengthMm} mm`, margin, y + kv, kv, ACCENT);
  y += kv + 1.6 * g;
  text(`分包位置：${pkg.splitNote}`, margin, y + kv, kv, INK);
  y += kv + 3.5 * g;

  // ---------- 标准格（1:1） ----------
  const gridW = Math.floor(usableW / 10) * 10;
  const gridH = isA4 ? 50 : 36;
  const gridX = margin + (isA4 ? 4 : 3); // 左侧留竖尺刻度位置
  text('标准格（1:1，1 格 = 10mm）', margin, y + boxTitle, boxTitle, MUTED);
  y += boxTitle + 4.6 * g; // 顶部横尺刻度区

  // 顶部毫米尺：1mm 短刻 / 5mm 中刻 / 10mm 长刻 + 每 10mm 数字
  for (let x = 0; x <= gridW; x += 1) {
    const is10 = x % 10 === 0, is5 = x % 5 === 0;
    const len = is10 ? 2.6 : is5 ? 1.6 : 0.8;
    page.drawLine({
      start: { x: mm(gridX + x), y: mm(H - y) },
      end: { x: mm(gridX + x), y: mm(H - y + len) },
      thickness: is10 ? 0.4 : 0.2, color: GRID_BORDER,
    });
    if (is10) {
      const label = String(x);
      text(label, gridX + x - textW(label, 5 * s) / 2, y - 1.1, 5 * s, MUTED);
    }
  }
  // 左侧毫米尺
  for (let yy = 0; yy <= gridH; yy += 1) {
    const is10 = yy % 10 === 0, is5 = yy % 5 === 0;
    const len = is10 ? 2.6 : is5 ? 1.6 : 0.8;
    page.drawLine({
      start: { x: mm(gridX), y: mm(H - (y + yy)) },
      end: { x: mm(gridX - len), y: mm(H - (y + yy)) },
      thickness: is10 ? 0.4 : 0.2, color: GRID_BORDER,
    });
    if (is10 && yy > 0) {
      const label = String(yy);
      text(label, gridX - 3.4 - textW(label, 5 * s), y + yy + 1.4, 5 * s, MUTED);
    }
  }
  // 网格线（10mm）+ 外框
  for (let x = 10; x < gridW; x += 10) {
    page.drawLine({
      start: { x: mm(gridX + x), y: mm(H - y) }, end: { x: mm(gridX + x), y: mm(H - y - gridH) },
      thickness: 0.25, color: GRID_LINE,
    });
  }
  for (let yy = 10; yy < gridH; yy += 10) {
    page.drawLine({
      start: { x: mm(gridX), y: mm(H - y - yy) }, end: { x: mm(gridX + gridW), y: mm(H - y - yy) },
      thickness: 0.25, color: GRID_LINE,
    });
  }
  page.drawRectangle({
    x: mm(gridX), y: mm(H - y - gridH), width: mm(gridW), height: mm(gridH),
    borderColor: GRID_BORDER, borderWidth: 0.5, color: undefined,
  });
  // 校准线（纯红，验收按内容流解析）：横向 100mm；A4 另在网格右方放纵向 50mm，A5 放第二条横向 50mm
  const calibY = y + gridH + 3.2 * g;
  page.drawLine({ start: { x: mm(gridX), y: mm(H - calibY) }, end: { x: mm(gridX + 100), y: mm(H - calibY) }, thickness: 0.7, color: CALIB_RED });
  text('校准 100mm', gridX + 102, calibY + 1.6, 6.5 * s, CALIB_RED);
  let calibY2 = calibY;
  if (isA4) {
    const calibX = gridX + gridW + 2.6;
    page.drawLine({ start: { x: mm(calibX), y: mm(H - y) }, end: { x: mm(calibX), y: mm(H - y - 50) }, thickness: 0.7, color: CALIB_RED });
    text('校准 50mm', calibX - 9.5, y + gridH + 8.2, 6.5 * s, CALIB_RED);
  } else {
    calibY2 = calibY + 3.2;
    page.drawLine({ start: { x: mm(gridX), y: mm(H - calibY2) }, end: { x: mm(gridX + 50), y: mm(H - calibY2) }, thickness: 0.7, color: CALIB_RED });
    text('校准 50mm', gridX + 52, calibY2 + 1.6, 6.5 * s, CALIB_RED);
  }
  y = calibY2 + 3.2 * g;
  text('打印后请以直尺核对红色校准线（100mm / 50mm），纸面误差应 ≤1mm；网格与刻度为 1:1 实测比例。', margin, y + 5.4 * s, 5.4 * s, MUTED);
  y += 5.4 * s + 3 * g;

  // ---------- 比例示意（非 1:1） ----------
  const k = Math.max(1, Math.ceil(Math.max(item.measuredMm, pkg.lengthMm) / usableW));
  text(`比例示意（1:${k} 缩小，非实测刻度）`, margin, y + boxTitle, boxTitle, MUTED);
  y += boxTitle + 2.4 * g;
  const barH = isA4 ? 4 : 3.4;
  const itemW = item.measuredMm / k;
  page.drawRectangle({ x: mm(margin), y: mm(H - y - barH), width: mm(itemW), height: mm(barH), color: BAR_FILL, borderColor: BAR_EDGE, borderWidth: 0.5 });
  text(`整物 ${item.measuredMm}mm`, margin + itemW + 2.5, y + barH - 0.6, 6.5 * s, MUTED);
  y += barH + 2.2 * g;
  const pkgW = pkg.lengthMm / k;
  page.drawRectangle({ x: mm(margin), y: mm(H - y - barH), width: mm(pkgW), height: mm(barH), color: PKG_FILL, borderColor: PKG_EDGE, borderWidth: 0.5 });
  text(`本包 ${pkg.lengthMm}mm（第 ${pkg.seq}/${item.packages.length} 包）`, margin + pkgW + 2.5, y + barH - 0.6, 6.5 * s, MUTED);
  y += barH + 4 * g;

  // ---------- 关联码条码 ----------
  const bcH = isA4 ? 11 : 9;
  drawCode39(page, item.linkCode, margin, y, bcH, H);
  const bcNote = `原物关联码 ${item.linkCode} · 同一件原物的各分包同码，可凭码查回同一原物`;
  text(bcNote, margin + 62, y + bcH - 2.2, 6.8 * s, INK);
  y += bcH + 3.6 * g;

  // ---------- 页脚 ----------
  hline(margin, W - margin, y, 0.4, GRID_LINE);
  y += 2.6 * g;
  text('本卡仅用于现场比对，不能代替开柜或取物；开柜与取物请凭原回执在触屏办理。', margin, y + 6.2 * s, 6.2 * s, rgb(0.7, 0.18, 0.18));
  y += 6.2 * s + 1.8 * g;
  const stamp = `${input.generatedAt.getFullYear()}-${String(input.generatedAt.getMonth() + 1).padStart(2, '0')}-${String(input.generatedAt.getDate()).padStart(2, '0')} ${String(input.generatedAt.getHours()).padStart(2, '0')}:${String(input.generatedAt.getMinutes()).padStart(2, '0')}:${String(input.generatedAt.getSeconds()).padStart(2, '0')}`;
  text(`生成 ${stamp} · 确认人 ${input.confirmedBy} · ${input.batchId} V${input.versionNo} · 第 ${pageNo}/${totalPages} 页`, margin, y + 5.6 * s, 5.6 * s, MUTED);
  y += 5.6 * s;

  // 不跨页硬约束：内容必须落在纸面内（留 6mm 底边）
  if (y > H - 6) throw new Error(`LAYOUT_OVERFLOW: 内容超出纸面（y=${y.toFixed(1)}mm, H=${H}mm）`);
}
