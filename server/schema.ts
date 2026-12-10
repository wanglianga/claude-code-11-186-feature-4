// 数据库结构与种子数据。所有状态以 PostgreSQL 为事实来源；
// 设备指令/回执/物品流水全部落表，保证晚到回执可按原指令归属、两类办理记录可核对。

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS staff (
  badge      TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  role       TEXT NOT NULL DEFAULT 'station_agent',
  pin_sha    TEXT NOT NULL,
  shift      TEXT NOT NULL DEFAULT 'day',
  active     BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS locker (
  id                 TEXT PRIMARY KEY,          -- 柜格编号，如 A-01
  zone               TEXT NOT NULL,
  size               TEXT NOT NULL CHECK (size IN ('S','M','L')),
  status             TEXT NOT NULL DEFAULT 'free'
                     CHECK (status IN ('free','occupied','maintenance')),
  door_state         TEXT NOT NULL DEFAULT 'closed' CHECK (door_state IN ('open','closed')),
  lock_state         TEXT NOT NULL DEFAULT 'locked' CHECK (lock_state IN ('locked','unlocked')),
  item_count         INTEGER NOT NULL DEFAULT 0 CHECK (item_count >= 0),
  current_session_id TEXT,
  version            INTEGER NOT NULL DEFAULT 0,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_locker_status ON locker(status);

CREATE SEQUENCE IF NOT EXISTS session_seq START 1;

CREATE TABLE IF NOT EXISTS session (
  id                  TEXT PRIMARY KEY,         -- 办理单号 LS-YYYYMMDD-####
  seq                 INTEGER NOT NULL DEFAULT nextval('session_seq'),
  touch_id            TEXT NOT NULL,            -- 发起办理的触屏终端
  channel             TEXT NOT NULL DEFAULT 'touch',
  locker_id           TEXT NOT NULL REFERENCES locker(id),
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','completed')),
  receipt_code        TEXT UNIQUE,              -- 原回执码；无回执时为 NULL（走待核）
  receipt_state       TEXT NOT NULL DEFAULT 'none' CHECK (receipt_state IN ('none','issued')),
  item_count          INTEGER NOT NULL DEFAULT 0,
  visit_count         INTEGER NOT NULL DEFAULT 1,
  resume_count        INTEGER NOT NULL DEFAULT 0,
  first_recovered_at  TIMESTAMPTZ,
  client_request_id   TEXT UNIQUE,
  note                TEXT NOT NULL DEFAULT '',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at        TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_session_status ON session(status);
CREATE INDEX IF NOT EXISTS idx_session_touch  ON session(touch_id);
CREATE INDEX IF NOT EXISTS idx_session_locker ON session(locker_id);

CREATE TABLE IF NOT EXISTS device_command (
  id                TEXT PRIMARY KEY,            -- 指令 id（UUID）
  client_request_id TEXT NOT NULL UNIQUE,       -- 客户端幂等键
  session_id        TEXT NOT NULL REFERENCES session(id),
  locker_id         TEXT NOT NULL REFERENCES locker(id),
  seq               INTEGER NOT NULL,            -- 同一办理单内单调递增
  stage             TEXT NOT NULL,              -- deposit_open/deposit_lock/mid_open/mid_lock/release_open/release_lock
  kind              TEXT NOT NULL CHECK (kind IN ('OPEN','LOCK')),
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','confirmed','rejected')),
  result            JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_cmd_session  ON device_command(session_id);
CREATE INDEX IF NOT EXISTS idx_cmd_pending  ON device_command(status) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_cmd_locker   ON device_command(locker_id);

CREATE TABLE IF NOT EXISTS receipt (
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES session(id),
  command_id TEXT REFERENCES device_command(id),
  code       TEXT NOT NULL UNIQUE,              -- 回执/取件码
  kind       TEXT NOT NULL DEFAULT 'deposit' CHECK (kind IN ('deposit')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_receipt_session ON receipt(session_id);

CREATE TABLE IF NOT EXISTS item_ledger (
  id          BIGSERIAL PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES session(id),
  seq         INTEGER NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('deposit','retrieve_one','add','retrieve_all')),
  item_name   TEXT NOT NULL,
  qty         INTEGER NOT NULL CHECK (qty > 0),
  qty_after   INTEGER NOT NULL CHECK (qty_after >= 0),
  operator    TEXT NOT NULL DEFAULT 'customer',
  command_id  TEXT REFERENCES device_command(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ledger_session ON item_ledger(session_id);

CREATE TABLE IF NOT EXISTS verification_request (
  id           TEXT PRIMARY KEY,                -- VR-xxxx
  session_id   TEXT NOT NULL REFERENCES session(id),
  touch_id     TEXT NOT NULL,
  locker_id    TEXT NOT NULL REFERENCES locker(id),
  hint         TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending','approved','rejected')),
  handled_by   TEXT,
  handled_note TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  handled_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_verify_status ON verification_request(status);

-- 前台工位资源租约：触屏离开/办理结束即释放，未结束办理仍可被找回
CREATE TABLE IF NOT EXISTS desk_lease (
  touch_id       TEXT PRIMARY KEY,
  session_id     TEXT,
  acquired_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_at    TIMESTAMPTZ,
  release_reason TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS desk_event (
  id         BIGSERIAL PRIMARY KEY,
  touch_id   TEXT NOT NULL,
  session_id TEXT,
  event      TEXT NOT NULL CHECK (event IN ('acquire','release')),
  reason     TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS staff_token (
  token      TEXT PRIMARY KEY,
  badge      TEXT NOT NULL REFERENCES staff(badge),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '12 hours'
);

-- 设备通道全部入站事件审计：晚到/重复回执的归属判定依据
CREATE TABLE IF NOT EXISTS device_event_log (
  id         BIGSERIAL PRIMARY KEY,
  event_id   TEXT NOT NULL,
  command_id TEXT,
  session_id TEXT,
  locker_id  TEXT,
  stage      TEXT,
  outcome    TEXT NOT NULL,   -- applied | idempotent | late_ignored | unknown_command | rejected_items_remain
  detail     TEXT NOT NULL DEFAULT '',
  payload    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_eventlog_cmd ON device_event_log(command_id);

-- ---------- 长件办理（实测 / 分包 / 纸稿回查） ----------
-- 长件批次：一批最多 10 件；纸型为批次级设置，每次确认打印各自落版留档
CREATE TABLE IF NOT EXISTS long_batch (
  id          TEXT PRIMARY KEY,          -- LB-YYYYMMDD-##
  title       TEXT NOT NULL,
  paper_type  TEXT NOT NULL DEFAULT 'A4' CHECK (paper_type IN ('A4','A5')),
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE SEQUENCE IF NOT EXISTS long_item_seq START 1;

-- 长件原物：一件原物对应唯一原物关联码；分包后各包凭关联码查回同一原物
CREATE TABLE IF NOT EXISTS long_item (
  id                  TEXT PRIMARY KEY,  -- LI-xxxx
  batch_id            TEXT NOT NULL REFERENCES long_batch(id),
  seq                 INTEGER NOT NULL DEFAULT nextval('long_item_seq'),
  name                TEXT NOT NULL,
  declared_length_mm  INTEGER NOT NULL CHECK (declared_length_mm > 0),
  measured_length_mm  INTEGER CHECK (measured_length_mm > 0),
  measure_source      TEXT CHECK (measure_source IN ('standard_grid','steel_tape','laser')),
  source_confirmed_by TEXT,               -- 管理员（值班站员）工号
  source_confirmed_at TIMESTAMPTZ,
  splittable          BOOLEAN NOT NULL DEFAULT true,
  defer_acceptance    BOOLEAN NOT NULL DEFAULT false,   -- 延后验收
  defer_note          TEXT NOT NULL DEFAULT '',
  link_code           TEXT NOT NULL UNIQUE,             -- 原物关联码（Code39 可扫）
  status              TEXT NOT NULL DEFAULT 'draft'
                      CHECK (status IN ('draft','measured','ready','printed')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_long_item_batch ON long_item(batch_id);

-- 分包：一件原物 1..N 包；split_note 说明分包位置
CREATE TABLE IF NOT EXISTS long_package (
  id         TEXT PRIMARY KEY,           -- LP-xxxx
  item_id    TEXT NOT NULL REFERENCES long_item(id),
  seq        INTEGER NOT NULL,
  length_mm  INTEGER NOT NULL CHECK (length_mm > 0),
  split_note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(item_id, seq)
);

-- 纸稿版本：每次确认打印生成一份不可变 PDF（旧版本永远可重开）
CREATE TABLE IF NOT EXISTS long_print_version (
  id             TEXT PRIMARY KEY,       -- PV-xxxx
  batch_id       TEXT NOT NULL REFERENCES long_batch(id),
  version_no     INTEGER NOT NULL,
  paper_type     TEXT NOT NULL,
  page_count     INTEGER NOT NULL CHECK (page_count > 0),
  page_width_mm  NUMERIC(8,3) NOT NULL,
  page_height_mm NUMERIC(8,3) NOT NULL,
  item_count     INTEGER NOT NULL,
  package_count  INTEGER NOT NULL,
  file_path      TEXT NOT NULL,          -- 仅文件名（存于 PRINT_DIR）
  sha256         TEXT NOT NULL,
  elapsed_ms     INTEGER NOT NULL,       -- 服务端生成耗时（确认→PDF 落盘）
  manifest       JSONB NOT NULL DEFAULT '{}'::jsonb,  -- 每页：物品/包序/关联码/长度
  confirmed_by   TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(batch_id, version_no)
);
`;

// 36 个柜格：A 区偏小件、B 区中件、C 区混合
const LOCKER_PATTERN: Array<'S' | 'M' | 'L'> = [
  'S', 'S', 'M', 'M', 'S', 'M', 'L', 'M', 'S', 'L', 'M', 'L',
];

export function seedLockers(): Array<{ id: string; zone: string; size: 'S' | 'M' | 'L' }> {
  const rows: Array<{ id: string; zone: string; size: 'S' | 'M' | 'L' }> = [];
  for (const zone of ['A', 'B', 'C']) {
    for (let i = 1; i <= 12; i++) {
      rows.push({ id: `${zone}-${String(i).padStart(2, '0')}`, zone, size: LOCKER_PATTERN[i - 1] });
    }
  }
  return rows;
}

// 演示账号：STAFF-001 / 123456（值班站员 林岚），STAFF-002 / 123456（周野）
export const SEED_STAFF = [
  { badge: 'STAFF-001', name: '林岚', role: '值班站员', shift: 'day', pin: '123456' },
  { badge: 'STAFF-002', name: '周野', role: '站员', shift: 'day', pin: '123456' },
];

// ---------- 长件样本批次 ----------
// 十件批次样本：先种子 9 件（乐谱架待实测分包，其余 8 件已实测就绪）；
// 第 10 件「灯具 90cm 不可拆」在办理流程中现场登记加入。
export interface LongSeedItem {
  name: string;
  declaredMm: number;
  measuredMm?: number;
  source?: 'standard_grid' | 'steel_tape' | 'laser';
  splittable: boolean;
  defer?: boolean;
  deferNote?: string;
  linkCode: string;
  ready: boolean; // true=已实测+来源已确认+已分包（ready）；false=待实测（draft）
}

export const LONG_BATCH_SEED = {
  title: '长件十件批次（样本）',
  items: [
    { name: '乐谱架', declaredMm: 920, splittable: true, linkCode: 'LG-MS0001', ready: false },
    { name: '钓鱼竿', declaredMm: 1150, measuredMm: 1148, source: 'steel_tape', splittable: false, linkCode: 'LG-ROD002', ready: true },
    { name: '海报筒', declaredMm: 750, measuredMm: 748, source: 'standard_grid', splittable: false, linkCode: 'LG-TUB003', ready: true },
    { name: '三脚架', declaredMm: 480, measuredMm: 482, source: 'steel_tape', splittable: false, linkCode: 'LG-TRI004', ready: true },
    { name: '瑜伽垫卷', declaredMm: 610, measuredMm: 610, source: 'laser', splittable: false, linkCode: 'LG-MAT005', ready: true },
    { name: '滑雪板', declaredMm: 1560, measuredMm: 1558, source: 'standard_grid', splittable: false, defer: true, deferNote: '雪具固定带需现场复核后验收', linkCode: 'LG-SKI006', ready: true },
    { name: '窗帘杆', declaredMm: 1320, measuredMm: 1321, source: 'steel_tape', splittable: false, linkCode: 'LG-ROD007', ready: true },
    { name: '画轴', declaredMm: 880, measuredMm: 876, source: 'laser', splittable: false, linkCode: 'LG-SCR008', ready: true },
    { name: '折叠梯', declaredMm: 1070, measuredMm: 1072, source: 'standard_grid', splittable: false, linkCode: 'LG-LAD009', ready: true },
  ] as LongSeedItem[],
};

export const PIN_SALT = 'luggage-station-local-sim-v1';

export function pinSha(pin: string): string {
  // 仅用于本地模拟演示；生产应使用带盐慢哈希
  const { createHash } = require('node:crypto') as typeof import('node:crypto');
  return createHash('sha256').update(`${PIN_SALT}::${pin}`).digest('hex');
}
