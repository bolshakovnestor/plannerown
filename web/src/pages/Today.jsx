import { useEffect, useMemo, useState } from 'react';
import { useStore } from '../lib/store.jsx';
import { sb } from '../lib/supa.js';
import { Icon, Md, Ring } from '../ui.jsx';
import TaskRow from '../components/TaskRow.jsx';
import TaskEditor from '../components/TaskEditor.jsx';
import MonthPlan from '../components/MonthPlan.jsx';
import { nextDue, safeToSpend } from '../lib/forecast.js';
import { uah, todayStr, addDays, habitDueToday, habitStreak } from '../lib/util.js';
import { DAY_ITEMS, dayScore, phaseOf, programWeek, weekDays, weekScore, todayBlock, trackOf, progLabel } from '../lib/program.js';

export function monthStats(s) {
  const m = todayStr().slice(0, 7);
  const cats = Object.fromEntries((s.categories || []).map((c) => [c.id, c]));
  let spent = 0, income = 0;
  const byCat = {};
  for (const t of s.transactions || []) {
    if (!t.occurred_at?.startsWith(m)) continue;
    const c = cats[t.category_id];
    if (c?.kind === 'transfer') continue;
    const v = Number(t.amount) * (t.currency === 'USD' ? +s.params.usd_rate : 1);
    if (v > 0) income += v; else { spent -= v; byCat[t.category_id] = (byCat[t.category_id] || 0) - v; }
  }
  const budget = (s.categories || []).filter((c) => c.kind === 'expense').reduce((a, c) => a + (+c.monthly_budget || 0), 0);
  return { spent, income, budget, byCat };
}

export function upcomingPayments(s, days = 7) {
  const now = new Date();
  const lim = new Date(); lim.setDate(lim.getDate() + days);
  return (s.debts || []).filter((d) => d.is_active && d.kind !== 'credit_line')
    .map((d) => ({ d, date: nextDue(d, now) })).filter((x) => x.date && x.date <= lim)
    .sort((a, b) => a.date - b.date);
}

const HABIT_ICON = (n) => (/молит/i.test(n) ? '🙏' : /біблі|читан/i.test(n) ? '📖' : /церкв/i.test(n) ? '⛪' : /сповід/i.test(n) ? '🕊' : '✓');
const DOW = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Нд'];

// Логічний день: до 05:00 ще «вчора» (як у боті)
function logicalToday() {
  const d = new Date();
  return d.getHours() < 5 ? addDays(todayStr(), -1) : todayStr();
}

export default function Today({ go }) {
  const s = useStore();
  const [edit, setEdit] = useState(null);
  const [brief, setBrief] = useState(null);
  const [briefOpen, setBriefOpen] = useState(false);
  const today = todayStr();
  const lday = logicalToday();

  useEffect(() => {
    sb.from('ai_messages').select('content,created_at').eq('role', 'brief').order('created_at', { ascending: false }).limit(1)
      .then(({ data }) => setBrief(data?.[0] || null));
  }, []);

  const days = s.fpDays || [];
  const todayRow = days.find((r) => r.day === lday) || {};
  const phase = phaseOf(lday);
  const week = Math.max(1, programWeek(s.params.fp_start, lday));
  const wScore = weekScore(days, lday);
  const wDays = weekDays(lday);
  const block = todayBlock(lday);
  const growSphere = (s.spheres || []).find((x) => x.name === 'Ріст');

  const open = useMemo(() => (s.tasks || []).filter((t) => t.status === 'todo' && t.due_date && t.due_date <= today && t.sphere_id !== growSphere?.id)
    .sort((a, b) => (a.due_date < today ? 0 : 1) - (b.due_date < today ? 0 : 1) || a.priority - b.priority || String(a.due_time || '99').localeCompare(String(b.due_time || '99'))), [s.tasks, today, growSphere]);
  const weekEnd = wDays[6];
  const growTasks = (s.tasks || []).filter((t) => growSphere && t.sphere_id === growSphere.id && t.due_date && t.due_date <= weekEnd && (t.status === 'todo' || t.completed_at?.slice(0, 10) >= wDays[0]))
    .sort((a, b) => a.due_date.localeCompare(b.due_date));
  const doneToday = (s.tasks || []).filter((t) => t.status === 'done' && t.completed_at?.slice(0, 10) === today).length;

  const habits = (s.habits || []).filter((h) => h.is_active && habitDueToday(h))
    .filter((h) => !(h.schedule === 'monthly' && (s.habitLogs || []).some((l) => l.habit_id === h.id && l.day.slice(0, 7) === today.slice(0, 7) && l.day !== today)));

  const sts = safeToSpend({ categories: s.categories, transactions: s.transactions, params: s.params });
  const pay = upcomingPayments(s, 3)[0];

  const d = new Date();
  const hello = d.getHours() < 5 ? 'Вже ніч' : d.getHours() < 12 ? 'Доброго ранку' : d.getHours() < 18 ? 'Привіт' : 'Добрий вечір';
  const briefLines = (brief?.content || '').split('\n').filter((l) => l.trim() && !/^\*\*(Ранковий бриф|Огляд тижня)/.test(l));
  const briefIsToday = brief && brief.created_at.slice(0, 10) >= addDays(today, -1);
  const score = dayScore(todayRow);
  const late = d.getHours() >= 23 || d.getHours() < 5;

  return (
    <>
      <div className="top">
        <div><h1>{hello}, бро</h1><div className="sub">{d.toLocaleDateString('uk-UA', { weekday: 'long', day: 'numeric', month: 'long' })}</div></div>
        <div className="row" style={{ gap: 0 }}>
          <button className="btn ghost" onClick={() => go('claude')} aria-label="Claude"><Icon n="claude" /></button>
          <button className="btn ghost" onClick={() => go('settings')} aria-label="Налаштування"><Icon n="gear" /></button>
        </div>
      </div>

      <div className="hero grow-hero">
        <div className="between">
          <div>
            <div className="l">Тиждень {week} · Фаза {phase.n}: {phase.name}</div>
            <div className="v num">{wScore}<span style={{ fontSize: 20, opacity: .7 }}>/28</span></div>
            <div className="s">{phase.focus}</div>
          </div>
          <Ring pct={wScore / 28} size={70} stroke={7}>{Math.round((wScore / 28) * 100)}%</Ring>
        </div>
        <div className="wdots">
          {wDays.map((x, i) => {
            const r = days.find((y) => y.day === x);
            const sc = dayScore(r);
            return <div key={x} className={`wd ${x === lday ? 'now' : ''} ${x > lday ? 'fut' : ''}`}><i style={{ opacity: x > lday ? .25 : .25 + sc * .1875 }}>{x > lday ? '' : sc}</i><span>{DOW[i]}</span></div>;
          })}
        </div>
      </div>

      <MonthPlan go={go} />

      <div className="sec-title"><span>День · {score}/4</span><span className="muted small">{late ? 'Відміть і спати' : 'Тапни, коли виконав'}</span></div>
      <div className="tiles">
        {DAY_ITEMS.map((it) => (
          <button key={it.k} className={`tile ${todayRow[it.k] ? 'on' : ''}`} onClick={() => s.toggleDay(it.k, lday)}>
            <span className="ic">{todayRow[it.k] ? '✓' : it.icon}</span>
            <b>{it.label}</b><span className="h">{it.hint}</span>
          </button>
        ))}
      </div>

      <div className="card block-card" onClick={() => go(block.track ? `grow?learn=${block.track}` : 'grow')}>
        <div className="row">
          <span style={{ fontSize: 24 }}>{block.track ? trackOf(block.track).icon : '🌱'}</span>
          <div className="grow"><div className="muted small">Сьогодні за програмою</div><b>{block.text}</b></div>
          <Icon n="right" size={20} />
        </div>
      </div>

      {(s.fpItems || []).filter((i) => i.status === 'doing').slice(0, 2).map((it) => (
        <div key={it.id} className="card block-card" onClick={() => go(`study?id=${it.id}`)}>
          <div className="row">
            <span style={{ fontSize: 24 }}>🎧</span>
            <div className="grow" style={{ minWidth: 0 }}><div className="muted small">Щоденник опрацювання</div><b className="ellipsis" style={{ display: 'block' }}>{it.title}</b>{progLabel(it) && <div className="muted small">{progLabel(it)}</div>}</div>
            <Icon n="mic" size={20} />
          </div>
        </div>
      ))}

      {growTasks.length > 0 && (<>
        <div className="sec-title"><span>Завдання тижня</span><span className="muted small">{growTasks.filter((t) => t.status === 'done').length}/{growTasks.length}</span></div>
        <div className="card">{growTasks.map((t) => <TaskRow key={t.id} t={t} onOpen={setEdit} showDate={t.due_date !== today} />)}</div>
      </>)}

      <div className="sec-title"><span>Справи</span><button className="btn ghost sm" onClick={() => go('plan')}>{open.length > 4 ? `Усі (${open.length})` : 'План'}</button></div>
      <div className="card">
        {open.slice(0, 4).map((t) => <TaskRow key={t.id} t={t} onOpen={setEdit} showDate={t.due_date !== today} />)}
        {!open.length && <div className="muted">{doneToday ? `Усе на сьогодні зроблено: ${doneToday} ✓` : 'На сьогодні порожньо. Натисни 🎙 і скажи, що плануєш.'}</div>}
      </div>

      {habits.length > 0 && (<>
        <div className="sec-title"><span>Віра</span></div>
        <div className="habits">
          {habits.map((h) => {
            const on = (s.habitLogs || []).some((l) => l.habit_id === h.id && l.day === today);
            const st = habitStreak(h, s.habitLogs);
            return (
              <button key={h.id} className={`habit ${on ? 'on' : ''}`} onClick={() => s.toggleHabit(h, today)}>
                <span className="c">{on ? '✓' : HABIT_ICON(h.name)}</span>
                <span className="n">{h.name}</span>
                {st > 1 && <span className="st">🔥 {st}</span>}
              </button>
            );
          })}
        </div>
      </>)}

      <div className="money-strip" onClick={() => go('money')}>
        <div className="grow">
          <div className="muted small">{sts.today < 0 ? 'Понад норму сьогодні' : 'Можна витратити сьогодні'}</div>
          <b className={`num ${sts.today < 0 ? 'neg' : ''}`}>{uah(Math.abs(sts.today))}</b>
        </div>
        {pay && <div style={{ textAlign: 'right' }}><div className="muted small">Платіж {pay.date.toLocaleDateString('uk-UA', { day: 'numeric', month: 'short' })}</div><b className="num">{uah(pay.d.monthly_payment)}</b></div>}
        <Icon n="right" size={18} />
      </div>

      {briefIsToday && briefLines.length > 0 && (
        <div className="brief" onClick={() => setBriefOpen(!briefOpen)}>
          <Md text={(briefOpen ? briefLines : briefLines.slice(0, 2)).join('\n')} />
          {briefLines.length > 2 && <div className="muted small">{briefOpen ? 'Згорнути' : 'Бриф повністю…'}</div>}
        </div>
      )}

      {edit && <TaskEditor task={edit.id ? edit : null} defaults={{ due_date: today }} onClose={() => setEdit(null)} />}
    </>
  );
}
