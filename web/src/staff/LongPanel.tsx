import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  api, fmtTime, MEASURE_SOURCES, LONG_STATUS_LABEL,
  type LongItem, type LongState, type LongVersion,
} from '../lib/api';
import { toast, Spinner, Badge } from '../components/kit';

// ---------------- 长件办理（实测 / 分包 / 纸稿回查） ----------------
export default function LongPanel({ token }: { token: string }) {
  const [state, setState] = useState<LongState | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [lastPrint, setLastPrint] = useState<{ version: LongVersion; wallMs: number } | null>(null);

  const reload = useCallback(async () => {
    try {
      const r = await api.get<LongState>('/staff/long/batch', token);
      setState(r);
    } catch (e: any) {
      toast(e?.message || '长件批次加载失败', 'error');
    }
  }, [token]);

  useEffect(() => { void reload(); }, [reload]);

  const readyIds = useMemo(() => (state?.items ?? []).filter((i) => i.status === 'ready').map((i) => i.id), [state]);
  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const confirmPrint = async () => {
    const itemIds = [...selected];
    if (itemIds.length === 0) { toast('请先勾选要确认打印的长件', 'info'); return; }
    setBusy(true);
    setLastPrint(null); // 清除上一版结果，避免误读旧纸稿
    const t0 = performance.now();
    try {
      const r = await api.post<{ version: LongVersion }>('/staff/long/confirm', { itemIds }, token);
      const wallMs = Math.round(performance.now() - t0);
      setLastPrint({ version: r.version, wallMs });
      setSelected(new Set());
      toast(`已确认打印 V${r.version.versionNo}：${r.version.pageCount} 页，服务端 ${r.version.elapsedMs}ms`, 'ok', 4200);
      await reload();
    } catch (e: any) {
      toast(e?.message || '确认打印失败', 'error');
    } finally { setBusy(false); }
  };

  if (!state) return <div className="staff-card"><Spinner className="dark" /> 加载长件批次…</div>;
  const printedCount = state.items.filter((i) => i.status === 'printed').length;

  return (
    <div data-testid="long-panel">
      <BatchCard state={state} token={token} onChanged={reload} printedCount={printedCount} />

      <div className="staff-card">
        <h3>实测与分包
          <Badge tone="blue">{state.items.length} 件</Badge>
          <Badge tone="amber">{state.items.filter((i) => i.status !== 'printed').length} 待打印</Badge>
          <button
            className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }}
            data-testid="select-ready-btn"
            onClick={() => setSelected(new Set(readyIds))}
            disabled={readyIds.length === 0}
          >全选可打印（{readyIds.length}）</button>
        </h3>
        {state.items.map((item) => (
          <LongItemCard
            key={item.id} item={item} token={token} onChanged={reload}
            selected={selected.has(item.id)} onToggleSelect={toggleSelect}
          />
        ))}
      </div>

      <div className="staff-card" data-testid="print-confirm-card">
        <h3>确认打印 <Badge tone="blue">{state.batch.paperType}</Badge></h3>
        <p className="muted" style={{ margin: '0 0 12px', fontSize: 14 }}>
          勾选「可打印」状态的长件后确认，服务端按当前纸型（{state.batch.paperType}）生成一份不可变纸稿版本；旧版本永远可重开。
          打印卡仅用于现场比对，不能代替开柜或取物。
        </p>
        <div className="row" style={{ flexWrap: 'wrap' }}>
          <button
            className="btn btn-primary" data-testid="confirm-print-btn"
            disabled={busy || selected.size === 0}
            onClick={confirmPrint}
          >
            {busy ? <Spinner /> : `确认打印所选（${selected.size} 件）`}
          </button>
          {lastPrint && (
            <div className="print-result" data-testid="print-result" data-version-no={lastPrint.version.versionNo}>
              <Badge tone="green">V{lastPrint.version.versionNo} 已生成</Badge>
              <span>{lastPrint.version.pageCount} 页 · {lastPrint.version.paperType}</span>
              <span>服务端 {lastPrint.version.elapsedMs}ms · 点击到生成 {lastPrint.wallMs}ms</span>
              <button
                className="btn btn-green btn-sm"
                data-testid="open-last-pdf"
                onClick={() => void reopenPdf(token, lastPrint.version)}
              >打开 PDF</button>
            </div>
          )}
        </div>
      </div>

      <PrintVersionsCard token={token} versions={state.versions} />
    </div>
  );
}

// ---------------- 批次条 + 登记新长件 ----------------
function BatchCard({ state, token, onChanged, printedCount }: {
  state: LongState; token: string; onChanged: () => void; printedCount: number;
}) {
  const [name, setName] = useState('');
  const [lengthMm, setLengthMm] = useState('');
  const [splittable, setSplittable] = useState(true);
  const [busy, setBusy] = useState(false);

  const setPaper = async (paperType: 'A4' | 'A5') => {
    try {
      await api.post('/staff/long/batch/paper', { paperType }, token);
      toast(`纸型已切换为 ${paperType}（下一版纸稿生效）`, 'ok');
      onChanged();
    } catch (e: any) { toast(e?.message || '纸型切换失败', 'error'); }
  };

  const addItem = async () => {
    const declared = Number(lengthMm);
    if (!name.trim() || !Number.isFinite(declared) || declared <= 0) {
      toast('请填写物品名称与申报长度（mm）', 'info'); return;
    }
    setBusy(true);
    try {
      await api.post('/staff/long/items', { name: name.trim(), declaredLengthMm: declared, splittable }, token);
      toast(`已登记长件「${name.trim()}」`, 'ok');
      setName(''); setLengthMm(''); setSplittable(true);
      onChanged();
    } catch (e: any) { toast(e?.message || '登记失败', 'error'); }
    finally { setBusy(false); }
  };

  return (
    <div className="staff-card" data-testid="long-batch-card">
      <h3>长件批次 <Badge tone="blue">{state.batch.id}</Badge>
        <Badge tone="gray">{state.items.length}/{state.maxItems} 件</Badge>
        <Badge tone="green">{printedCount} 已打印</Badge>
      </h3>
      <div className="long-batch-row">
        <span className="k">纸型</span>
        <div className="mode-seg" data-testid="paper-seg">
          {(['A4', 'A5'] as const).map((p) => (
            <button
              key={p} className={state.batch.paperType === p ? 'on' : ''}
              data-testid={`paper-chip-${p}`}
              onClick={() => void setPaper(p)}
            >{p}（{p === 'A4' ? '210×297mm' : '148×210mm'}）</button>
          ))}
        </div>
      </div>
      <div className="long-add-form">
        <input data-testid="add-item-name" placeholder="物品名称（如：灯具）" value={name} onChange={(e) => setName(e.target.value)} maxLength={20} />
        <input data-testid="add-item-length" placeholder="申报长度 mm" value={lengthMm} onChange={(e) => setLengthMm(e.target.value.replace(/[^0-9]/g, ''))} inputMode="numeric" />
        <label className="long-check">
          <input type="checkbox" data-testid="add-item-splittable" checked={splittable} onChange={(e) => setSplittable(e.target.checked)} />
          可拆分
        </label>
        <button className="btn btn-primary btn-sm" data-testid="add-item-submit" disabled={busy || state.items.length >= state.maxItems} onClick={addItem}>
          {busy ? <Spinner /> : '登记长件'}
        </button>
        {state.items.length >= state.maxItems && <span className="muted" style={{ fontSize: 13 }}>批次已满（{state.maxItems} 件）</span>}
      </div>
    </div>
  );
}

// ---------------- 单件长件卡：实测 + 来源确认 + 分包 + 延后验收 ----------------
function LongItemCard({ item, token, onChanged, selected, onToggleSelect }: {
  item: LongItem; token: string; onChanged: () => void;
  selected: boolean; onToggleSelect: (id: string) => void;
}) {
  const [mm, setMm] = useState(item.measuredLengthMm != null ? String(item.measuredLengthMm) : '');
  const [source, setSource] = useState(item.measureSource ?? 'standard_grid');
  const [pkgs, setPkgs] = useState<Array<{ lengthMm: string; splitNote: string }>>(
    item.packages.map((p) => ({ lengthMm: String(p.lengthMm), splitNote: p.splitNote })),
  );
  const [defer, setDefer] = useState(item.deferAcceptance);
  const [deferNote, setDeferNote] = useState(item.deferNote);
  const [busy, setBusy] = useState('');
  const printed = item.status === 'printed';

  useEffect(() => {
    setMm(item.measuredLengthMm != null ? String(item.measuredLengthMm) : '');
    setSource(item.measureSource ?? 'standard_grid');
    setPkgs(item.packages.map((p) => ({ lengthMm: String(p.lengthMm), splitNote: p.splitNote })));
    setDefer(item.deferAcceptance);
    setDeferNote(item.deferNote);
  }, [item]);

  const run = async (what: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(what);
    try {
      await fn();
      toast(ok, 'ok');
      onChanged();
    } catch (e: any) {
      toast(e?.message || '操作失败', 'error');
    } finally { setBusy(''); }
  };

  const saveMeasure = () => run('measure', async () => {
    await api.post(`/staff/long/items/${item.id}/measure`, { measuredLengthMm: Number(mm), source }, token);
  }, `「${item.name}」实测 ${mm}mm 已录入（来源待管理员确认）`);

  const confirmSource = () => run('source', async () => {
    await api.post(`/staff/long/items/${item.id}/confirm-source`, {}, token);
  }, `管理员已确认「${item.name}」实测来源`);

  const savePackages = () => run('packages', async () => {
    await api.post(`/staff/long/items/${item.id}/packages`, {
      packages: pkgs.map((p) => ({ lengthMm: Number(p.lengthMm), splitNote: p.splitNote })),
    }, token);
  }, `「${item.name}」分包已保存（${pkgs.length} 包）`);

  const saveDefer = () => run('defer', async () => {
    await api.post(`/staff/long/items/${item.id}/defer`, { defer, note: deferNote }, token);
  }, defer ? `「${item.name}」设为延后验收` : `「${item.name}」设为即时验收`);

  const statusTone = item.status === 'ready' ? 'green' : item.status === 'printed' ? 'blue' : item.status === 'measured' ? 'amber' : 'gray';

  return (
    <div className="long-item" data-testid="long-item-card" data-item-id={item.id} data-status={item.status} data-item-name={item.name}>
      <div className="long-item-head">
        {item.status === 'ready' && (
          <input
            type="checkbox" className="long-select" data-testid="item-select"
            checked={selected} onChange={() => onToggleSelect(item.id)}
            title="勾选后可确认打印"
          />
        )}
        <span className="long-item-title">#{item.seq} {item.name}</span>
        <Badge tone={statusTone as any}>{LONG_STATUS_LABEL[item.status]}</Badge>
        <span className="mono muted" style={{ fontSize: 12 }}>{item.linkCode}</span>
        {!item.splittable && <Badge tone="gray">不可拆</Badge>}
        {item.deferAcceptance && <Badge tone="amber">延后验收</Badge>}
      </div>

      <div className="long-item-grid">
        <div className="long-block" data-testid="measure-block">
          <div className="long-block-title">实测</div>
          <div className="long-inline">
            <input
              data-testid="measure-input" value={mm} inputMode="numeric" placeholder="实测 mm"
              onChange={(e) => setMm(e.target.value.replace(/[^0-9]/g, ''))} disabled={printed}
            />
            <select data-testid="measure-source" value={source} onChange={(e) => setSource(e.target.value)} disabled={printed}>
              {MEASURE_SOURCES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
            </select>
            <button className="btn btn-primary btn-sm" data-testid="measure-submit" disabled={printed || busy === 'measure' || !mm} onClick={saveMeasure}>
              {busy === 'measure' ? <Spinner /> : '录入实测'}
            </button>
          </div>
          <div className="long-inline" style={{ marginTop: 6 }}>
            {item.sourceConfirmedBy ? (
              <span className="long-ok" data-testid="source-confirmed">✓ 管理员已确认来源：{item.sourceConfirmedBy}（{item.measureSourceLabel}）</span>
            ) : (
              <button
                className="btn btn-amber btn-sm" data-testid="confirm-source-btn"
                disabled={printed || busy === 'source' || item.measuredLengthMm == null}
                onClick={confirmSource}
                title={item.measuredLengthMm == null ? '请先录入实测' : '以当前登录管理员身份确认实测来源'}
              >
                {busy === 'source' ? <Spinner /> : '管理员确认实测来源'}
              </button>
            )}
            <span className="muted" style={{ fontSize: 12 }}>申报 {item.declaredLengthMm}mm{item.measuredLengthMm != null ? ` · 实测 ${item.measuredLengthMm}mm` : ''}</span>
          </div>
        </div>

        <div className="long-block" data-testid="package-block">
          <div className="long-block-title">分包（{item.packages.length} 包）</div>
          {item.splittable || pkgs.length > 0 ? (
            <>
              {pkgs.map((p, idx) => (
                <div className="long-inline pkg-row" key={idx} data-testid="pkg-row">
                  <span className="muted" style={{ minWidth: 34 }}>包{idx + 1}</span>
                  <input
                    data-testid="pkg-length-input" value={p.lengthMm} inputMode="numeric" placeholder="长度 mm"
                    onChange={(e) => setPkgs(pkgs.map((x, i) => i === idx ? { ...x, lengthMm: e.target.value.replace(/[^0-9]/g, '') } : x))}
                    disabled={printed || !item.splittable}
                  />
                  <input
                    data-testid="pkg-note-input" className="pkg-note" value={p.splitNote} placeholder="分包位置说明"
                    onChange={(e) => setPkgs(pkgs.map((x, i) => i === idx ? { ...x, splitNote: e.target.value } : x))}
                    disabled={printed || !item.splittable} maxLength={60}
                  />
                  {item.splittable && !printed && pkgs.length > 1 && (
                    <button className="icon-btn" data-testid="pkg-remove" onClick={() => setPkgs(pkgs.filter((_, i) => i !== idx))}>×</button>
                  )}
                </div>
              ))}
              {item.splittable && !printed && (
                <div className="long-inline" style={{ marginTop: 6 }}>
                  <button
                    className="btn btn-ghost btn-sm" data-testid="pkg-add"
                    disabled={pkgs.length >= 6}
                    onClick={() => setPkgs([...pkgs, { lengthMm: '', splitNote: '' }])}
                  >＋ 添加分包</button>
                  <button className="btn btn-primary btn-sm" data-testid="pkg-save" disabled={busy === 'packages' || pkgs.length === 0} onClick={savePackages}>
                    {busy === 'packages' ? <Spinner /> : '保存分包'}
                  </button>
                </div>
              )}
            </>
          ) : (
            <div className="muted" style={{ fontSize: 13 }}>不可拆件：录入实测后自动生成「整件一包」。</div>
          )}
        </div>

        <div className="long-block" data-testid="defer-block">
          <div className="long-block-title">验收方式</div>
          <div className="long-inline">
            <label className="long-check">
              <input type="checkbox" data-testid="defer-toggle" checked={defer} onChange={(e) => setDefer(e.target.checked)} disabled={printed} />
              延后验收
            </label>
            <input
              data-testid="defer-note" className="pkg-note" value={deferNote} placeholder="延后验收说明（如：易碎，待通电测试后验收）"
              onChange={(e) => setDeferNote(e.target.value)} disabled={printed || !defer} maxLength={60}
            />
            <button className="btn btn-ghost btn-sm" data-testid="defer-save" disabled={printed || busy === 'defer'} onClick={saveDefer}>
              {busy === 'defer' ? <Spinner /> : '保存'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------- 纸稿回查 ----------------
function PrintVersionsCard({ token, versions }: { token: string; versions: LongVersion[] }) {
  const [manifest, setManifest] = useState<Record<string, any>>({});
  const [openId, setOpenId] = useState<string>('');

  const toggleManifest = async (v: LongVersion) => {
    if (openId === v.id) { setOpenId(''); return; }
    setOpenId(v.id);
    if (!manifest[v.id]) {
      try {
        const r = await api.get<{ version: any }>(`/staff/long/versions/${v.id}`, token);
        setManifest((m) => ({ ...m, [v.id]: r.version.manifest }));
      } catch (e: any) { toast(e?.message || '清单加载失败', 'error'); }
    }
  };

  return (
    <div className="staff-card" data-testid="print-versions-card">
      <h3>纸稿回查 <Badge tone="blue">{versions.length} 版</Badge></h3>
      {versions.length === 0 ? (
        <div className="empty-state" data-testid="versions-empty">尚无纸稿版本；确认打印后可在此重开历史 PDF。</div>
      ) : (
        <div className="table-scroll">
          <table className="data-table" data-testid="versions-table">
            <thead><tr><th>版本</th><th>纸型</th><th>页数</th><th>物品/包</th><th>生成耗时</th><th>确认人</th><th>时间</th><th>SHA-256</th><th>操作</th></tr></thead>
            <tbody>
              {versions.map((v) => (
                <VersionRow
                  key={v.id} v={v} token={token}
                  open={openId === v.id} manifest={manifest[v.id]}
                  onToggleManifest={() => void toggleManifest(v)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function VersionRow({ v, token, open, manifest, onToggleManifest }: {
  v: LongVersion; token: string; open: boolean; manifest: any; onToggleManifest: () => void;
}) {
  return (
    <>
      <tr data-testid="version-row" data-version-id={v.id} data-version-no={v.versionNo}>
        <td><Badge tone="blue">V{v.versionNo}</Badge></td>
        <td>{v.paperType}（{v.pageWidthMm}×{v.pageHeightMm}mm）</td>
        <td data-testid="version-pages">{v.pageCount}</td>
        <td>{v.itemCount} 件 / {v.packageCount} 包</td>
        <td>{v.elapsedMs}ms</td>
        <td>{v.confirmedBy}</td>
        <td>{fmtTime(v.createdAt)}</td>
        <td className="mono" style={{ fontSize: 11 }} title={v.sha256}>{v.sha256.slice(0, 12)}…</td>
        <td>
          <div className="row-actions">
            <button className="btn btn-green btn-sm" data-testid="reopen-btn" onClick={() => void reopenPdf(token, v)}>重开 PDF</button>
            <button className="btn btn-ghost btn-sm" data-testid="manifest-toggle" onClick={onToggleManifest}>{open ? '收起清单' : '清单'}</button>
          </div>
        </td>
      </tr>
      {open && manifest && (
        <tr data-testid="manifest-row">
          <td colSpan={9}>
            <table className="data-table" style={{ fontSize: 13 }}>
              <thead><tr><th>页</th><th>物品</th><th>包序</th><th>包长</th><th>实测</th><th>原物关联码</th></tr></thead>
              <tbody>
                {manifest.pages.map((p: any) => (
                  <tr key={p.page} data-testid="manifest-page" data-link-code={p.linkCode}>
                    <td>{p.page}</td><td>{p.itemName}</td>
                    <td>第 {p.packageSeq}/{p.packageCount} 包</td>
                    <td>{p.packageLengthMm}mm</td><td>{p.measuredLengthMm}mm</td>
                    <td className="mono">{p.linkCode}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </td>
        </tr>
      )}
    </>
  );
}

// 重开历史纸稿：带鉴权取回字节 → 校验 SHA-256 → 新标签页打开
async function reopenPdf(token: string, v: LongVersion) {
  try {
    const res = await fetch(`/api/staff/long/versions/${v.id}/file`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      throw new Error(data?.error?.message ?? `重开失败（${res.status}）`);
    }
    const buf = await res.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', buf);
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    const ok = hex === v.sha256;
    const url = URL.createObjectURL(new Blob([buf], { type: 'application/pdf' }));
    window.open(url, '_blank');
    toast(
      ok
        ? `已重开 V${v.versionNo}（${v.pageCount} 页，SHA-256 校验一致 ✓）`
        : `已重开 V${v.versionNo}，但 SHA-256 不一致！`,
      ok ? 'ok' : 'error',
      4200,
    );
  } catch (e: any) {
    toast(e?.message || '重开失败', 'error');
  }
}
