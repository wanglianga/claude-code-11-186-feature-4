// 长件办理领域逻辑：实测 → 管理员确认实测来源 → 分包 → 确认打印（生成不可变纸稿版本）。
// 本模块只读写长件自有表，绝不触碰柜格/设备指令：打印成品不能代替开柜或取物。

import { createHash, randomInt } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Pool, PoolClient } from 'pg';
import { withTx } from './db';
import { httpError, newId } from './domain';
import { MEASURE_SOURCE_LABEL, renderPrintCards, PAPER_TYPES, type PaperType, type CardItem } from './pdf';

export interface LongConfig { printDir: string }
let config: LongConfig = { printDir: path.resolve(process.cwd(), 'data/prints') };
export function initLong(c: Partial<LongConfig>) {
  config = { ...config, ...c };
  fs.mkdirSync(config.printDir, { recursive: true });
}

// ---------- DTO ----------
export const longBatchDTO = (r: any) => ({
  id: r.id, title: r.title, paperType: r.paper_type, status: r.status, createdAt: r.created_at,
});
export const longPackageDTO = (r: any) => ({
  id: r.id, itemId: r.item_id, seq: r.seq, lengthMm: r.length_mm, splitNote: r.split_note, createdAt: r.created_at,
});
export const longItemDTO = (r: any, packages: any[] = []) => ({
  id: r.id, batchId: r.batch_id, seq: r.seq, name: r.name,
  declaredLengthMm: r.declared_length_mm, measuredLengthMm: r.measured_length_mm ?? null,
  measureSource: r.measure_source ?? null,
  measureSourceLabel: r.measure_source ? MEASURE_SOURCE_LABEL[r.measure_source] ?? r.measure_source : null,
  sourceConfirmedBy: r.source_confirmed_by ?? null, sourceConfirmedAt: r.source_confirmed_at ?? null,
  splittable: r.splittable, deferAcceptance: r.defer_acceptance, deferNote: r.defer_note,
  linkCode: r.link_code, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at,
  packages: packages.map(longPackageDTO),
});
export const longVersionDTO = (r: any) => ({
  id: r.id, batchId: r.batch_id, versionNo: r.version_no, paperType: r.paper_type,
  pageCount: r.page_count, pageWidthMm: Number(r.page_width_mm), pageHeightMm: Number(r.page_height_mm),
  itemCount: r.item_count, packageCount: r.package_count, sha256: r.sha256, elapsedMs: r.elapsed_ms,
  confirmedBy: r.confirmed_by, createdAt: r.created_at,
});

const MAX_BATCH_ITEMS = 10;
const MAX_PACKAGES_PER_ITEM = 6;
const MAX_PACKAGE_MM = 3000;

function linkCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉易混淆字符
  let s = '';
  for (let i = 0; i < 6; i++) s += alphabet[randomInt(0, alphabet.length)];
  return `LG-${s}`;
}

async function currentBatch(q: Pool | PoolClient): Promise<any> {
  const r = await q.query("SELECT * FROM long_batch ORDER BY created_at DESC, id DESC LIMIT 1");
  if (r.rowCount === 0) throw httpError(409, 'LONG_BATCH_MISSING', '当前没有长件批次');
  return r.rows[0];
}

async function refreshItemStatus(client: any, itemId: string): Promise<void> {
  await client.query(
    `UPDATE long_item SET status = CASE
         WHEN status = 'printed' THEN 'printed'
         WHEN measured_length_mm IS NOT NULL AND measure_source IS NOT NULL
              AND source_confirmed_by IS NOT NULL
              AND EXISTS (SELECT 1 FROM long_package p WHERE p.item_id = long_item.id)
           THEN 'ready'
         WHEN measured_length_mm IS NOT NULL THEN 'measured'
         ELSE 'draft'
       END,
       updated_at = now()
     WHERE id = $1`,
    [itemId],
  );
}

export async function getLongState(pool: Pool) {
  const batch = await currentBatch(pool);
  const items = (await pool.query('SELECT * FROM long_item WHERE batch_id=$1 ORDER BY seq', [batch.id])).rows;
  const pkgs = (await pool.query(
    'SELECT * FROM long_package WHERE item_id = ANY($1) ORDER BY item_id, seq',
    [items.map((i: any) => i.id)],
  )).rows;
  const versions = (await pool.query(
    'SELECT * FROM long_print_version WHERE batch_id=$1 ORDER BY version_no', [batch.id],
  )).rows;
  const byItem = new Map<string, any[]>();
  for (const p of pkgs) {
    if (!byItem.has(p.item_id)) byItem.set(p.item_id, []);
    byItem.get(p.item_id)!.push(p);
  }
  return {
    batch: longBatchDTO(batch),
    items: items.map((i: any) => longItemDTO(i, byItem.get(i.id) ?? [])),
    versions: versions.map(longVersionDTO),
    maxItems: MAX_BATCH_ITEMS,
  };
}

// 现场登记新长件（如第 10 件灯具）
export async function addLongItem(
  pool: Pool,
  p: { name: string; declaredLengthMm: number; splittable: boolean },
) {
  const name = String(p.name ?? '').trim().slice(0, 20);
  if (!name) throw httpError(400, 'LONG_NAME_REQUIRED', '请填写物品名称');
  const declared = Math.round(Number(p.declaredLengthMm));
  if (!Number.isInteger(declared) || declared < 1 || declared > MAX_PACKAGE_MM) {
    throw httpError(400, 'LONG_DECLARED_INVALID', `申报长度须为 1–${MAX_PACKAGE_MM}mm 的整数`);
  }
  return withTx(async (client) => {
    const batch = await currentBatch(client);
    const cnt = (await client.query('SELECT count(*)::int AS n FROM long_item WHERE batch_id=$1', [batch.id])).rows[0].n;
    if (cnt >= MAX_BATCH_ITEMS) throw httpError(409, 'LONG_BATCH_FULL', `本批次最多 ${MAX_BATCH_ITEMS} 件`);
    let code = linkCode();
    for (let i = 0; i < 8; i++) {
      const dup = await client.query('SELECT 1 FROM long_item WHERE link_code=$1', [code]);
      if (dup.rowCount === 0) break;
      code = linkCode();
    }
    const id = newId('LI');
    const r = await client.query(
      `INSERT INTO long_item(id, batch_id, name, declared_length_mm, splittable, link_code)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [id, batch.id, name, declared, p.splittable !== false, code],
    );
    return { item: longItemDTO(r.rows[0], []) };
  });
}

// 录入实测：长度 + 来源；不可拆件自动落「整件一包」
export async function measureLongItem(
  pool: Pool,
  itemId: string,
  p: { measuredLengthMm: number; source: string; operator: string },
) {
  const measured = Math.round(Number(p.measuredLengthMm));
  if (!Number.isInteger(measured) || measured < 1 || measured > MAX_PACKAGE_MM) {
    throw httpError(400, 'LONG_MEASURE_INVALID', `实测长度须为 1–${MAX_PACKAGE_MM}mm 的整数`);
  }
  if (!MEASURE_SOURCE_LABEL[p.source]) throw httpError(400, 'LONG_SOURCE_INVALID', '实测来源非法');
  return withTx(async (client) => {
    const r = await client.query('SELECT * FROM long_item WHERE id=$1 FOR UPDATE', [itemId]);
    if (r.rowCount === 0) throw httpError(404, 'LONG_ITEM_NOT_FOUND', '长件不存在');
    const item = r.rows[0];
    if (item.status === 'printed') throw httpError(409, 'LONG_ITEM_PRINTED', '该长件已确认打印，不能再改实测');
    await client.query(
      `UPDATE long_item SET measured_length_mm=$1, measure_source=$2,
         source_confirmed_by=NULL, source_confirmed_at=NULL, updated_at=now()
       WHERE id=$3`,
      [measured, p.source, itemId],
    );
    if (!item.splittable) {
      // 不可拆：整件一包，随实测自动更新
      await client.query('DELETE FROM long_package WHERE item_id=$1', [itemId]);
      await client.query(
        'INSERT INTO long_package(id, item_id, seq, length_mm, split_note) VALUES ($1,$2,1,$3,$4)',
        [newId('LP'), itemId, measured, '不可拆分，整件一包'],
      );
    }
    await refreshItemStatus(client, itemId);
    return { item: await fetchItem(client, itemId) };
  });
}

// 管理员确认实测来源（值班站员以工号确认）
export async function confirmLongSource(pool: Pool, itemId: string, staff: { badge: string; name: string }) {
  return withTx(async (client) => {
    const r = await client.query('SELECT * FROM long_item WHERE id=$1 FOR UPDATE', [itemId]);
    if (r.rowCount === 0) throw httpError(404, 'LONG_ITEM_NOT_FOUND', '长件不存在');
    const item = r.rows[0];
    if (item.status === 'printed') throw httpError(409, 'LONG_ITEM_PRINTED', '该长件已确认打印');
    if (item.measured_length_mm == null || !item.measure_source) {
      throw httpError(409, 'LONG_NOT_MEASURED', '请先录入实测长度与来源');
    }
    await client.query(
      'UPDATE long_item SET source_confirmed_by=$1, source_confirmed_at=now(), updated_at=now() WHERE id=$2',
      [`${staff.badge} ${staff.name}`, itemId],
    );
    await refreshItemStatus(client, itemId);
    return { item: await fetchItem(client, itemId) };
  });
}

// 定义分包：长度与分包位置说明；可拆件 1..N 包
export async function setLongPackages(
  pool: Pool,
  itemId: string,
  packages: Array<{ lengthMm: number; splitNote: string }>,
) {
  if (!Array.isArray(packages) || packages.length < 1 || packages.length > MAX_PACKAGES_PER_ITEM) {
    throw httpError(400, 'LONG_PACKAGES_INVALID', `分包数量须为 1–${MAX_PACKAGES_PER_ITEM}`);
  }
  const norm = packages.map((p, i) => {
    const lengthMm = Math.round(Number(p.lengthMm));
    if (!Number.isInteger(lengthMm) || lengthMm < 1 || lengthMm > MAX_PACKAGE_MM) {
      throw httpError(400, 'LONG_PACKAGE_LENGTH_INVALID', `第 ${i + 1} 包长度须为 1–${MAX_PACKAGE_MM}mm`);
    }
    const splitNote = String(p.splitNote ?? '').trim().slice(0, 60);
    if (!splitNote) throw httpError(400, 'LONG_SPLIT_NOTE_REQUIRED', `第 ${i + 1} 包请填写分包位置说明`);
    return { lengthMm, splitNote };
  });
  return withTx(async (client) => {
    const r = await client.query('SELECT * FROM long_item WHERE id=$1 FOR UPDATE', [itemId]);
    if (r.rowCount === 0) throw httpError(404, 'LONG_ITEM_NOT_FOUND', '长件不存在');
    const item = r.rows[0];
    if (item.status === 'printed') throw httpError(409, 'LONG_ITEM_PRINTED', '该长件已确认打印');
    if (!item.splittable && norm.length !== 1) throw httpError(409, 'LONG_NOT_SPLITTABLE', '该长件不可拆分，只能整件一包');
    await client.query('DELETE FROM long_package WHERE item_id=$1', [itemId]);
    let seq = 0;
    for (const p of norm) {
      seq += 1;
      await client.query(
        'INSERT INTO long_package(id, item_id, seq, length_mm, split_note) VALUES ($1,$2,$3,$4,$5)',
        [newId('LP'), itemId, seq, p.lengthMm, p.splitNote],
      );
    }
    await refreshItemStatus(client, itemId);
    return { item: await fetchItem(client, itemId) };
  });
}

// 延后验收设置
export async function setLongDefer(pool: Pool, itemId: string, p: { defer: boolean; note: string }) {
  return withTx(async (client) => {
    const r = await client.query('SELECT * FROM long_item WHERE id=$1 FOR UPDATE', [itemId]);
    if (r.rowCount === 0) throw httpError(404, 'LONG_ITEM_NOT_FOUND', '长件不存在');
    if (r.rows[0].status === 'printed') throw httpError(409, 'LONG_ITEM_PRINTED', '该长件已确认打印');
    const note = String(p.note ?? '').trim().slice(0, 60);
    if (p.defer && !note) throw httpError(400, 'LONG_DEFER_NOTE_REQUIRED', '延后验收请填写说明');
    await client.query(
      'UPDATE long_item SET defer_acceptance=$1, defer_note=$2, updated_at=now() WHERE id=$3',
      [!!p.defer, p.defer ? note : '', itemId],
    );
    return { item: await fetchItem(client, itemId) };
  });
}

export async function setBatchPaperType(pool: Pool, paperType: string) {
  if (!(paperType in PAPER_TYPES)) throw httpError(400, 'LONG_PAPER_INVALID', '纸型仅支持 A4 / A5');
  const batch = await currentBatch(pool);
  await pool.query('UPDATE long_batch SET paper_type=$1 WHERE id=$2', [paperType, batch.id]);
  return { batch: longBatchDTO((await pool.query('SELECT * FROM long_batch WHERE id=$1', [batch.id])).rows[0]) };
}

// 确认打印：所选就绪长件 → 一份不可变纸稿版本（PDF 落盘 + 版本落表）
export async function confirmLongPrint(
  pool: Pool,
  p: { itemIds: string[]; staff: { badge: string; name: string } },
) {
  if (!Array.isArray(p.itemIds) || p.itemIds.length === 0) throw httpError(400, 'LONG_SELECT_REQUIRED', '请先勾选要确认打印的长件');
  const t0 = performance.now();
  const result = await withTx(async (client) => {
    const batch = await currentBatch(client);
    const items: any[] = [];
    for (const id of p.itemIds) {
      const r = await client.query('SELECT * FROM long_item WHERE id=$1 AND batch_id=$2 FOR UPDATE', [id, batch.id]);
      if (r.rowCount === 0) throw httpError(404, 'LONG_ITEM_NOT_FOUND', `长件 ${id} 不在本批次`);
      items.push(r.rows[0]);
    }
    items.sort((a, b) => a.seq - b.seq);
    const notReady = items.filter((i) => i.status !== 'ready');
    if (notReady.length > 0) {
      const names = notReady.map((i) => i.name).join('、');
      const printed = notReady.filter((i) => i.status === 'printed');
      if (printed.length > 0) throw httpError(409, 'LONG_ALREADY_PRINTED', `已打印过：${printed.map((i) => i.name).join('、')}`);
      throw httpError(409, 'LONG_NOT_READY', `尚未就绪（需实测+管理员确认来源+分包）：${names}`);
    }
    const cardItems: CardItem[] = [];
    for (const item of items) {
      const pkgs = (await client.query('SELECT * FROM long_package WHERE item_id=$1 ORDER BY seq', [item.id])).rows;
      cardItems.push({
        id: item.id,
        name: item.name,
        declaredMm: item.declared_length_mm,
        measuredMm: item.measured_length_mm,
        sourceLabel: MEASURE_SOURCE_LABEL[item.measure_source] ?? item.measure_source,
        sourceConfirmedBy: item.source_confirmed_by,
        defer: item.defer_acceptance,
        deferNote: item.defer_note,
        linkCode: item.link_code,
        packages: pkgs.map((p2: any) => ({ id: p2.id, seq: p2.seq, lengthMm: p2.length_mm, splitNote: p2.split_note })),
      });
    }
    const versionNo = ((await client.query(
      'SELECT COALESCE(MAX(version_no),0) AS v FROM long_print_version WHERE batch_id=$1', [batch.id],
    )).rows[0].v as number) + 1;
    const versionId = newId('PV');
    const rendered = await renderPrintCards({
      batchId: batch.id,
      batchTitle: batch.title,
      paperType: batch.paper_type as PaperType,
      versionNo,
      confirmedBy: `${p.staff.badge} ${p.staff.name}`,
      generatedAt: new Date(),
      items: cardItems,
    });
    const bytes = Buffer.from(rendered.bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const fileName = `${versionId}.pdf`;
    fs.writeFileSync(path.join(config.printDir, fileName), bytes);
    const elapsedMs = Math.round(performance.now() - t0);
    await client.query(
      `INSERT INTO long_print_version(id, batch_id, version_no, paper_type, page_count, page_width_mm, page_height_mm,
         item_count, package_count, file_path, sha256, elapsed_ms, manifest, confirmed_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        versionId, batch.id, versionNo, batch.paper_type, rendered.pageCount,
        rendered.pageWidthMm, rendered.pageHeightMm, items.length,
        cardItems.reduce((s, i) => s + i.packages.length, 0),
        fileName, sha256, elapsedMs, JSON.stringify(rendered.manifest), `${p.staff.badge} ${p.staff.name}`,
      ],
    );
    await client.query(
      "UPDATE long_item SET status='printed', updated_at=now() WHERE id = ANY($1)",
      [items.map((i) => i.id)],
    );
    const v = (await client.query('SELECT * FROM long_print_version WHERE id=$1', [versionId])).rows[0];
    return { version: longVersionDTO(v), manifest: rendered.manifest };
  });
  return result;
}

export async function listLongVersions(pool: Pool) {
  const batch = await currentBatch(pool);
  const r = await pool.query('SELECT * FROM long_print_version WHERE batch_id=$1 ORDER BY version_no', [batch.id]);
  return r.rows.map(longVersionDTO);
}

export async function getLongVersion(pool: Pool, versionId: string) {
  const r = await pool.query('SELECT * FROM long_print_version WHERE id=$1', [versionId]);
  if (r.rowCount === 0) throw httpError(404, 'PRINT_NOT_FOUND', '纸稿版本不存在');
  const row = r.rows[0];
  return { ...longVersionDTO(row), manifest: row.manifest, fileName: path.basename(row.file_path) };
}

export function longVersionFileAbsPath(fileName: string): string {
  // 仅允许 PRINT_DIR 内的裸文件名，防目录穿越
  const base = path.basename(fileName);
  const abs = path.resolve(config.printDir, base);
  if (!abs.startsWith(path.resolve(config.printDir) + path.sep)) throw httpError(400, 'BAD_PATH', '非法文件路径');
  return abs;
}

async function fetchItem(client: any, itemId: string) {
  const item = (await client.query('SELECT * FROM long_item WHERE id=$1', [itemId])).rows[0];
  const pkgs = (await client.query('SELECT * FROM long_package WHERE item_id=$1 ORDER BY seq', [itemId])).rows;
  return longItemDTO(item, pkgs);
}
