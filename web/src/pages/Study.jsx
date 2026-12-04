import { useEffect, useRef, useState } from 'react';
import { useStore } from '../lib/store.jsx';
import { sb, grow } from '../lib/supa.js';
import { Icon, Md, Sheet, Bar } from '../ui.jsx';
import { useSpeech } from '../components/Capture.jsx';
import { trackOf, hm, parseHM } from '../lib/program.js';
import { todayStr, addDays } from '../lib/util.js';

const QUICK = [
  ['❓ Перевір мене', 'quiz'],
  ['🛠 Як застосувати', 'apply'],
  ['📋 Підсумуй', 'summary'],
];
const STATUS = { todo: 'Не почато', doing: 'В процесі', done: 'Готово' };

const dayLabel = (d) => (d === todayStr() ? 'Сьогодні' : d === addDays(todayStr(), -1) ? 'Вчора'
  : new Date(d + 'T12:00:00').toLocaleDateString('uk-UA', { weekday: 'short', day: 'numeric', month: 'long' }));

export default function Study({ go }) {
  const s = useStore();
  const id = new URLSearchParams(window.location.hash.split('?')[1] || '').get('id');
  const item = (s.fpItems || []).find((i) => i.id === id);
  const [msgs, setMsgs] = useState(null);
  const draftKey = `study-draft-${id}`;
  const [text, setTextRaw] = useState(() => { try { return localStorage.getItem(draftKey) || ''; } catch { return ''; } });
  const setText = (v) => setTextRaw((prev) => {
    const nv = typeof v === 'function' ? v(prev) : v;
    try { if (nv) localStorage.setItem(draftKey, nv); else localStorage.removeItem(draftKey); } catch { /* */ }
    return nv;
  });
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState('log');
  const [edit, setEdit] = useState(false);
  const end = useRef(null);
  // Чернетки: кожен надиктований шматок — окрема «бульбашка», яку можна виправити; надсилаються разом за кнопкою
  const dKey = `study-drafts-${id}`;
  const [drafts, setDraftsRaw] = useState(() => { try { return JSON.parse(localStorage.getItem(dKey) || '[]'); } catch { return []; } });
  const setDrafts = (v) => setDraftsRaw((prev) => {
    const nv = typeof v === 'function' ? v(prev) : v;
    try { if (nv.length) localStorage.setItem(dKey, JSON.stringify(nv)); else localStorage.removeItem(dKey); } catch { /* */ }
    return nv;
  });
  const addDraft = (t) => { const v = String(t || '').trim(); if (v) setDrafts((d) => [...d, { id: Date.now() + Math.random(), text: v }]); };
  const sp = useSpeech(addDraft, (m) => s.flash(m, 'err'), { via: 'grow', maxSec: 600 });

  const load = async () => {
    const { data } = await sb.from('fp_study').select('*').eq('item_id', id).order('created_at').limit(300);
    setMsgs(data || []);
  };
  useEffect(() => { if (id) load(); }, [id]); // eslint-disable-line
  useEffect(() => { if (tab === 'log') end.current?.scrollIntoView({ behavior: 'smooth' }); }, [msgs?.length, busy, tab]);

  if (!item) return (<><div className="top"><button className="btn ghost" onClick={() => go('grow?tab=learn')}><Icon n="left" />Назад</button></div><div className="card muted">Матеріал не знайдено.</div></>);

  const t = trackOf(item.track);
  const days = new Set((msgs || []).filter((m) => m.role === 'user').map((m) => m.day)).size;
  const wroteToday = (msgs || []).some((m) => m.role === 'user' && m.day === todayStr());

  const pending = [...drafts.map((d) => d.text.trim()), text.trim()].filter(Boolean);
  const send = async (mode = 'entry') => {
    if (busy) return;
    const body = mode === 'entry' ? pending.join('\n\n') : '';
    if (mode === 'entry' && !body) return;
    sp.stop(); setBusy(true);
    const shown = mode === 'entry' ? body : QUICK.find((q) => q[1] === mode)[0];
    setMsgs((m) => [...(m || []), { id: 'tmp' + Date.now(), role: 'user', content: shown, day: todayStr() }]);
    const saved = { drafts, text };
    if (mode === 'entry') { setDrafts([]); setText(''); }
    try {
      const r = await grow('study', { item_id: id, text: body, mode });
      if (r?.progress && (r.progress.done_min !== (item.done_min || 0) || r.progress.progress !== (item.progress || 0)))
        s.flash(r.progress.total_min ? `Прогрес: ${hm(r.progress.done_min)} з ${hm(r.progress.total_min)} · ${r.progress.progress}%` : `Прогрес: ${r.progress.progress}%`);
      await Promise.all([load(), s.reload(['fpItems', 'fpDays'])]);
    } catch (e) {
      s.flash(e.message + ' — чернетки повернув, спробуй ще раз', 'err'); await load();
      if (mode === 'entry') { setDrafts(saved.drafts); setText(saved.text); }
    }
    setBusy(false);
  };

  // Групування записів за днями
  const groups = [];
  for (const m of msgs || []) {
    const g = groups[groups.length - 1];
    if (!g || g.day !== m.day) groups.push({ day: m.day, items: [m] }); else g.items.push(m);
  }

  return (
    <>
      <div className="top study-top">
        <button className="btn ghost" onClick={() => go('grow?tab=learn')} aria-label="Назад"><Icon n="left" /></button>
        <div className="grow" style={{ minWidth: 0 }}>
          <div className="ellipsis" style={{ fontWeight: 700, fontSize: 18 }}>{item.title}</div>
          <div className="muted small ellipsis">{t.icon} {item.author || t.name} · {STATUS[item.status]} · днів: {days}</div>
        </div>
        <button className="btn ghost" onClick={() => setEdit(true)} aria-label="Налаштування матеріалу"><Icon n="gear" size={20} /></button>
      </div>

      <div className="card" style={{ padding: '10px 14px', marginBottom: 10, cursor: 'pointer' }} onClick={() => setEdit(true)}>
        <div className="between small"><span>🎧 {item.total_min ? `${hm(item.done_min)} з ${hm(item.total_min)}` : 'Скажи в записі тривалість, напр. «з 5:30»'}</span><b>{item.progress || 0}%</b></div>
        <Bar value={item.progress || 0} max={100} tone="ok" />
      </div>

      <div className="seg seg-wide" style={{ marginBottom: 12 }}>
        <button className={tab === 'log' ? 'on' : ''} onClick={() => setTab('log')}>Щоденник</button>
        <button className={tab === 'sum' ? 'on' : ''} onClick={() => setTab('sum')}>Конспект</button>
      </div>

      {tab === 'sum' && (
        <div style={{ paddingBottom: 30 }}>
          <div className="card lesson">
            {item.summary ? <Md text={item.summary} /> : <div className="muted">Конспект з'явиться після першого запису. Claude оновлює його після кожної розмови.</div>}
            {item.summary_at && <div className="muted small mt">Оновлено {new Date(item.summary_at).toLocaleString('uk-UA', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</div>}
          </div>
          {item.notes && <div className="card"><div className="f">Мої нотатки</div><div style={{ whiteSpace: 'pre-wrap' }}>{item.notes}</div></div>}
          <button className="btn block" onClick={() => send('quiz').then(() => setTab('log'))} disabled={busy || !item.summary}>❓ Перевір мене за конспектом</button>
        </div>
      )}

      {tab === 'log' && (
        <div style={{ paddingBottom: 110 }}>
          {msgs && !msgs.length && (
            <div className="card study-empty">
              <div style={{ fontSize: 30 }}>🎧</div>
              <b>Послухав — розкажи</b>
              <div className="small muted">Натисни мікрофон і своїми словами перекажи, що запам'ятав і що зачепило. Claude поправить, якщо щось зрозумів не так, зв'яже з твоїм життям і поставить питання. Конспект збиратиметься сам.</div>
            </div>
          )}
          {groups.map((g) => (
            <div key={g.day}>
              <div className="day-sep"><span>{dayLabel(g.day)}</span></div>
              {g.items.map((m) => <div key={m.id} className={`msg ${m.role}`}>{m.role === 'user' ? m.content : <Md text={m.content} />}</div>)}
            </div>
          ))}
          {drafts.length > 0 && <div className="day-sep"><span>Чернетка · ще не надіслано</span></div>}
          {drafts.map((d, i) => (
            <div key={d.id} className="msg user draft">
              <textarea className="draft-in" rows={Math.min(12, Math.max(2, Math.ceil(d.text.length / 34)))} value={d.text}
                onChange={(e) => setDrafts((all) => all.map((x) => (x.id === d.id ? { ...x, text: e.target.value } : x)))} />
              <div className="draft-bar"><span>{i + 1}/{drafts.length} · тапни, щоб виправити</span>
                <button onClick={() => setDrafts((all) => all.filter((x) => x.id !== d.id))} aria-label="Видалити шматок"><Icon n="trash" size={15} /></button></div>
            </div>
          ))}
          {sp.busy && <div className="msg user draft muted">Розпізнаю запис…</div>}
          {busy && <div className="msg assistant muted">Claude читає й думає…</div>}
          <div ref={end} />
        </div>
      )}

      {tab === 'log' && (
        <div className="composer nonav"><div className="in col">
          {pending.length > 0 && !busy && (
            <button className="btn pri block" style={{ marginBottom: 6 }} disabled={sp.rec || sp.busy} onClick={() => send()}>
              <Icon n="send" size={18} /> Надіслати Claude{pending.length > 1 ? ` · ${pending.length} частини` : ''}
            </button>
          )}
          {!busy && !pending.length && !sp.failed && !sp.busy && !sp.rec && (msgs || []).length > 0 && (
            <div className="chips" style={{ marginBottom: 6 }}>
              {QUICK.map(([l, mode]) => <button key={mode} className="chip" onClick={() => send(mode)}>{l}</button>)}
            </div>
          )}
          {sp.failed && !sp.busy && (
            <button className="btn block" style={{ marginBottom: 6 }} onClick={sp.retry}>🔁 Розпізнати запис ще раз</button>
          )}
          <div className="in">
            {sp.supported && <button className={`btn ${sp.rec ? 'pri' : ''}`} style={{ height: 48, width: 48, padding: 0, flex: 'none', ...(sp.rec ? { background: 'var(--bad)', borderColor: 'var(--bad)' } : null) }} disabled={sp.busy || busy} onClick={() => (sp.rec ? sp.stop() : sp.start())} aria-label="Надиктувати"><Icon n="mic" size={22} /></button>}
            <textarea className="input" rows={1} value={text + (sp.interim ? ' ' + sp.interim : '')}
              placeholder={sp.status || (drafts.length ? 'Надиктуй ще або допиши…' : wroteToday ? 'Відповідай або додай ще…' : 'Що запам\'ятав і скільки хв?')}
              onChange={(e) => setText(e.target.value)} />
            <button className="btn" style={{ height: 48, width: 48, padding: 0, flex: 'none' }} disabled={busy || !text.trim()} onClick={() => { addDraft(text); setText(''); }} aria-label="Додати до чернетки"><Icon n="plus" size={20} /></button>
          </div>
        </div></div>
      )}

      {edit && <ItemEdit item={item} onClose={() => setEdit(false)} />}
    </>
  );
}

function ItemEdit({ item, onClose }) {
  const s = useStore();
  const [f, setF] = useState({ title: item.title, author: item.author || '', status: item.status, progress: item.progress || 0, notes: item.notes || '',
    total: item.total_min ? hm(item.total_min) : '', done: item.done_min ? hm(item.done_min) : '' });
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const tot = parseHM(f.total), dn = parseHM(f.done);
  const auto = tot ? Math.min(100, Math.round(((dn || 0) / tot) * 100)) : null;
  const save = async () => {
    const st = f.status;
    const { total, done, ...rest } = f;
    const pct = st === 'done' ? 100 : auto ?? (Number(f.progress) || 0);
    await s.update('fp_items', item.id, { ...rest, total_min: tot, done_min: tot ? Math.min(dn || 0, tot) : (dn || 0), progress: pct, done_at: st === 'done' ? (item.done_at || new Date().toISOString()) : null }, 'fpItems');
    if (st === 'done' && item.status !== 'done') s.celebrate('Опрацьовано!', `«${item.title}» — закрито.`, '📚');
    onClose();
  };
  return (
    <Sheet title="Матеріал" onClose={onClose}>
      <div className="field"><label className="f">Назва</label><input className="input" value={f.title} onChange={set('title')} /></div>
      <div className="grid2">
        <div className="field"><label className="f">Автор</label><input className="input" value={f.author} onChange={set('author')} /></div>
        <div className="field"><label className="f">Статус</label><select className="input" value={f.status} onChange={set('status')}>
          <option value="todo">Не почато</option><option value="doing">В процесі</option><option value="done">Готово</option></select></div>
      </div>
      <div className="grid2">
        <div className="field"><label className="f">Тривалість (год:хв)</label><input className="input" inputMode="decimal" placeholder="5:30" value={f.total} onChange={set('total')} /></div>
        <div className="field"><label className="f">Прослухав (год:хв)</label><input className="input" inputMode="decimal" placeholder="1:20" value={f.done} onChange={set('done')} /></div>
      </div>
      {auto !== null
        ? <div className="field"><label className="f">Прогрес: {auto}% — рахується з хвилин</label><Bar value={auto} max={100} tone="ok" /></div>
        : <div className="field"><label className="f">Прогрес: {f.progress}% (для книги без тривалості)</label><input type="range" className="slider" min="0" max="100" step="5" value={f.progress} onChange={set('progress')} /></div>}
      <div className="field"><label className="f">Мої нотатки й цитати</label><textarea className="input" rows={5} value={f.notes} onChange={set('notes')} /></div>
      <div className="row"><button className="btn pri grow" onClick={save}>Зберегти</button>
        <button className="btn danger" onClick={async () => { if (confirm('Видалити матеріал разом зі щоденником?')) { await s.remove('fp_items', item.id, 'fpItems'); onClose(); window.location.hash = 'grow?tab=learn'; } }}><Icon n="trash" size={18} /></button></div>
    </Sheet>
  );
}
