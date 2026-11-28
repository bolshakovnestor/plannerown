// «Зміна» — облік чистого заробітку в таксі. Розрахунки 1:1 з офлайн-версії (bolshakovnestor/zmina).
export const FUELS = ['Дизель', 'А-95', 'А-95 преміум', 'А-92', 'Газ (LPG)'];
export const STATIONS = ['ОККО', 'WOG', 'UPG', 'Amic', 'SOCAR', 'Shell', 'БРСМ-Нафта', 'Авіас', 'KLO', 'Укрнафта', 'Інша'];
export const WD = ['Нд', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];

export const n = (v) => { const x = parseFloat(String(v ?? '').replace(',', '.')); return Number.isFinite(x) ? x : 0; };
export const f = (v, d = 0) => (Number.isFinite(v) ? v : 0).toFixed(d).replace('.', ',');
export const toMin = (t) => { if (!t || !t.includes(':')) return null; const [h, m] = t.split(':'); return n(h) * 60 + n(m); };
export const hm = (mins) => { if (!Number.isFinite(mins) || mins <= 0) return '0:00'; const h = Math.floor(mins / 60), m = Math.round(mins % 60); return `${h}:${m < 10 ? '0' : ''}${m}`; };
export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

// Налаштування Зміни зберігаються в params: витрата і резерв ТО — спільні з планером
export const settingsFrom = (p) => {
  const z = p?.zmina || {};
  return {
    consumption: n(p?.consumption_l100) || 6.5,
    reserve: p?.maintenance_per_km == null ? 1.5 : n(p.maintenance_per_km),
    tax: n(z.tax),
    fuelType: z.fuelType || 'Дизель',
    station: z.station || 'ОККО',
    aggNames: z.aggNames?.length ? z.aggNames : ['Uklon', 'Bolt'],
  };
};

export function priceFor(prices, station, fuel, date) {
  const c = (prices || []).filter((p) => p.station === station && p.fuel === fuel);
  if (!c.length) return null;
  const before = c.filter((p) => p.day <= date).sort((a, b) => (a.day < b.day ? 1 : -1));
  if (before.length) return +before[0].price;
  return +c.sort((a, b) => (a.day < b.day ? 1 : -1))[0].price;
}

export const blankAgg = (name = 'Uklon') => ({ name, earn: '', tips: '', bonus: '', cash: '', km: '', min: '', trips: '' });

export function blankShift(S, date) {
  return {
    id: uid(), date, start: '', end: '', breaks: [], odoStart: '', odoEnd: '',
    consumption: S.consumption, fuelType: S.fuelType, station: S.station, fuelPrice: '',
    aggs: [blankAgg(S.aggNames[0] || 'Uklon')], expenses: [], note: '',
  };
}

export function calc(s, S) {
  const r = {};
  const aggs = s.aggs || [];
  const sum = (k) => aggs.reduce((a, x) => a + n(x[k]), 0);
  r.totalKm = Math.max(0, n(s.odoEnd) - n(s.odoStart));
  r.paidKm = sum('km');
  r.deadKm = r.totalKm - r.paidKm;
  r.load = r.totalKm > 0 ? r.paidKm / r.totalKm : 0;
  r.liters = r.totalKm / 100 * n(s.consumption);
  r.fuelCost = r.liters * n(s.fuelPrice);
  r.rides = sum('trips'); r.earn = sum('earn'); r.tips = sum('tips'); r.bonus = sum('bonus'); r.cash = sum('cash');
  r.gross = r.earn + r.tips + r.bonus;
  r.other = (s.expenses || []).reduce((a, x) => a + n(x.sum), 0);
  r.net = r.gross - r.fuelCost - r.other;
  r.reserve = r.totalKm * n(S.reserve);
  r.taxSum = r.gross * n(S.tax) / 100;
  r.real = r.net - r.reserve - r.taxSum;
  const st = toMin(s.start), en = toMin(s.end);
  let span = 0;
  if (st != null && en != null) { span = en - st; if (span <= 0) span += 1440; }
  let br = 0;
  (s.breaks || []).forEach((b) => { const a = toMin(b.from), c = toMin(b.to); if (a == null || c == null) return; let d = c - a; if (d < 0) d += 1440; br += d; });
  r.spanMin = span; r.breakMin = Math.min(br, span); r.workMin = Math.max(0, span - r.breakMin);
  r.orderMin = sum('min');
  r.busy = r.workMin > 0 ? r.orderMin / r.workMin : 0;
  r.hours = r.workMin / 60;
  r.perHour = r.hours > 0 ? r.net / r.hours : 0;
  r.perHourReal = r.hours > 0 ? r.real / r.hours : 0;
  r.perKm = r.totalKm > 0 ? r.net / r.totalKm : 0;
  r.avgRide = r.rides > 0 ? (r.earn + r.tips) / r.rides : 0;
  r.fuelShare = r.gross > 0 ? r.fuelCost / r.gross : 0;
  return r;
}

export function warnings(s, r) {
  const w = [];
  if (n(s.odoEnd) <= n(s.odoStart)) w.push({ t: 'err', m: 'Одометр на кінці має бути більший за початок.' });
  if (r.paidKm > r.totalKm + 0.5) w.push({ t: 'err', m: `Км за замовленнями (${f(r.paidKm, 1)}) більші за км по одометру (${f(r.totalKm, 1)}). Перевір цифри.` });
  if (r.orderMin > r.workMin + 2 && r.workMin > 0) w.push({ t: 'err', m: 'Час за замовленнями більший за час на лінії. Перевір перерви.' });
  if (!n(s.fuelPrice)) w.push({ t: 'warn', m: 'Ціна пального = 0. Пальне не враховане в чистому.' });
  if (r.load > 0 && r.load < 0.4) w.push({ t: 'warn', m: `Завантаження ${f(r.load * 100, 0)}% — більше половини км порожняком.` });
  return w;
}

// Рядок для таблиці uklon_shifts. net = реальний прибуток (після пального, витрат, ТО і податку) — як і раніше в планері.
export function toRow(s, S) {
  const r = calc(s, S);
  const round = (v) => Math.round(v * 100) / 100;
  return {
    zmina_id: s.id, day: s.date, start_time: s.start || null, end_time: s.end || null,
    hours: round(r.hours), km: round(r.totalKm), empty_km: round(r.deadKm),
    gross: round(r.gross), net_fuel: round(r.net), fuel_cost: round(r.fuelCost),
    net: round(r.real), cash: round(r.cash), rides: Math.round(r.rides),
    notes: s.note || null, detail: s,
  };
}

// Зведення для рядків без деталей (старі записи / Telegram-чекін)
export function rowSummary(row, S) {
  if (row.detail) { const r = calc(row.detail, S); return { ...r, legacy: false }; }
  return {
    legacy: true, net: n(row.net_fuel ?? row.net), real: n(row.net), gross: n(row.gross), hours: n(row.hours),
    workMin: n(row.hours) * 60, totalKm: n(row.km), deadKm: n(row.empty_km), paidKm: n(row.km) - n(row.empty_km),
    perHour: n(row.hours) ? n(row.net) / n(row.hours) : 0, rides: n(row.rides), fuelCost: n(row.fuel_cost), cash: n(row.cash),
    reserve: 0, taxSum: 0, liters: 0, orderMin: 0, tips: 0, other: 0,
  };
}
