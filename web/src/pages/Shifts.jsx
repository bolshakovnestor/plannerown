import { useMemo, useState } from 'react';
import { useStore } from '../lib/store.jsx';
import { sb } from '../lib/supa.js';
import { Icon, Sheet } from '../ui.jsx';
import { uah, todayStr, prettyDate, download, MONTHS_NOM } from '../lib/util.js';
import { ResponsiveContainer, BarChart, Bar as RBar, XAxis, Tooltip, Cell } from 'recharts';
import {
  FUELS, STATIONS, WD, n, f, hm, settingsFrom, priceFor, blankAgg, blankShift, calc, warnings, toRow, rowSummary,
} from '../lib/zmina.js';

const KEYS = ['shifts', 'fuelPrices'];

export default function Shifts() {
  const s = useStore();
  const [tab, setTab] = useState('list');
  const [draft, setDraft] = useState(null); // { shift, row }
  const S = settingsFrom(s.params);
  const rows = s.shifts || [];

  const openNew = () => {
    const sh = blankShift(S, todayStr());
    const last = rows.find((r) => r.detail?.odoEnd);
    if (last) sh.odoStart = last.detail.odoEnd;
    const p = priceFor(s.fuelPrices, sh.station, sh.fuelType, sh.date);
    if (p) sh.fuelPrice = String(p);
    setDraft({ shift: sh, row: null });
  };
  const openRow = (row) => setDraft({ shift: JSON.parse(JSON.stringify(row.detail || {})), row });

  if (draft?.shift?.id) return <Editor init={draft.shift} row={draft.row} S={S} onClose={() => setDraft(null)} />;

  return (
    <>
      <div className="between" style={{ marginBottom: 12 }}>
        <div className="seg">
          {[['list', 'Зміни'], ['stats', 'Статистика'], ['set', 'Налашт.']].map(([k, l]) => (
            <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>))}
        </div>
        <button className="btn pri sm" onClick={openNew}><Icon n="plus" size={16} />Зміна</button>
      </div>
      {tab === 'list' && <List rows={rows} S={S} onOpen={openRow} onLegacy={(r) => setDraft({ shift: null, row: r })} onNew={openNew} />}
      {tab === 'stats' && <Stats rows={rows} S={S} onOpen={openRow} />}
      {tab === 'set' && <Settings S={S} />}
      {draft && !draft.shift && <Legacy row={draft.row} onClose={() => setDraft(null)} />}
    </>
  );
}

/* ===================== СПИСОК ===================== */
function List({ rows, S, onOpen, onLegacy, onNew }) {
  if (!rows.length) return (
    <div className="card" style={{ textAlign: 'center', padding: 28 }}>
      <div className="muted">Запиши першу зміну: одометр, години, заробіток у кожного агрегатора. Решту порахую сам.</div>
      <button className="btn pri mt" onClick={onNew}>Нова зміна</button>
    </div>
  );
  const byMonth = {};
  rows.forEach((r) => { (byMonth[r.day.slice(0, 7)] ||= []).push(r); });
  return Object.keys(byMonth).sort().reverse().map((ym) => {
    const list = byMonth[ym];
    const tot = list.reduce((a, r) => a + rowSummary(r, S).net, 0);
    return (
      <div key={ym}>
        <div className="between zm-month"><span>{MONTHS_NOM[+ym.slice(5, 7) - 1]} {ym.slice(0, 4)}</span><span className="num">{uah(tot)} · {list.length} зм.</span></div>
        {list.map((r) => {
          const x = rowSummary(r, S);
          const names = (r.detail?.aggs || []).map((a) => a.name).join(' + ');
          return (
            <div key={r.id} className="card zm-shift" onClick={() => (r.detail ? onOpen(r) : onLegacy(r))}>
              <div className="between" style={{ alignItems: 'flex-start' }}>
                <div>
                  <div style={{ fontWeight: 600 }}>{prettyDate(r.day)}</div>
                  <div className="muted small">
                    {x.legacy ? (r.notes || 'Швидкий запис') : `${names || '—'} · ${r.start_time || ''}–${r.end_time || ''} · ${hm(x.workMin)} год`}
                  </div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div className="num" style={{ fontWeight: 700, fontSize: 18 }}>{uah(x.net)}</div>
                  <div className="muted small num">{x.legacy ? (x.hours ? `${f(x.perHour)} ₴/год` : '') : `${f(x.perHour)} ₴/год · реальний ${uah(x.real)}`}</div>
                </div>
              </div>
              {!x.legacy && x.totalKm > 0 && <>
                <div className="zm-gauge"><i style={{ width: `${Math.max(0, Math.min(100, x.load * 100))}%` }} /></div>
                <div className="between muted small"><span>{f(x.paidKm)} км з пасажиром</span><span>{f(x.deadKm)} км порожняком</span></div>
              </>}
            </div>
          );
        })}
      </div>
    );
  });
}

function Legacy({ row, onClose }) {
  const s = useStore();
  const del = async () => {
    if (!confirm('Видалити цей запис зміни? Операції в «Грошах» не зачіпаються.')) return;
    await s.remove('uklon_shifts', row.id, KEYS); s.flash('Запис видалено'); onClose();
  };
  return (
    <Sheet title={`Зміна · ${prettyDate(row.day)}`} onClose={onClose}>
      <div className="muted small" style={{ marginBottom: 10 }}>Короткий запис (з чату або Telegram), без деталей одометра й агрегаторів.</div>
      {[['Реальний прибуток', uah(row.net)], ['Брудний', row.gross ? uah(row.gross) : '—'], ['Години', row.hours ?? '—'], ['Км', row.km ?? '—'], ['Порожняком, км', row.empty_km ?? '—']].map(([k, v]) => (
        <div key={k} className="list-row"><span className="grow">{k}</span><b className="num">{v}</b></div>))}
      {row.notes && <div className="small mt">{row.notes}</div>}
      <button className="btn danger block mt" onClick={del}>Видалити</button>
    </Sheet>
  );
}

/* ===================== РЕДАКТОР ===================== */
const Fld = ({ label, children }) => <div className="field"><label className="f">{label}</label>{children}</div>;
const Inp = (props) => <input className="input" inputMode="decimal" {...props} />;

function Editor({ init, row, S, onClose }) {
  const s = useStore();
  const [d, setD] = useState(init);
  const [toMoney, setToMoney] = useState(row ? !!row.tx_id || !n(row.cash) : true);
  const [busy, setBusy] = useState(false);
  const set = (patch) => setD((x) => {
    const y = { ...x, ...patch };
    if ('station' in patch || 'fuelType' in patch || 'date' in patch) {
      const p = priceFor(s.fuelPrices, y.station, y.fuelType, y.date); if (p) y.fuelPrice = String(p);
    }
    return y;
  });
  const setArr = (key, i, patch) => setD((x) => ({ ...x, [key]: x[key].map((it, k) => (k === i ? { ...it, ...patch } : it)) }));
  const addArr = (key, it) => setD((x) => ({ ...x, [key]: [...(x[key] || []), it] }));
  const delArr = (key, i) => setD((x) => ({ ...x, [key]: x[key].filter((_, k) => k !== i) }));
  const r = calc(d, S), w = warnings(d, r);
  const known = priceFor(s.fuelPrices, d.station, d.fuelType, d.date);

  const save = async () => {
    if (w.some((x) => x.t === 'err')) { s.flash('Виправ помилки вгорі', 'err'); window.scrollTo(0, 0); return; }
    setBusy(true);
    try {
      if (n(d.fuelPrice)) {
        await sb.from('uklon_fuel_prices').upsert({ station: d.station, fuel: d.fuelType, day: d.date, price: n(d.fuelPrice) }, { onConflict: 'user_id,station,fuel,day' });
      }
      const z = { ...(s.params.zmina || {}), fuelType: d.fuelType, station: d.station };
      const pp = { zmina: z }; if (n(d.consumption)) pp.consumption_l100 = n(d.consumption);
      await sb.from('params').update(pp).eq('user_id', s.params.user_id);

      const data = toRow(d, S);
      let id = row?.id;
      if (id) { const { error } = await sb.from('uklon_shifts').update(data).eq('id', id); if (error) throw error; }
      else { const { data: ins, error } = await sb.from('uklon_shifts').insert(data).select().single(); if (error) throw error; id = ins.id; }
      await syncCash(s, { id, tx_id: row?.tx_id }, toMoney ? data.cash : 0, d.date);
      await s.reload([...KEYS, 'params', 'transactions', 'accounts']);
      s.flash(toMoney && data.cash > 0 ? `Збережено · +${uah(data.cash)} готівкою в «Гроші»` : 'Зміну збережено');
      onClose();
    } catch (e) { s.flash(e.message, 'err'); }
    setBusy(false);
  };
  const del = async () => {
    if (!confirm('Видалити цю зміну? Готівку з неї теж приберу з «Грошей».')) return;
    setBusy(true);
    try {
      await syncCash(s, row, 0, d.date);
      await sb.from('uklon_shifts').delete().eq('id', row.id);
      await s.reload([...KEYS, 'transactions', 'accounts']);
      s.flash('Зміну видалено'); onClose();
    } catch (e) { s.flash(e.message, 'err'); }
    setBusy(false);
  };

  return (
    <>
      <div className="between" style={{ marginBottom: 10 }}>
        <button className="btn ghost" onClick={onClose}><Icon n="left" size={18} />Назад</button>
        <b>{row ? 'Зміна' : 'Нова зміна'}</b>
        {row ? <button className="btn ghost danger" onClick={del} disabled={busy}>Видалити</button> : <span style={{ width: 70 }} />}
      </div>

      <div className="card">
        {w.map((x, i) => <div key={i} className={`tag ${x.t === 'err' ? 'bad' : 'warn'}`} style={{ display: 'block', marginBottom: 6, whiteSpace: 'normal' }}>{x.m}</div>)}
        <div className="muted small">Чистий за зміну</div>
        <div className="big num" style={{ fontSize: 28 }}>{uah(r.net)}</div>
        <div className="muted small num">{uah(r.gross)} брудними − {uah(r.fuelCost)} пальне{r.other ? ` − ${uah(r.other)} витрати` : ''}</div>
        <div className="zm-gauge"><i style={{ width: `${Math.max(0, Math.min(100, r.load * 100))}%` }} /></div>
        <div className="between muted small"><span>завантаження {f(r.load * 100)}%</span><span>{f(r.paidKm)} / {f(r.totalKm)} км</span></div>
        <div className="zm-kpis">
          <Kpi k="Година робоча" v={f(r.perHour)} u="₴/год" />
          <Kpi k="Кілометр" v={f(r.perKm, 2)} u="₴/км" />
          <Kpi k="Порожняком" v={f(r.deadKm, 1)} u="км" bad />
          <Kpi k="Пальне" v={f(r.liters, 1)} u={`л · ${uah(r.fuelCost)}`} bad />
          <Kpi k="Час на лінії" v={hm(r.workMin)} u={`у замовл. ${hm(r.orderMin)}`} />
          <Kpi k="Поїздок" v={f(r.rides)} u={`${f(r.avgRide)} ₴ середня`} />
        </div>
        <div className="between mt" style={{ borderTop: '1px solid var(--line)', paddingTop: 10 }}>
          <span className="small muted">Реальний прибуток<br />мінус ТО {uah(r.reserve)}{r.taxSum ? ` і податок ${uah(r.taxSum)}` : ''}</span>
          <b className={`num ${r.real >= 0 ? 'pos' : 'neg'}`} style={{ fontSize: 18 }}>{uah(r.real)} · {f(r.perHourReal)} ₴/год</b>
        </div>
      </div>

      <div className="card"><h3>Зміна</h3>
        <Fld label="Дата"><input className="input" type="date" value={d.date} onChange={(e) => set({ date: e.target.value })} /></Fld>
        <div className="zm-g2">
          <Fld label="Початок"><input className="input" type="time" value={d.start} onChange={(e) => set({ start: e.target.value })} /></Fld>
          <Fld label="Кінець"><input className="input" type="time" value={d.end} onChange={(e) => set({ end: e.target.value })} /></Fld>
        </div>
        <div className="muted small" style={{ marginBottom: 8 }}>Якщо зміна переходить за північ — просто став час кінця.</div>
        {(d.breaks || []).map((b, i) => (
          <div key={i} className="row" style={{ marginBottom: 8 }}>
            <input className="input" type="time" value={b.from} onChange={(e) => setArr('breaks', i, { from: e.target.value })} />–
            <input className="input" type="time" value={b.to} onChange={(e) => setArr('breaks', i, { to: e.target.value })} />
            <button className="btn ghost" onClick={() => delArr('breaks', i)}><Icon n="x" size={16} /></button>
          </div>))}
        <button className="btn ghost sm" onClick={() => addArr('breaks', { from: '', to: '' })}>+ Перерва</button>
      </div>

      <div className="card"><h3>Одометр і пальне</h3>
        <div className="zm-g2">
          <Fld label="Одометр на початку, км"><Inp value={d.odoStart} onChange={(e) => set({ odoStart: e.target.value })} /></Fld>
          <Fld label="Одометр у кінці, км"><Inp value={d.odoEnd} onChange={(e) => set({ odoEnd: e.target.value })} /></Fld>
          <Fld label="Тип пального"><select className="input" value={d.fuelType} onChange={(e) => set({ fuelType: e.target.value })}>{FUELS.map((o) => <option key={o}>{o}</option>)}</select></Fld>
          <Fld label="Заправка"><select className="input" value={d.station} onChange={(e) => set({ station: e.target.value })}>{STATIONS.map((o) => <option key={o}>{o}</option>)}</select></Fld>
          <Fld label="Витрата, л/100 км"><Inp value={d.consumption} onChange={(e) => set({ consumption: e.target.value })} /></Fld>
          <Fld label="Ціна за літр, ₴"><Inp value={d.fuelPrice} onChange={(e) => set({ fuelPrice: e.target.value })} /></Fld>
        </div>
        <div className="muted small">{known ? `Остання відома ціна ${d.fuelType} на ${d.station}: ${f(known, 2)} ₴. Зміниш — запам'ятаю на цю дату.` : `Ціни для «${d.fuelType} · ${d.station}» ще немає. Введи один раз — далі підставлятиму сам.`}</div>
      </div>

      {d.aggs.map((a, i) => (
        <div key={i} className="card">
          <div className="between" style={{ marginBottom: 8 }}>
            <input className="input" style={{ fontWeight: 650, border: 0, padding: '4px 0', background: 'transparent' }} value={a.name} onChange={(e) => setArr('aggs', i, { name: e.target.value })} />
            {d.aggs.length > 1 && <button className="btn ghost" onClick={() => delArr('aggs', i)}><Icon n="x" size={16} /></button>}
          </div>
          <div className="zm-g2">
            <Fld label="Заробіток після комісії, ₴"><Inp value={a.earn} onChange={(e) => setArr('aggs', i, { earn: e.target.value })} /></Fld>
            <Fld label="Чайові, ₴"><Inp value={a.tips} onChange={(e) => setArr('aggs', i, { tips: e.target.value })} /></Fld>
            <Fld label="Бонуси / гарантії, ₴"><Inp value={a.bonus} onChange={(e) => setArr('aggs', i, { bonus: e.target.value })} /></Fld>
            <Fld label="З них готівкою, ₴"><Inp value={a.cash} onChange={(e) => setArr('aggs', i, { cash: e.target.value })} /></Fld>
          </div>
          <div className="zm-g3">
            <Fld label="Км за замовл."><Inp value={a.km} onChange={(e) => setArr('aggs', i, { km: e.target.value })} /></Fld>
            <Fld label="Хв за замовл."><Inp inputMode="numeric" value={a.min} onChange={(e) => setArr('aggs', i, { min: e.target.value })} /></Fld>
            <Fld label="Поїздок"><Inp inputMode="numeric" value={a.trips} onChange={(e) => setArr('aggs', i, { trips: e.target.value })} /></Fld>
          </div>
          <div className="muted small">Середня по {a.name}: <b>{f(n(a.km) > 0 ? n(a.earn) / n(a.km) : 0, 2)} ₴/км</b>{n(a.trips) > 0 ? ` · ${f((n(a.earn) + n(a.tips)) / n(a.trips))} ₴ за поїздку` : ''}</div>
        </div>
      ))}
      <button className="btn ghost sm" style={{ marginBottom: 12 }} onClick={() => {
        const used = d.aggs.map((a) => a.name);
        addArr('aggs', blankAgg(S.aggNames.find((x) => !used.includes(x)) || 'Агрегатор'));
      }}>+ Агрегатор</button>

      <div className="card"><h3>Інші витрати за зміну</h3>
        {(d.expenses || []).map((x, i) => (
          <div key={i} className="row" style={{ marginBottom: 8 }}>
            <input className="input" style={{ flex: 2 }} placeholder="мийка, паркінг, СТО…" value={x.name} onChange={(e) => setArr('expenses', i, { name: e.target.value })} />
            <Inp style={{ flex: 1 }} placeholder="₴" value={x.sum} onChange={(e) => setArr('expenses', i, { sum: e.target.value })} />
            <button className="btn ghost" onClick={() => delArr('expenses', i)}><Icon n="x" size={16} /></button>
          </div>))}
        <button className="btn ghost sm" onClick={() => addArr('expenses', { name: '', sum: '' })}>+ Витрата</button>
      </div>

      <div className="card">
        <Fld label="Нотатка"><textarea className="input" rows={2} value={d.note} onChange={(e) => set({ note: e.target.value })} /></Fld>
        <label className="row small" style={{ cursor: 'pointer' }}>
          <input type="checkbox" checked={toMoney} onChange={(e) => setToMoney(e.target.checked)} />
          <span>Записати готівку ({uah(r.cash)}) як дохід «Уклон» у «Готівку»</span>
        </label>
        <div className="muted small" style={{ marginTop: 4 }}>Безготівкове і пальне приходять з Моно — їх не дублюю.</div>
      </div>
      <button className="btn pri block" onClick={save} disabled={busy}>{busy ? 'Зберігаю…' : 'Зберегти зміну'}</button>
      <button className="btn ghost block mt" onClick={onClose}>Скасувати</button>
    </>
  );
}
const Kpi = ({ k, v, u, bad }) => <div className="zm-kpi"><div className="muted small">{k}</div><div className={`num ${bad ? 'neg' : ''}`} style={{ fontWeight: 700 }}>{v} <span className="muted small" style={{ fontWeight: 400 }}>{u}</span></div></div>;

// Готівка зі зміни → операція «Уклон» у «Готівці»; баланс готівки коригується на різницю
async function syncCash(s, row, amount, day) {
  const cashAcc = (s.accounts || []).find((a) => a.kind === 'cash') || (s.accounts || []).find((a) => /готів/i.test(a.name));
  const cat = (s.categories || []).find((c) => c.name === 'Уклон');
  let old = 0;
  if (row?.tx_id) {
    const { data: tx } = await sb.from('transactions').select('id,amount,account_id').eq('id', row.tx_id).maybeSingle();
    if (tx) old = +tx.amount;
    if (!amount && tx) { await sb.from('transactions').delete().eq('id', tx.id); }
    if (amount && tx) await sb.from('transactions').update({ amount, occurred_at: new Date(day + 'T21:00:00').toISOString() }).eq('id', tx.id);
    if (!tx) row = { ...row, tx_id: null };
  }
  if (amount && !row?.tx_id) {
    const { data: tx, error } = await sb.from('transactions').insert({
      account_id: cashAcc?.id, category_id: cat?.id, amount, occurred_at: new Date(day + 'T21:00:00').toISOString(),
      description: 'Зміна Уклон (готівка)', source: 'manual',
    }).select('id').single();
    if (error) throw error;
    await sb.from('uklon_shifts').update({ tx_id: tx.id }).eq('id', row.id);
  } else if (!amount && row?.tx_id) {
    await sb.from('uklon_shifts').update({ tx_id: null }).eq('id', row.id);
  }
  const diff = (amount || 0) - old;
  if (cashAcc && diff) {
    const { data: acc } = await sb.from('accounts').select('balance').eq('id', cashAcc.id).single();
    await sb.from('accounts').update({ balance: +acc.balance + diff }).eq('id', cashAcc.id);
  }
}

/* ===================== СТАТИСТИКА ===================== */
function Stats({ rows, S, onOpen }) {
  const s = useStore();
  const [mode, setMode] = useState('month');
  const t = todayStr();
  const range = useMemo(() => {
    const d = new Date(t + 'T12:00:00');
    const iso = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
    if (mode === 'week') { const m = new Date(d); m.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return [iso(m), t]; }
    if (mode === 'month') return [t.slice(0, 7) + '-01', t];
    if (mode === 'prev') return [iso(new Date(d.getFullYear(), d.getMonth() - 1, 1)), iso(new Date(d.getFullYear(), d.getMonth(), 0))];
    return ['0000-01-01', '9999-12-31'];
  }, [mode, t]);
  const list = rows.filter((r) => r.day >= range[0] && r.day <= range[1]);
  const xs = list.map((r) => ({ r, x: rowSummary(r, S) }));
  const T = xs.reduce((a, { x }) => {
    for (const k of ['net', 'gross', 'fuelCost', 'other', 'liters', 'totalKm', 'paidKm', 'deadKm', 'workMin', 'orderMin', 'rides', 'reserve', 'taxSum', 'real', 'cash', 'tips']) a[k] = (a[k] || 0) + (x[k] || 0);
    return a;
  }, {});
  const hours = (T.workMin || 0) / 60;

  const byDay = {};
  xs.forEach(({ r, x }) => { const k = mode === 'all' ? r.day.slice(0, 7) : r.day; byDay[k] = (byDay[k] || 0) + x.net; });
  const chart = Object.keys(byDay).sort().map((k) => ({ label: mode === 'all' ? MONTHS_NOM[+k.slice(5, 7) - 1].slice(0, 3) : String(+k.slice(8)), v: Math.round(byDay[k]) }));
  const wd = {}, wdH = {};
  xs.forEach(({ r, x }) => { const k = new Date(r.day + 'T12:00:00').getDay(); wd[k] = (wd[k] || 0) + x.net; wdH[k] = (wdH[k] || 0) + x.hours; });
  const wdChart = [1, 2, 3, 4, 5, 6, 0].map((k) => ({ label: WD[k], v: wdH[k] ? Math.round(wd[k] / wdH[k]) : 0 }));
  const A = {};
  list.forEach((r) => (r.detail?.aggs || []).forEach((a) => {
    const k = a.name || '—'; A[k] ||= { earn: 0, tips: 0, km: 0, min: 0, trips: 0 };
    A[k].earn += n(a.earn); A[k].tips += n(a.tips) + n(a.bonus); A[k].km += n(a.km); A[k].min += n(a.min); A[k].trips += n(a.trips);
  }));

  // середня зміна за 90 днів → у прогноз
  const recent = rows.filter((r) => r.day >= new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10) && (r.detail || +r.hours > 0));
  const avgNet = recent.length ? recent.reduce((a, r) => a + rowSummary(r, S).real, 0) / recent.length : 0;
  const avgH = recent.length ? recent.reduce((a, r) => a + rowSummary(r, S).hours, 0) / recent.length : 0;
  const pushAvg = async () => {
    if (!confirm(`Записати в прогноз середню зміну ${uah(avgNet)} за ${f(avgH, 1)} год (було ${uah(s.params.avg_shift_net)} за ${s.params.avg_shift_hours} год)?`)) return;
    await s.setParams({ avg_shift_net: Math.round(avgNet), avg_shift_hours: Math.round(avgH * 10) / 10 });
    s.flash('Прогноз оновлено');
  };

  return (
    <>
      <div className="seg" style={{ display: 'flex', marginBottom: 12 }}>
        {[['week', 'Тиждень'], ['month', 'Місяць'], ['prev', 'Мин. міс.'], ['all', 'Все']].map(([k, l]) => (
          <button key={k} style={{ flex: 1 }} className={mode === k ? 'on' : ''} onClick={() => setMode(k)}>{l}</button>))}
      </div>
      {!list.length ? <div className="card muted">За цей період змін немає.</div> : <>
        <div className="card">
          <div className="muted small">Чистими за період · {list.length} змін · {hm(T.workMin)} на лінії</div>
          <div className="big num" style={{ fontSize: 28 }}>{uah(T.net)}</div>
          <div className="muted small num">{uah(T.gross)} брудними · {uah(T.fuelCost)} пальне · {uah(T.other)} інші витрати</div>
          <div className="zm-kpis">
            <Kpi k="Година робоча" v={f(hours ? T.net / hours : 0)} u="₴/год" />
            <Kpi k="Кілометр" v={f(T.totalKm ? T.net / T.totalKm : 0, 2)} u="₴/км" />
            <Kpi k="Середня зміна" v={uah(T.net / list.length)} u={hm(T.workMin / list.length)} />
            <Kpi k="Поїздок" v={f(T.rides)} u={`${f(hours ? T.rides / hours : 0, 1)} за год`} />
            <Kpi k="Порожняком" v={f(T.deadKm)} u={`км · ${f(T.totalKm ? T.deadKm / T.totalKm * 100 : 0)}%`} bad />
            <Kpi k="Зайнятість" v={f(T.workMin ? T.orderMin / T.workMin * 100 : 0)} u="% у замовл." />
          </div>
          <div className="between mt" style={{ borderTop: '1px solid var(--line)', paddingTop: 10 }}>
            <span className="small muted">Реальний прибуток<br />мінус ТО {uah(T.reserve)}{T.taxSum ? ` і податок ${uah(T.taxSum)}` : ''}</span>
            <b className={`num ${T.real >= 0 ? 'pos' : 'neg'}`} style={{ fontSize: 19 }}>{uah(T.real)}</b>
          </div>
        </div>
        <ChartCard title={`Чистий по ${mode === 'all' ? 'місяцях' : 'днях'}`} data={chart} color="#4338ca" />
        {wdChart.some((x) => x.v) && <ChartCard title="₴ за годину по днях тижня" data={wdChart} color="#0ea5e9" hint="Показує, які дні реально годують, а які ти просто відсиджуєш." />}
        {Object.keys(A).length > 0 && (
          <div className="card"><h3>Агрегатори</h3>
            <table className="zm-table"><thead><tr><th>Агрегатор</th><th>Заробіток</th><th>₴/км</th><th>₴/год у замовл.</th><th>Поїздок</th></tr></thead>
              <tbody>{Object.entries(A).map(([k, a]) => (
                <tr key={k}><td><b>{k}</b></td><td>{uah(a.earn + a.tips, { noCur: true })}</td><td>{f(a.km ? a.earn / a.km : 0, 2)}</td><td>{f(a.min ? (a.earn + a.tips) / (a.min / 60) : 0)}</td><td>{f(a.trips)}</td></tr>))}</tbody>
            </table>
          </div>)}
        <div className="card"><h3>Зміни періоду</h3>
          <table className="zm-table"><thead><tr><th>Дата</th><th>Год</th><th>Км</th><th>Чистий</th><th>₴/год</th></tr></thead>
            <tbody>{xs.map(({ r, x }) => (
              <tr key={r.id} onClick={() => r.detail && onOpen(r)} style={{ cursor: r.detail ? 'pointer' : 'default' }}>
                <td>{+r.day.slice(8)}.{r.day.slice(5, 7)} <span className="muted">{WD[new Date(r.day + 'T12:00:00').getDay()]}</span></td>
                <td>{hm(x.workMin)}</td><td>{f(x.totalKm)}</td><td><b>{f(x.net)}</b></td><td>{f(x.perHour)}</td></tr>))}</tbody>
          </table>
        </div>
      </>}
      {recent.length > 0 && (
        <div className="card"><h3>Прогноз планера</h3>
          <div className="small">За 90 днів: {recent.length} змін, у середньому <b>{uah(avgNet)}</b> реального прибутку за <b>{f(avgH, 1)} год</b>. У прогнозі зараз {uah(s.params.avg_shift_net)} за {s.params.avg_shift_hours} год.</div>
          <button className="btn sm mt" onClick={pushAvg}>Оновити прогноз реальними цифрами</button>
        </div>)}
    </>
  );
}
function ChartCard({ title, data, color, hint }) {
  return (
    <div className="card"><h3>{title}</h3>
      <div style={{ height: 150 }}>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} margin={{ left: 0, right: 0, top: 6, bottom: 0 }}>
            <XAxis dataKey="label" tick={{ fontSize: 10 }} axisLine={false} tickLine={false} interval="preserveStartEnd" />
            <Tooltip formatter={(v) => uah(v)} contentStyle={{ borderRadius: 10, fontSize: 12 }} />
            <RBar dataKey="v" radius={[3, 3, 0, 0]}>{data.map((x, i) => <Cell key={i} fill={x.v >= 0 ? color : '#dc2626'} />)}</RBar>
          </BarChart>
        </ResponsiveContainer>
      </div>
      {hint && <div className="muted small">{hint}</div>}
    </div>
  );
}

/* ===================== НАЛАШТУВАННЯ ===================== */
function Settings({ S }) {
  const s = useStore();
  const [v, setV] = useState({ consumption: S.consumption, reserve: S.reserve, tax: S.tax, fuelType: S.fuelType, station: S.station, aggNames: S.aggNames.join(', ') });
  const [p, setP] = useState({ station: S.station, fuel: S.fuelType, price: '', day: todayStr() });
  const [imp, setImp] = useState(null);
  const saveSet = async () => {
    await s.setParams({
      consumption_l100: n(v.consumption) || 6.5, maintenance_per_km: n(v.reserve),
      zmina: { ...(s.params.zmina || {}), tax: n(v.tax), fuelType: v.fuelType, station: v.station, aggNames: v.aggNames.split(',').map((x) => x.trim()).filter(Boolean) },
    });
    s.flash('Налаштування збережено');
  };
  const addPrice = async () => {
    if (!n(p.price)) return s.flash('Введи ціну', 'err');
    const { error } = await sb.from('uklon_fuel_prices').upsert({ station: p.station, fuel: p.fuel, day: p.day, price: n(p.price) }, { onConflict: 'user_id,station,fuel,day' });
    if (error) return s.flash(error.message, 'err');
    await s.reload(['fuelPrices']); setP({ ...p, price: '' }); s.flash('Ціну додано');
  };
  const exportCSV = () => {
    const head = ['Дата', 'Початок', 'Кінець', 'Год на лінії', 'Одометр км', 'Км порожн.', 'Пальне ₴', 'Брудний ₴', 'Чистий ₴', 'Реальний ₴', '₴/год', 'Поїздок', 'Готівка ₴', 'Нотатка'];
    const rows = [...(s.shifts || [])].sort((a, b) => (a.day < b.day ? -1 : 1)).map((r) => {
      const x = rowSummary(r, S);
      return [r.day, r.start_time || '', r.end_time || '', f(x.hours, 2), f(x.totalKm, 1), f(x.deadKm, 1), f(x.fuelCost, 2), f(x.gross, 2), f(x.net, 2), f(x.real, 2), f(x.perHour, 2), f(x.rides), f(x.cash, 2), (r.notes || '').replace(/[;\n]/g, ' ')];
    });
    download(`zmina-${todayStr()}.csv`, '﻿' + [head, ...rows].map((r) => r.join(';')).join('\r\n'), 'text/csv;charset=utf-8');
  };
  const prices = [...(s.fuelPrices || [])].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, 25);
  return (
    <>
      <div className="card"><h3>За замовчуванням</h3>
        <div className="zm-g2">
          <Fld label="Витрата, л/100 км"><Inp value={v.consumption} onChange={(e) => setV({ ...v, consumption: e.target.value })} /></Fld>
          <Fld label="Тип пального"><select className="input" value={v.fuelType} onChange={(e) => setV({ ...v, fuelType: e.target.value })}>{FUELS.map((o) => <option key={o}>{o}</option>)}</select></Fld>
          <Fld label="Заправка"><select className="input" value={v.station} onChange={(e) => setV({ ...v, station: e.target.value })}>{STATIONS.map((o) => <option key={o}>{o}</option>)}</select></Fld>
          <Fld label="Агрегатори (через кому)"><input className="input" value={v.aggNames} onChange={(e) => setV({ ...v, aggNames: e.target.value })} /></Fld>
        </div>
        <h3 className="mt">Справжня собівартість</h3>
        <div className="zm-g2">
          <Fld label="Резерв на ТО, ₴/км"><Inp value={v.reserve} onChange={(e) => setV({ ...v, reserve: e.target.value })} /></Fld>
          <Fld label="Податок з обороту, %"><Inp value={v.tax} onChange={(e) => setV({ ...v, tax: e.target.value })} /></Fld>
        </div>
        <div className="muted small" style={{ marginBottom: 10 }}>Витрата і резерв ТО спільні з прогнозом планера. Для дизельного Focus 1.6 реально 1,5–2 ₴/км. ФОП 3 група — 5%.</div>
        <button className="btn pri sm" onClick={saveSet}>Зберегти</button>
      </div>

      <div className="card"><h3>Ціни на пальне</h3>
        <div className="zm-g2">
          <Fld label="Заправка"><select className="input" value={p.station} onChange={(e) => setP({ ...p, station: e.target.value })}>{STATIONS.map((o) => <option key={o}>{o}</option>)}</select></Fld>
          <Fld label="Пальне"><select className="input" value={p.fuel} onChange={(e) => setP({ ...p, fuel: e.target.value })}>{FUELS.map((o) => <option key={o}>{o}</option>)}</select></Fld>
          <Fld label="Ціна, ₴"><Inp placeholder="0,00" value={p.price} onChange={(e) => setP({ ...p, price: e.target.value })} /></Fld>
          <Fld label="Дата"><input className="input" type="date" value={p.day} onChange={(e) => setP({ ...p, day: e.target.value })} /></Fld>
        </div>
        <button className="btn sm" onClick={addPrice}>Додати ціну</button>
        {prices.map((x) => (
          <div key={x.id} className="list-row"><span className="grow small">{x.station} · {x.fuel} · {prettyDate(x.day, false)}</span><b className="num">{f(+x.price, 2)} ₴</b>
            <button className="btn ghost" onClick={async () => { await s.remove('uklon_fuel_prices', x.id, ['fuelPrices']); }}><Icon n="x" size={14} /></button></div>))}
      </div>

      <div className="card"><h3>Дані</h3>
        <div className="muted small" style={{ marginBottom: 10 }}>Тепер усе в планері (Supabase) — окремі копії більше не потрібні. Стару «Зміну» можна перенести з її JSON-копії.</div>
        <button className="btn block" onClick={() => document.getElementById('zm-imp').click()}>Імпорт з копії «Зміни» (.json)</button>
        <input type="file" id="zm-imp" accept=".json,application/json" style={{ display: 'none' }} onChange={(e) => {
          const file = e.target.files[0]; e.target.value = ''; if (!file) return;
          file.text().then((t) => { try { const d = JSON.parse(t); if (!Array.isArray(d.shifts)) throw 0; setImp(d); } catch { s.flash('Файл не читається — це не копія «Зміни».', 'err'); } });
        }} />
        <button className="btn block mt" onClick={exportCSV}>Вивантажити таблицю (.csv)</button>
      </div>
      {imp && <ImportSheet d={imp} onClose={() => setImp(null)} />}
    </>
  );
}

function ImportSheet({ d, onClose }) {
  const s = useStore();
  const [useSet, setUseSet] = useState(true);
  const [busy, setBusy] = useState(false);
  const existing = new Set((s.shifts || []).map((r) => r.zmina_id).filter(Boolean));
  const fresh = d.shifts.filter((x) => !existing.has(x.id));
  const st = d.settings || {};
  const run = async () => {
    setBusy(true);
    try {
      let S = settingsFrom(s.params);
      if (useSet) {
        const patch = {
          consumption_l100: n(st.consumption) || S.consumption, maintenance_per_km: st.reserve == null ? S.reserve : n(st.reserve),
          zmina: { ...(s.params.zmina || {}), tax: n(st.tax), fuelType: st.fuelType || S.fuelType, station: st.station || S.station, aggNames: st.aggNames || S.aggNames },
        };
        const { error } = await sb.from('params').update(patch).eq('user_id', s.params.user_id); if (error) throw error;
        S = settingsFrom({ ...s.params, ...patch });
      }
      const prices = (d.prices || []).filter((p) => p.station && p.fuel && p.date && n(p.price)).map((p) => ({ station: p.station, fuel: p.fuel, day: p.date, price: n(p.price) }));
      const uniq = Object.values(Object.fromEntries(prices.map((p) => [`${p.station}|${p.fuel}|${p.day}`, p])));
      if (uniq.length) { const { error } = await sb.from('uklon_fuel_prices').upsert(uniq, { onConflict: 'user_id,station,fuel,day' }); if (error) throw error; }
      const rows = d.shifts.filter((x) => x.id && x.date).map((x) => toRow(x, S));
      const ins = rows.filter((r) => !existing.has(r.zmina_id));
      for (let i = 0; i < ins.length; i += 200) { const { error } = await sb.from('uklon_shifts').insert(ins.slice(i, i + 200)); if (error) throw error; }
      for (const r of rows.filter((x) => existing.has(x.zmina_id))) await sb.from('uklon_shifts').update(r).eq('zmina_id', r.zmina_id);
      await s.reload([...KEYS, 'params']);
      s.flash(`Імпортовано: ${ins.length} нових змін, ${rows.length - ins.length} оновлено, ${uniq.length} цін`);
      onClose();
    } catch (e) { s.flash(e.message || 'Помилка імпорту', 'err'); }
    setBusy(false);
  };
  return (
    <Sheet title="Імпорт з «Зміни»" onClose={onClose}>
      <div className="list-row"><span className="grow">Змін у копії</span><b>{d.shifts.length}</b></div>
      <div className="list-row"><span className="grow">З них нових</span><b>{fresh.length}</b></div>
      <div className="list-row"><span className="grow">Цін на пальне</span><b>{(d.prices || []).length}</b></div>
      <label className="row small mt" style={{ cursor: 'pointer' }}>
        <input type="checkbox" checked={useSet} onChange={(e) => setUseSet(e.target.checked)} />
        <span>Взяти налаштування з копії: витрата {st.consumption ?? '—'} л, ТО {st.reserve ?? '—'} ₴/км, податок {st.tax ?? 0}%</span>
      </label>
      <div className="muted small mt">Старі зміни не створюють операцій у «Грошах» — баланс готівки не зміниться.</div>
      <button className="btn pri block mt" onClick={run} disabled={busy}>{busy ? 'Імпортую…' : 'Імпортувати'}</button>
    </Sheet>
  );
}
