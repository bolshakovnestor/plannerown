import { useEffect, useState } from 'react';
import { fn } from '../lib/supa.js';
import { Bar, Icon } from '../ui.jsx';
import { uah } from '../lib/util.js';

const KEY = 'month-plan-cache';
const MONTHS = ['січня', 'лютого', 'березня', 'квітня', 'травня', 'червня', 'липня', 'серпня', 'вересня', 'жовтня', 'листопада', 'грудня'];

// План місяця по підробітках: Уклон (записані зміни) і учні (уроки й оплати з Мурлі).
export default function MonthPlan({ go, onShifts }) {
  const [d, setD] = useState(() => { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { return null; } });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const load = async () => {
    setBusy(true); setErr('');
    try {
      const r = await fn('assistant', { action: 'month_plan', sync: true });
      setD(r);
      try { localStorage.setItem(KEY, JSON.stringify(r)); } catch { /* */ }
    } catch (e) { setErr(e.message); }
    setBusy(false);
  };
  useEffect(() => { load(); }, []);

  const u = d?.uklon, t = d?.tutor;
  const mLabel = d?.month ? `до кінця ${MONTHS[+d.month.slice(5, 7) - 1]}` : '';

  return (
    <div className="card">
      <h3>План місяця <span className="muted small">{mLabel}{u ? ` · ${u.daysLeft} дн` : ''}</span>
        <button className="btn ghost sm act" onClick={load} disabled={busy} aria-label="Оновити"><Icon n="refresh" size={15} />{busy ? '…' : ''}</button></h3>
      {!d && !err && <div className="muted small">Рахую…</div>}
      {err && <div className="muted small">Не вдалось оновити: {err}</div>}

      {u && (
        <div className="env" onClick={() => (onShifts ? onShifts() : go && go('money?shifts'))}>
          <div className="between"><span className="small"><b>🚕 Уклон</b> <span className="muted">· {u.shifts} змін, {u.hours} год</span></span>
            <span className="num">{uah(u.done)}<span className="muted small"> / {uah(u.target)}</span></span></div>
          <div style={{ marginTop: 6 }}><Bar value={u.done} max={u.target} tone={u.done >= u.target ? 'ok' : 'warn'} /></div>
          <div className="muted small" style={{ marginTop: 4 }}>
            {u.left > 0
              ? <>Лишилось <b>{uah(u.left)}</b> ≈ <b>{u.needShifts}</b> змін (~{u.needHours} год, ~{u.perWeek} год/тиж) · ≈{uah(u.perHour)}/год</>
              : <>План виконано ✓</>}
            {' · '}<span style={{ textDecoration: 'underline' }}>записати зміну</span>
          </div>
        </div>
      )}

      {t && t.ok && (
        <div className="env" style={{ cursor: 'default' }}>
          <div className="between"><span className="small"><b>📚 Учні</b> <span className="muted">· {t.lessonsDone} уроків, {t.hoursDone} год</span></span>
            <span className="num">{uah(t.earned)}<span className="muted small"> / {uah(t.target)}</span></span></div>
          <div style={{ marginTop: 6 }}><Bar value={t.earned} max={t.target} tone={t.forecast >= t.target ? 'ok' : 'warn'} /></div>
          <div className="muted small" style={{ marginTop: 4 }}>
            У розкладі ще {t.plannedLeft} уроків ({t.plannedHours} год) на {uah(t.plannedValue)} → прогноз <b>{uah(t.forecast)}</b>.{' '}
            {t.gap > 0
              ? <>Бракує <b>{uah(t.gap)}</b> ≈ <b>{t.extraLessons}</b> уроків понад розклад.</>
              : <>План закривається розкладом ✓</>}
          </div>
          <div className="muted small">Оплат за місяць: {uah(t.paid)}{t.missed ? ` · скасовано без оплати: ${t.missed}` : ''} · уроки відмічай у Мурлі</div>
        </div>
      )}
      {t && !t.ok && <div className="muted small">Учні: ціль {uah(t.target)} — дані з Мурлі зараз недоступні.</div>}
    </div>
  );
}
