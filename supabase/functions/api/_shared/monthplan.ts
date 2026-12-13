// План місяця по підробітках: Уклон (зміни з uklon_shifts) і учні (уроки й оплати з Мурлі).
import { SupabaseClient } from "npm:@supabase/supabase-js@2.45.4";
import { cfg, localNow } from "./core.ts";

const r0 = (v: number) => Math.round(v);

function monthBounds(today: string) {
  const y = +today.slice(0, 4), m = +today.slice(5, 7);
  const start = `${today.slice(0, 7)}-01`;
  const nextY = m === 12 ? y + 1 : y, nextM = m === 12 ? 1 : m + 1;
  const end = `${nextY}-${String(nextM).padStart(2, "0")}-01`;
  const prevY = m === 1 ? y - 1 : y, prevM = m === 1 ? 12 : m - 1;
  const prev = `${prevY}-${String(prevM).padStart(2, "0")}-01`;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const daysLeft = last - +today.slice(8, 10) + 1;
  return { start, end, prev, daysLeft, last };
}

export function uklonPlan(streams: any[], shifts: any[], p: any, today: string) {
  const s = streams.find((x) => x.kind === "taxi" && x.status !== "stopped");
  if (!s) return null;
  const { daysLeft } = monthBounds(today);
  const target = Number(s.income_real) || 0;
  const done = shifts.reduce((a, x) => a + (Number(x.net) || 0), 0);
  const hours = shifts.reduce((a, x) => a + (Number(x.hours) || 0), 0);
  const shift = Number(p.avg_shift_net) || 1000;
  const perHour = hours > 0 ? done / hours : shift / Number(p.avg_shift_hours || 4.7);
  const left = Math.max(0, target - done);
  return {
    target, done: r0(done), hours: Math.round(hours * 10) / 10, shifts: shifts.length, left: r0(left),
    needShifts: Math.ceil(left / shift), needHours: Math.round((left / perHour) * 10) / 10,
    perWeek: Math.round((left / perHour / Math.max(1, daysLeft / 7)) * 10) / 10, perHour: r0(perHour), daysLeft,
  };
}

async function murrlyFetch(db: SupabaseClient, from: string, to: string) {
  const [url, key, secret] = await Promise.all([cfg(db, "murrly_url"), cfg(db, "murrly_key"), cfg(db, "murrly_secret")]);
  if (!url || !key || !secret) return null;
  const r = await fetch(`${url}/rest/v1/rpc/planner_month_stats`, {
    method: "POST",
    headers: { apikey: key, Authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ p_secret: secret, p_from: `${from}T00:00:00+02:00`, p_to: `${to}T00:00:00+02:00` }),
  });
  if (!r.ok) return null;
  return await r.json() as { lessons: any[]; payments: any[] };
}

// Оплати з Мурлі → транзакції планера (без подвійного обліку):
// спершу шукаємо надходження з Моно на ту ж суму ±3 дні і позначаємо його; не знайшли — додаємо окремою транзакцією.
async function syncPayments(db: SupabaseClient, uid: string, st: any, payments: any[]) {
  if (!payments.length) return 0;
  const stream = st.streams.find((x: any) => x.kind === "side" && /репет|учн|англ/i.test(x.name)) || st.streams.find((x: any) => x.kind === "side");
  const cat = st.categories.find((c: any) => c.name === "Сайд-проєкти") || st.categories.find((c: any) => c.kind === "income" && /сайд|репет/i.test(c.name));
  const cash = st.accounts.find((a: any) => a.kind === "cash");
  const transfer = new Set(st.categories.filter((c: any) => c.kind === "transfer" || /зарплат|уклон/i.test(c.name)).map((c: any) => c.id));
  const minAt = new Date(Math.min(...payments.map((p) => +new Date(p.at))) - 4 * 864e5).toISOString();
  const { data: txs } = await db.from("transactions").select("id,amount,occurred_at,description,category_id,mono_id,source")
    .eq("user_id", uid).gte("occurred_at", minAt).gt("amount", 0);
  const all = txs || [];
  let n = 0;
  for (const p of payments) {
    if ((p.currency || "UAH") !== "UAH") continue;
    const tag = `[Мурлі ${String(p.id).slice(0, 8)}]`;
    if (all.some((t) => t.mono_id === `murrly:${p.id}` || (t.description || "").includes(tag))) continue;
    const amt = Number(p.amount);
    const at = +new Date(p.at);
    {
      // спосіб у Мурлі буває неточний (готівку кладуть через термінал, «банка» приходить на картку) — шукаємо збіг для будь-якого
      const m = all.find((t) => t.source === "mono" && Number(t.amount) === amt && !transfer.has(t.category_id)
        && !/\[Мурлі /.test(t.description || "") && Math.abs(+new Date(t.occurred_at) - at) <= 3 * 864e5);
      if (m) {
        const desc = `${m.description || ""} ${tag}`.trim();
        await db.from("transactions").update({ description: desc, category_id: cat?.id ?? m.category_id, stream_id: stream?.id ?? null }).eq("id", m.id);
        m.description = desc; n++;
        continue;
      }
      if (p.method === "card" && Date.now() - at < 3 * 864e5) continue; // ще може прийти з Моно
    }
    const how = p.method === "cash" ? "готівка" : p.method === "jar" ? "банка" : "картка";
    const ins = {
      user_id: uid, account_id: p.method === "cash" ? cash?.id ?? null : null, category_id: cat?.id ?? null, stream_id: stream?.id ?? null,
      amount: amt, currency: "UAH", occurred_at: p.at, description: `Учень ${p.student || ""}: оплата (${how}) ${tag}`.replace(/\s+/g, " "),
      source: "murrly", mono_id: `murrly:${p.id}`,
    };
    const { error } = await db.from("transactions").insert(ins);
    if (!error) { all.push({ ...ins, id: "", description: ins.description } as any); n++; }
  }
  return n;
}

export async function tutorPlan(db: SupabaseClient, uid: string, st: any, today: string, opts: { sync?: boolean } = {}) {
  const s = st.streams.find((x: any) => x.kind === "side" && /репет|учн|англ/i.test(x.name));
  if (!s) return null;
  const { start, end, prev, daysLeft } = monthBounds(today);
  const target = Number(s.income_real) || 0;
  let data: any = null;
  try { data = await murrlyFetch(db, opts.sync ? prev : start, end); } catch { data = null; }
  if (!data) return { target, ok: false };
  const inMonth = (iso: string) => iso.slice(0, 10) >= start;
  const lessons = (data.lessons || []).filter((l: any) => inMonth(l.at));
  const val = (l: any) => (Number(l.price) || 0) * (Number(l.charge) || 0) / 100;
  const doneL = lessons.filter((l: any) => l.status === "done" || ((Number(l.charge) || 0) > 0 && l.status !== "planned"));
  const earned = doneL.reduce((a: number, l: any) => a + val(l), 0);
  const hoursDone = doneL.reduce((a: number, l: any) => a + (Number(l.min) || 0) / 60, 0);
  const nowIso = new Date().toISOString();
  const planned = lessons.filter((l: any) => l.status === "planned" && l.at >= nowIso);
  const plannedValue = planned.reduce((a: number, l: any) => a + (Number(l.price) || 0), 0);
  const plannedHours = planned.reduce((a: number, l: any) => a + (Number(l.min) || 0) / 60, 0);
  const missed = lessons.filter((l: any) => /cancelled/.test(l.status) && !(Number(l.charge) > 0)).length;
  const priced = lessons.filter((l: any) => Number(l.price) > 0);
  const avgPrice = priced.length ? priced.reduce((a: number, l: any) => a + Number(l.price), 0) / priced.length : 450;
  const pays = (data.payments || []);
  const paid = pays.filter((p: any) => inMonth(p.at)).reduce((a: number, p: any) => a + (Number(p.amount) || 0), 0);
  let synced = 0;
  if (opts.sync) { try { synced = await syncPayments(db, uid, st, pays); } catch { /* не критично */ } }
  const left = Math.max(0, target - earned);
  const forecast = earned + plannedValue;
  const extra = Math.max(0, target - forecast);
  return {
    target, ok: true, earned: r0(earned), lessonsDone: doneL.length, hoursDone: Math.round(hoursDone * 10) / 10,
    plannedLeft: planned.length, plannedValue: r0(plannedValue), plannedHours: Math.round(plannedHours * 10) / 10,
    forecast: r0(forecast), left: r0(left), needLessons: Math.ceil(left / avgPrice), extraLessons: Math.ceil(extra / avgPrice),
    gap: r0(target - forecast), missed, paid: r0(paid), avgPrice: r0(avgPrice), daysLeft, synced,
  };
}

export async function monthPlan(db: SupabaseClient, uid: string, st: any, opts: { sync?: boolean } = {}) {
  const today = localNow().date;
  const { start } = monthBounds(today);
  const { data: sh } = await db.from("uklon_shifts").select("net,hours").eq("user_id", uid).gte("day", start);
  const [tutor] = await Promise.all([tutorPlan(db, uid, st, today, opts)]);
  return { month: today.slice(0, 7), today, uklon: uklonPlan(st.streams, sh || [], st.params, today), tutor };
}

const f = (v: number) => Math.round(v).toLocaleString("uk-UA");

export function monthPlanText(mp: any) {
  const out: string[] = [];
  const u = mp.uklon;
  if (u) out.push(`ПЛАН УКЛОНУ НА МІСЯЦЬ (закладено в прогноз, від нього залежать дати цілей і боргів): ціль ${f(u.target)} ₴ чистими; записано змін ${u.shifts} на ${f(u.done)} ₴ (${u.hours} год); лишилось ${f(u.left)} ₴ за ${u.daysLeft} дн ≈ ${u.needShifts} змін або ~${u.needHours} год (~${u.perWeek} год/тиж). Незаписані зміни сюди не потрапляють — нагадуй записувати.`);
  const t = mp.tutor;
  if (t && t.ok) out.push(`ПЛАН УЧНІВ НА МІСЯЦЬ (дані з Мурлі; закладено в прогноз): ціль ${f(t.target)} ₴; проведено ${t.lessonsDone} уроків (${t.hoursDone} год) на ${f(t.earned)} ₴; оплат отримано ${f(t.paid)} ₴; у розкладі ще ${t.plannedLeft} уроків на ${f(t.plannedValue)} ₴ → прогноз місяця ${f(t.forecast)} ₴; ${t.gap > 0 ? `бракує ${f(t.gap)} ₴ ≈ ${t.extraLessons} додаткових уроків понад розклад` : `план закривається розкладом (+${f(-t.gap)} ₴)`}; скасовано без оплати ${t.missed}.`);
  else if (t) out.push(`ПЛАН УЧНІВ: ціль ${f(t.target)} ₴/міс; дані з Мурлі зараз недоступні.`);
  if (out.length) out.push(`Коли радиш, як закрити місяць, де взяти гроші або чи встигає він за планом — спирайся на ці рядки: прямо кажи, скільки змін/годин Уклону чи уроків бракує і коли їх поставити (нічні зміни лише Пт/Сб).`);
  return out.join("\n");
}
