// Програма вільної людини: фази, треки, підрахунок балів.
import { addDays, todayStr } from './util.js';

export const PHASES = [
  { n: 0, name: 'Енергія', from: '2026-12-04', to: '2027-01-03', focus: 'Сон, телефон, рух', gate: '20 з 28 ночей по 6,5+ год; розваги ≤ 10 год/тиж' },
  { n: 1, name: 'Фундамент', from: '2027-01-04', to: '2027-07-31', focus: 'Подушка $700, гроші на цілі, +3 учні, теорія 4–5 год/тиж, китайська', gate: 'Весілля без нових кредитів; репетиторство ≥ 10 год/тиж' },
  { n: 2, name: 'Ресурс', from: '2027-08-01', to: '2028-12-31', focus: 'Звільнені ~10 тис./міс — на автокредит; посада; перші платні Murrly', gate: 'Автокредит закрито або < 30 тис.; подушка 3 міс; HSK 4' },
  { n: 3, name: 'Незалежність', from: '2029-01-01', to: '2029-12-31', focus: 'Вихід з Uklon, продукт ≥ ⅓ доходу, подушка 6 міс', gate: 'Цілі 2029' },
];

export const TRACKS = [
  { k: 'core', name: 'Ядро «Свобода»', icon: '🕊', when: 'Ср, 45 хв + аудіо', color: '#7c3aed' },
  { k: 'quant', name: 'Кількісне мислення', icon: '📈', when: 'Пн, 45 хв', color: '#0d9488' },
  { k: 'nego', name: 'Переговори й риторика', icon: '🤝', when: 'На роботі, журнал', color: '#d97706' },
  { k: 'product', name: 'Продукт і AI', icon: '🛠', when: 'Сб, 1,5 год', color: '#2563eb' },
  { k: 'chinese', name: 'Китайська', icon: '🀄', when: 'Вт, Чт по 45 хв + 10 хв карток', color: '#dc2626' },
];
export const trackOf = (k) => TRACKS.find((t) => t.k === k) || TRACKS[0];

export const DAY_ITEMS = [
  { k: 'sleep_ok', label: 'Сон', hint: 'ліг до 00:45', icon: '😴' },
  { k: 'move', label: 'Рух', hint: '20+ хв', icon: '🏃' },
  { k: 'program', label: 'Програма', hint: 'блок дня', icon: '📚' },
  { k: 'fun_ok', label: 'Розваги', hint: '≤ 1 год', icon: '📵' },
];

// Що робити сьогодні за програмою (з січня — розклад тижня)
const WEEK_PLAN = { 1: 'Кількісне мислення — 45 хв', 2: 'Китайська — 45 хв', 3: 'Ядро: читання й нотатки — 45 хв', 4: 'Китайська — 45 хв', 5: 'Вихідний від програми', 6: 'Продукт і AI (Murrly) — 1,5 год', 0: 'Есе 30 хв + огляд тижня 20 хв' };
export function todayBlock(date = todayStr()) {
  const ph = phaseOf(date);
  if (ph.n === 0) return { text: 'Фаза 0: тільки сон, телефон і рух', track: null };
  const dow = new Date(date + 'T12:00:00').getDay();
  const track = { 1: 'quant', 2: 'chinese', 3: 'core', 4: 'chinese', 6: 'product' }[dow] || null;
  return { text: WEEK_PLAN[dow], track };
}

export const dayScore = (r) => (r?.sleep_ok ? 1 : 0) + (r?.move ? 1 : 0) + (r?.program ? 1 : 0) + (r?.fun_ok ? 1 : 0);
export const mondayOf = (d) => { const x = new Date(d + 'T12:00:00'); return addDays(d, -((x.getDay() + 6) % 7)); };

export function phaseOf(date = todayStr()) {
  return PHASES.find((p) => date >= p.from && date <= p.to) || (date < PHASES[0].from ? PHASES[0] : PHASES[PHASES.length - 1]);
}
export function programWeek(start, date = todayStr()) {
  const s = mondayOf(start || PHASES[0].from);
  return Math.floor((new Date(mondayOf(date) + 'T12:00:00') - new Date(s + 'T12:00:00')) / 6048e5) + 1;
}
export function weekDays(date = todayStr()) {
  const m = mondayOf(date);
  return Array.from({ length: 7 }, (_, i) => addDays(m, i));
}
export function weekScore(days, date = todayStr()) {
  const set = new Set(weekDays(date));
  return (days || []).filter((r) => set.has(r.day)).reduce((s, r) => s + dayScore(r), 0);
}
// Бали за останні n тижнів (найстаріший першим)
export function weeksHistory(days, n = 8, date = todayStr()) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = addDays(mondayOf(date), -7 * i);
    out.push({ week: d, score: weekScore(days, d) });
  }
  return out;
}
export const phqLabel = (s) => (s <= 4 ? 'мінімальний' : s <= 9 ? 'легкий' : s <= 14 ? 'помірний' : s <= 19 ? 'помірно тяжкий' : 'тяжкий');

// Прогрес матеріалу: хвилини аудіо → «1:20 з 5:30 · 24%»
export const hm = (m) => `${Math.floor((m || 0) / 60)}:${String(Math.round((m || 0) % 60)).padStart(2, '0')}`;
export const parseHM = (s) => {
  const v = String(s || '').trim().replace(',', '.');
  if (!v) return null;
  if (v.includes(':')) { const [h, m] = v.split(':'); return (parseInt(h, 10) || 0) * 60 + (parseInt(m, 10) || 0); }
  const n = parseFloat(v);
  return isFinite(n) ? Math.round(n * 60) : null; // число без «:» — години
};
export const progLabel = (it) => (it.total_min ? `${hm(it.done_min)} з ${hm(it.total_min)} · ${it.progress || 0}%`
  : it.progress ? `${it.progress}%` : '');
