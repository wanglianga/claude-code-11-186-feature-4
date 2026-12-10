import { Pool, PoolClient, QueryResult } from 'pg';
import { SCHEMA_SQL, SEED_STAFF, LONG_BATCH_SEED, seedLockers, pinSha } from './schema';

export const DATABASE_URL =
  process.env.DATABASE_URL || 'postgres://ccdev:ccdev@127.0.0.1:5432/ccdev';

export const pool = new Pool({
  connectionString: DATABASE_URL,
  max: 12,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (err) => {
  // 空闲连接异常不应拖垮进程
  console.error('[db] idle client error', err.message);
});

export async function query(text: string, params: unknown[] = []): Promise<QueryResult> {
  return pool.query(text, params as any[]);
}

export async function withTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function migrate(): Promise<void> {
  await pool.query(SCHEMA_SQL);
}

export async function seed(): Promise<void> {
  const lockerCount = (await pool.query('SELECT count(*)::int AS n FROM locker')).rows[0].n;
  if (lockerCount === 0) {
    const lockers = seedLockers();
    for (const l of lockers) {
      await pool.query(
        'INSERT INTO locker(id, zone, size) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING',
        [l.id, l.zone, l.size],
      );
    }
    console.log(`[db] seeded ${lockers.length} lockers`);
  }
  const staffCount = (await pool.query('SELECT count(*)::int AS n FROM staff')).rows[0].n;
  if (staffCount === 0) {
    for (const s of SEED_STAFF) {
      await pool.query(
        'INSERT INTO staff(badge, name, role, pin_sha, shift) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (badge) DO NOTHING',
        [s.badge, s.name, s.role, pinSha(s.pin), s.shift],
      );
    }
    console.log(`[db] seeded ${SEED_STAFF.length} staff accounts`);
  }
  await seedLongBatch();
}

// 长件样本批次：9 件先入（乐谱架待实测分包，其余 8 件已就绪）；第 10 件灯具在办理中登记
async function seedLongBatch(): Promise<void> {
  const batchCount = (await pool.query('SELECT count(*)::int AS n FROM long_batch')).rows[0].n;
  if (batchCount > 0) return;
  const batchId = `LB-${todayStamp()}-01`;
  await pool.query(
    "INSERT INTO long_batch(id, title, paper_type) VALUES ($1,$2,'A4') ON CONFLICT (id) DO NOTHING",
    [batchId, LONG_BATCH_SEED.title],
  );
  let seq = 0;
  for (const it of LONG_BATCH_SEED.items) {
    seq += 1;
    const itemId = `LI-${String(seq).padStart(4, '0')}`;
    const ready = it.ready;
    await pool.query(
      `INSERT INTO long_item(id, batch_id, seq, name, declared_length_mm, measured_length_mm, measure_source,
         source_confirmed_by, source_confirmed_at, splittable, defer_acceptance, defer_note, link_code, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        itemId, batchId, seq, it.name, it.declaredMm,
        ready ? it.measuredMm ?? null : null,
        ready ? it.source ?? null : null,
        ready ? 'STAFF-001' : null,
        ready ? new Date() : null,
        it.splittable, it.defer ?? false, it.deferNote ?? '',
        it.linkCode, ready ? 'ready' : 'draft',
      ],
    );
    if (ready) {
      // 就绪样本：整件一包（不可拆），包长=实测长
      await pool.query(
        `INSERT INTO long_package(id, item_id, seq, length_mm, split_note) VALUES ($1,$2,1,$3,$4)`,
        [`LP-${itemId.slice(3)}-1`, itemId, it.measuredMm, '不可拆分，整件一包'],
      );
    }
  }
  // 显式 seq 种子不推进序列：对齐序列，避免后续登记的长件序号重复
  await pool.query("SELECT setval('long_item_seq', (SELECT COALESCE(MAX(seq),1) FROM long_item))");
  console.log(`[db] seeded long batch ${batchId} (${LONG_BATCH_SEED.items.length} items)`);
}

// 验收脚本在开班前调用：整库重建 + 种子。班次进行中绝不调用。
export async function resetAll(): Promise<void> {
  await pool.query('DROP SCHEMA public CASCADE');
  await pool.query('CREATE SCHEMA public');
  await pool.query(SCHEMA_SQL);
  await seed();
}

export function todayStamp(d = new Date()): string {
  // 按北京时间生成班次日期
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get('year')}${get('month')}${get('day')}`;
}
