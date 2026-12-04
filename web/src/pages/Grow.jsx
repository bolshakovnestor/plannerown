import { useEffect, useMemo, useState } from 'react';
import { useStore } from '../lib/store.jsx';
import { sb, grow } from '../lib/supa.js';
import { Icon, Md, Sheet, Bar } from '../ui.jsx';
import { todayStr, addDays, uah } from '../lib/util.js';
import { PHASES, TRACKS, trackOf, phaseOf, weeksHistory, dayScore, phqLabel, mondayOf, progLabel } from '../lib/program.js';

const TABS = [['plan', 'Програма'], ['learn', 'Навчання'], ['zh', 'Китайська'], ['review', 'Огляди']];
const query = () => new URLSearchParams(window.location.hash.split('?')[1] || '');

export default function Grow({ go }) {
  const q = query();
  const [tab, setTab] = useState(q.get('learn') ? 'learn' : q.get('tab') || localStorage.getItem('grow-tab') || 'plan');
  useEffect(() => { localStorage.setItem('grow-tab', tab); }, [tab]);
  return (
    <>
      <div className="top"><div><h1>Ріст</h1><div className="sub">Програма вільної людини</div></div></div>
      <div className="seg seg-wide" style={{ marginBottom: 12 }}>
        {TABS.map(([k, l]) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>)}
      </div>
      {tab === 'plan' && <PlanTab />}
      {tab === 'learn' && <LearnTab focus={q.get('learn')} go={go} />}
      {tab === 'zh' && <ChineseTab />}
      {tab === 'review' && <ReviewTab />}
    </>
  );
}

// ---------- Програма ----------
function PlanTab() {
  const s = useStore();
  const today = todayStr();
  const cur = phaseOf(today);
  const start = s.params.fp_start || PHASES[0].from;
  const weeksIn = Math.max(1, Math.min(8, Math.ceil((new Date(today) - new Date(mondayOf(start))) / 6048e5) || 1));
  const hist = weeksHistory(s.fpDays, weeksIn, today);
  const checks = s.fpChecks || [];
  const last = checks[checks.length - 1];
  const [phq, setPhq] = useState('');
  const from14 = start > addDays(today, -13) ? start : addDays(today, -13);
  const span = Math.max(1, Math.round((new Date(today) - new Date(from14)) / 864e5) + 1);
  const days14 = (s.fpDays || []).filter((r) => r.day >= from14 && r.day <= today);
  const sleepPct = Math.round(100 * days14.filter((r) => r.sleep_ok).length / span);
  const moveN = days14.filter((r) => r.move).length;
  const debtNow = (s.debts || []).filter((d) => d.is_active).reduce((a, d) => a + +d.balance, 0);
  const booksDone = (s.fpItems || []).filter((i) => i.status === 'done' && i.kind === 'book').length;

  const savePhq = async () => {
    const v = Number(phq);
    if (!(v >= 0 && v <= 27)) return s.flash('Бал PHQ-9 — від 0 до 27', 'err');
    await s.insert('fp_checks', { kind: 'phq9', score: v, taken_on: today }, 'fpChecks');
    setPhq(''); s.flash('Записав');
  };

  return (
    <>
      <div className="sec-title"><span>Тижні програми</span><span className="muted small">бали з 28</span></div>
      <div className="card">
        <div className="wbars" style={{ gridTemplateColumns: `repeat(${Math.max(hist.length, 4)}, 1fr)` }}>
          {hist.map((w) => (
            <div key={w.week} className="wb"><div className="col"><i style={{ height: `${(w.score / 28) * 100}%` }} /></div><b>{w.score}</b><span>{new Date(w.week + 'T12:00:00').toLocaleDateString('uk-UA', { day: 'numeric', month: 'numeric' })}</span></div>
          ))}
        </div>
        <div className="grid3 mt">
          <div className="kpi"><div className="l">Сон {span} дн</div><div className="v">{sleepPct}%</div></div>
          <div className="kpi"><div className="l">Рух {span} дн</div><div className="v">{moveN}×</div></div>
          <div className="kpi"><div className="l">Книжок</div><div className="v">{booksDone}</div></div>
        </div>
      </div>

      <div className="sec-title"><span>Фази до 2029</span></div>
      <div className="card">
        {PHASES.map((p) => {
          const done = today > p.to, now = p.n === cur.n;
          return (
            <div key={p.n} className={`phase ${now ? 'now' : ''} ${done ? 'done' : ''}`}>
              <div className="pn">{done ? '✓' : p.n}</div>
              <div className="grow">
                <div className="between"><b>{p.name}</b><span className="muted small">{fmtD(p.from)} – {fmtD(p.to)}</span></div>
                <div className="small">{p.focus}</div>
                <div className="small muted">Ворота: {p.gate}</div>
              </div>
            </div>
          );
        })}
      </div>

      <div className="sec-title"><span>Ціль 2029</span></div>
      <div className="card">
        <Goal label="Борги" now={uah(debtNow)} goal="0 ₴" pct={+s.params.debt_start_total ? 1 - debtNow / +s.params.debt_start_total : 0} />
        <Goal label="Сон 7+ год (ліг до 00:45)" now={`${sleepPct}% ночей`} goal="90%+" pct={sleepPct / 90} />
        <Goal label="Читання" now={`${booksDone} книжок`} goal="12 на рік" pct={booksDone / 12} />
        <div className="muted small mt">Подушка, продукт і китайська з'являться тут, коли почнеться фаза 1.</div>
      </div>

      <div className="sec-title"><span>Настрій (PHQ-9)</span><a className="small" href="https://screening.mhanational.org/screening-tools/depression/" target="_blank" rel="noreferrer">Пройти тест</a></div>
      <div className="card">
        {last && <div className="between"><div><div className="big">{last.score}<span className="muted" style={{ fontSize: 15 }}> / 27</span></div><div className="small">{phqLabel(last.score)} · {fmtD(last.taken_on)}</div></div>
          <div className="phq-hist">{checks.slice(-6).map((c) => <span key={c.id} title={c.taken_on}>{c.score}</span>)}</div></div>}
        <div className="small muted mt">Раз на місяць, 1-го числа. Якщо до 31.01 бал не нижче 10 — наступний крок: сімейний лікар.</div>
        <div className="row mt"><input className="input" inputMode="numeric" placeholder="Новий бал 0–27" value={phq} onChange={(e) => setPhq(e.target.value)} /><button className="btn pri" onClick={savePhq}>Зберегти</button></div>
      </div>
    </>
  );
}
const fmtD = (d) => { const [y, m, dd] = d.split('-'); return `${+dd}.${m}.${y.slice(2)}`; };
function Goal({ label, now, goal, pct }) {
  return (
    <div style={{ marginBottom: 10 }}>
      <div className="between small"><span>{label}</span><span className="num"><b>{now}</b> <span className="muted">→ {goal}</span></span></div>
      <Bar value={Math.max(0, Math.min(1, pct || 0))} max={1} tone="ok" />
    </div>
  );
}

// ---------- Навчання ----------
const STATUS = { todo: ['Не почато', 'grey'], doing: ['В процесі', ''], done: ['Готово', 'ok'] };
const NEXT = { todo: 'doing', doing: 'done', done: 'todo' };
const KIND = { book: '📖', course: '🎓', exam: '🎯', practice: '✍️' };

function LearnTab({ focus, go }) {
  const s = useStore();
  const [open, setOpen] = useState(focus || null);
  const [busy, setBusy] = useState(null);
  const [lesson, setLesson] = useState(null);
  const [item, setItem] = useState(null);
  useEffect(() => { if (focus) setTimeout(() => document.getElementById(`tr-${focus}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50); }, [focus]);

  const newLesson = async (track) => {
    setBusy(track);
    try { const r = await grow('lesson', { track }); await s.reload(['fpLessons']); setLesson(r.lesson); }
    catch (e) { s.flash(e.message, 'err'); }
    setBusy(null);
  };
  const cycle = async (it) => {
    const st = NEXT[it.status];
    await s.update('fp_items', it.id, { status: st, done_at: st === 'done' ? new Date().toISOString() : null, progress: st === 'done' ? 100 : it.progress }, 'fpItems');
    if (st === 'done') s.celebrate('Готово!', `«${it.title}» — закрито.`, it.kind === 'book' ? '📚' : '🎯');
  };

  const doing = (s.fpItems || []).filter((i) => i.status === 'doing');
  return (
    <>
      {doing.length > 0 && (<>
        <div className="sec-title"><span>Зараз опрацьовую</span></div>
        {doing.map((it) => (
          <button key={it.id} className="card now-item" onClick={() => go(`study?id=${it.id}`)}>
            <span style={{ fontSize: 26 }}>{trackOf(it.track).icon}</span>
            <div className="grow" style={{ textAlign: 'left', minWidth: 0 }}><b className="ellipsis" style={{ display: 'block' }}>{it.title}</b><span className="muted small">{[it.author || trackOf(it.track).name, progLabel(it)].filter(Boolean).join(' · ')}</span></div>
            <Icon n="right" size={18} />
          </button>
        ))}
        <div className="sec-title"><span>Усі треки</span></div>
      </>)}
      {TRACKS.map((t) => {
        const items = (s.fpItems || []).filter((i) => i.track === t.k);
        const lessons = (s.fpLessons || []).filter((l) => l.track === t.k);
        const done = items.filter((i) => i.status === 'done').length;
        const isOpen = open === t.k;
        return (
          <div key={t.k} id={`tr-${t.k}`} className="card track" style={{ borderLeft: `4px solid ${t.color}` }}>
            <div className="between" onClick={() => setOpen(isOpen ? null : t.k)} style={{ cursor: 'pointer' }}>
              <div className="row"><span style={{ fontSize: 22 }}>{t.icon}</span><div><b>{t.name}</b><div className="muted small">{t.when}</div></div></div>
              <div className="row"><span className="tag grey">{done}/{items.length}</span><span style={{ display: 'inline-flex', transform: isOpen ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }}><Icon n="right" size={18} /></span></div>
            </div>
            {isOpen && (<>
              <button className="btn pri block mt" disabled={!!busy} onClick={() => newLesson(t.k)}>{busy === t.k ? 'Claude готує урок… (~30 с)' : '✨ Новий урок від Claude'}</button>
              {lessons.length > 0 && <div className="mt"><div className="f">Уроки</div>{lessons.slice(0, 5).map((l) => (
                <div key={l.id} className="list-row" onClick={() => setLesson(l)} style={{ cursor: 'pointer' }}>
                  <span>{l.status === 'checked' ? '✅' : '📝'}</span><div className="grow ellipsis">{l.topic}</div><span className="muted small">{new Date(l.created_at).toLocaleDateString('uk-UA', { day: 'numeric', month: 'short' })}</span>
                </div>))}</div>}
              <div className="mt">
                <div className="f">Матеріали · тапни назву — щоденник</div>
                {items.map((it) => (
                  <div key={it.id} className="list-row">
                    <span>{KIND[it.kind] || '•'}</span>
                    <div className="grow" onClick={() => go(`study?id=${it.id}`)} style={{ cursor: 'pointer' }}>
                      <div className={it.status === 'done' ? 'muted' : ''}>{it.title}</div>
                      <div className="muted small">{[it.author, progLabel(it), it.summary ? '📓 є конспект' : '', it.phase > 1 ? `фаза ${it.phase}` : ''].filter(Boolean).join(' · ') || 'Відкрити щоденник'}</div>
                    </div>
                    <button className={`tag ${STATUS[it.status][1]}`} style={{ border: 0, cursor: 'pointer' }} onClick={() => cycle(it)}>{STATUS[it.status][0]}</button>
                  </div>
                ))}
                <button className="btn ghost sm mt" onClick={() => setItem({ track: t.k, kind: 'book', title: '', author: '', notes: '' })}><Icon n="plus" size={16} /> Додати матеріал</button>
              </div>
            </>)}
          </div>
        );
      })}
      {lesson && <LessonSheet lesson={lesson} onClose={() => setLesson(null)} />}
      {item && <ItemSheet item={item} onClose={() => setItem(null)} />}
    </>
  );
}

function LessonSheet({ lesson: l0, onClose }) {
  const s = useStore();
  const l = (s.fpLessons || []).find((x) => x.id === l0.id) || l0;
  const [ans, setAns] = useState(l.user_answer || '');
  const [busy, setBusy] = useState(false);
  const check = async () => {
    if (!ans.trim()) return;
    setBusy(true);
    try { await grow('check', { id: l.id, answer: ans }); await s.reload(['fpLessons']); }
    catch (e) { s.flash(e.message, 'err'); }
    setBusy(false);
  };
  return (
    <Sheet title={l.topic || 'Урок'} onClose={onClose}>
      <div className="tag" style={{ marginBottom: 8 }}>{trackOf(l.track).icon} {trackOf(l.track).name}</div>
      <div className="lesson"><Md text={l.content} /></div>
      <div className="exercise"><b>Завдання</b><Md text={l.exercise} /></div>
      <label className="f mt">Твоя відповідь</label>
      <textarea className="input" rows={5} value={ans} onChange={(e) => setAns(e.target.value)} placeholder="Пиши або надиктуй з клавіатури" />
      <button className="btn pri block mt" disabled={busy || !ans.trim()} onClick={check}>{busy ? 'Claude перевіряє…' : l.feedback ? 'Перевірити ще раз' : 'Перевірити'}</button>
      {l.feedback && <div className="feedback mt"><Md text={l.feedback} /></div>}
      {!l.feedback && <button className="btn ghost block mt" onClick={async () => { await s.update('fp_lessons', l.id, { status: 'answered', user_answer: ans }, 'fpLessons'); onClose(); }}>Зробив на папері — закрити без перевірки</button>}
    </Sheet>
  );
}

function ItemSheet({ item, onClose }) {
  const s = useStore();
  const [f, setF] = useState({ title: item.title || '', author: item.author || '', kind: item.kind || 'book', notes: item.notes || '', progress: item.progress || 0 });
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const save = async () => {
    if (!f.title.trim()) return;
    const row = { ...f, progress: Number(f.progress) || 0 };
    if (item.id) await s.update('fp_items', item.id, row, 'fpItems');
    else await s.insert('fp_items', { ...row, track: item.track, sort: 99 }, 'fpItems');
    onClose();
  };
  return (
    <Sheet title={item.id ? 'Матеріал' : 'Новий матеріал'} onClose={onClose}>
      <div className="field"><label className="f">Назва</label><input className="input" value={f.title} onChange={set('title')} /></div>
      <div className="grid2">
        <div className="field"><label className="f">Автор</label><input className="input" value={f.author} onChange={set('author')} /></div>
        <div className="field"><label className="f">Тип</label><select className="input" value={f.kind} onChange={set('kind')}>
          <option value="book">Книжка</option><option value="course">Курс</option><option value="exam">Іспит</option><option value="practice">Практика</option></select></div>
      </div>
      <div className="field"><label className="f">Прогрес: {f.progress}%</label><input type="range" className="slider" min="0" max="100" step="5" value={f.progress} onChange={set('progress')} /></div>
      <div className="field"><label className="f">Нотатки, думки, цитати</label><textarea className="input" rows={6} value={f.notes} onChange={set('notes')} /></div>
      <div className="row"><button className="btn pri grow" onClick={save}>Зберегти</button>
        {item.id && <button className="btn danger" onClick={async () => { await s.remove('fp_items', item.id, 'fpItems'); onClose(); }}><Icon n="trash" size={18} /></button>}</div>
    </Sheet>
  );
}

// ---------- Китайська ----------
const GAPS = [1, 2, 4, 8, 16, 32, 64];
function ChineseTab() {
  const s = useStore();
  const today = todayStr();
  const cards = s.fpCards || [];
  const due = useMemo(() => cards.filter((c) => c.due <= today), [cards, today]);
  const [i, setI] = useState(0);
  const [show, setShow] = useState(false);
  const [topic, setTopic] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(0);
  const c = due[i];

  const answer = async (ok) => {
    const box = ok ? Math.min(c.box + 1, GAPS.length - 1) : 0;
    const next = addDays(today, ok ? GAPS[c.box] : 1);
    await sb.from('fp_cards').update({ box, due: next }).eq('id', c.id);
    setShow(false); setDone(done + 1);
    if (i + 1 >= due.length) { await s.reload(['fpCards']); setI(0); } else setI(i + 1);
  };
  const gen = async () => {
    setBusy(true);
    try { const r = await grow('cards', { topic, n: 10 }); await s.reload(['fpCards']); s.flash(`Додано карток: ${r.added}`); setTopic(''); }
    catch (e) { s.flash(e.message, 'err'); }
    setBusy(false);
  };

  return (
    <>
      <div className="grid3" style={{ marginBottom: 12 }}>
        <div className="kpi"><div className="l">На сьогодні</div><div className="v">{due.length}</div></div>
        <div className="kpi"><div className="l">Пройдено</div><div className="v">{done}</div></div>
        <div className="kpi"><div className="l">Усього</div><div className="v">{cards.length}</div></div>
      </div>
      {c ? (
        <div className="card zh-card" onClick={() => !show && setShow(true)}>
          <div className="zh">{c.front}</div>
          {show ? (<>
            <div className="py">{c.pinyin}</div>
            <div className="tr">{c.back}</div>
            <div className="grid2 mt">
              <button className="btn" onClick={(e) => { e.stopPropagation(); answer(false); }}>Не знав</button>
              <button className="btn ok" onClick={(e) => { e.stopPropagation(); answer(true); }}>Знав</button>
            </div>
          </>) : <div className="muted mt">Тапни, щоб побачити відповідь</div>}
        </div>
      ) : <div className="card muted">{cards.length ? 'На сьогодні все. 加油!' : 'Карток ще нема — згенеруй перші 10 нижче.'}</div>}

      <div className="sec-title"><span>Нові картки (HSK 3)</span></div>
      <div className="card">
        <input className="input" placeholder="Тема: закупівлі, переговори, числа, дорога…" value={topic} onChange={(e) => setTopic(e.target.value)} />
        <button className="btn pri block mt" disabled={busy} onClick={gen}>{busy ? 'Генерую…' : '+10 карток від Claude'}</button>
      </div>
    </>
  );
}

// ---------- Огляди ----------
function ReviewTab() {
  const s = useStore();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(0);
  const list = s.fpWeekly || [];
  const make = async () => {
    setBusy(true);
    try { await grow('weekly'); await s.reload(['fpWeekly']); setOpen(0); }
    catch (e) { s.flash(e.message, 'err'); }
    setBusy(false);
  };
  return (
    <>
      <button className="btn pri block" disabled={busy} onClick={make}>{busy ? 'Claude аналізує тиждень…' : 'Огляд цього тижня зараз'}</button>
      <div className="muted small mt" style={{ marginBottom: 12 }}>Автоматично щонеділі о 20:00 — приходить і в Telegram.</div>
      {list.map((w, idx) => (
        <div key={w.id} className="card" onClick={() => setOpen(open === idx ? -1 : idx)}>
          <div className="between"><b>Тиждень з {fmtD(w.week_start)}</b><span className="tag">{w.score}/28</span></div>
          {open === idx && <div className="mt lesson"><Md text={w.text} /></div>}
        </div>
      ))}
      {!list.length && <div className="card muted">Оглядів ще нема. Перший буде в неділю 6 грудня о 20:00.</div>}
    </>
  );
}

export { dayScore };
