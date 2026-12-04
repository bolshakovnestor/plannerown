// «Ріст»: програма вільної людини — уроки Claude, перевірка відповідей, китайські картки, тижневий огляд.
import { admin, json, cors, userFromReq, claude, monthSpendUSD, localNow, MODEL_FAST, MODEL_DEEP } from "./lite.ts";
import { study, transcribe } from "./r_study.ts";

export const TRACKS: Record<string, { name: string; brief: string }> = {
  core: { name: "Ядро «Свобода»", brief: "Філософія свободи: стоїки (Епіктет), Франкл, К. С. Льюїс, ап. Павло (Галатам 5), Августин, Мілль, Монтень, Достоєвський. Поєднання християнського розуміння свободи зі світським. Практичне застосування до життя 22-річного інженера." },
  quant: { name: "Кількісне мислення", brief: "Фінансова математика (складні відсотки, ануїтет, NPV, дострокове погашення), далі ймовірність і статистика (базові ставки, очікуване значення, дисперсія, прогноз із діапазоном). Завжди на його реальних цифрах." },
  nego: { name: "Переговори й риторика", brief: "Переговори з постачальниками (Європа, Китай) у закупівлях заводу: якоріння, BATNA, тактична емпатія (Восс), принципи впливу (Чалдіні), аргументація. Розбір реальних ситуацій закупівель." },
  product: { name: "Продукт і AI", brief: "Створення й продаж продукту: інтерв'ю з клієнтами (The Mom Test), MVP, метрики (Lean Startup), ціноутворення, AI-інструменти. Прив'язка до його платформи репетиторства Murrly." },
  chinese: { name: "Китайська", brief: "Повтор HSK 3 (спрощені ієрогліфи), далі HSK 4 і читання традиційних (Тайвань). Лексика й фрази для роботи з китайськими/тайванськими постачальниками." },
};

const STYLE = `Ти — наставник Нестора в його «Програмі вільної людини». Українською. Звертайся «бро». Без води, без дисклеймерів, одразу до суті.
Урок — на 10–15 хвилин читання: одна ідея, пояснена глибоко й просто, з прикладом із його життя. Факти перевіряй: не вигадуй цитат, дат чи чисел.`;

async function budgetOk(db: any, uid: string) {
  const { data: p } = await db.from("params").select("ai_budget_usd").eq("user_id", uid).single();
  return (await monthSpendUSD(db, uid)) < Number(p?.ai_budget_usd || 5);
}

function textOf(out: any) {
  return (out.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n").trim();
}
function parseJSON(s: string) {
  const m = s.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
  if (!m) throw new Error("Claude повернув не JSON");
  return JSON.parse(m[0]);
}

async function personalNumbers(db: any, uid: string) {
  const [{ data: debts }, { data: streams }, { data: goals }, { data: p }] = await Promise.all([
    db.from("debts").select("name,balance,rate_annual,monthly_payment,prepay_allowed,is_active").eq("user_id", uid).eq("is_active", true),
    db.from("income_streams").select("name,income_real,status").eq("user_id", uid).eq("status", "active"),
    db.from("goals").select("name,target_amount,currency,saved_amount,deadline").eq("user_id", uid).eq("is_active", true),
    db.from("params").select("usd_rate,eur_rate").eq("user_id", uid).single(),
  ]);
  const L: string[] = [];
  for (const d of debts || []) L.push(`Борг «${d.name}»: залишок ${Math.round(d.balance)} ₴, ставка ${d.rate_annual}% річних, платіж ${Math.round(d.monthly_payment)} ₴/міс${d.prepay_allowed ? ", дострокове погашення можливе" : ""}`);
  for (const s of streams || []) L.push(`Дохід «${s.name}»: ~${Math.round(s.income_real)} ₴/міс`);
  for (const g of goals || []) L.push(`Ціль «${g.name}»: ${g.target_amount} ${g.currency}, зібрано ${g.saved_amount}, до ${g.deadline}`);
  if (p) L.push(`Курси: USD ${p.usd_rate}, EUR ${p.eur_rate}`);
  return L.join("\n");
}

export async function makeLesson(db: any, uid: string, track: string, wish = "") {
  const t = TRACKS[track];
  if (!t) throw new Error("Невідомий трек");
  if (!(await budgetOk(db, uid))) throw new Error("Ліміт AI на місяць вичерпано");
  const [{ data: prev }, { data: items }] = await Promise.all([
    db.from("fp_lessons").select("topic,status,feedback").eq("user_id", uid).eq("track", track).order("created_at", { ascending: false }).limit(12),
    db.from("fp_items").select("title,author,status").eq("user_id", uid).eq("track", track).neq("status", "done").order("sort").limit(6),
  ]);
  const nums = track === "quant" || track === "product" ? await personalNumbers(db, uid) : "";
  const prompt = `Трек: ${t.name}. ${t.brief}
Матеріали треку зараз: ${(items || []).map((i: any) => `${i.title}${i.author ? " — " + i.author : ""} [${i.status}]`).join("; ") || "—"}.
Попередні уроки (новіші першими): ${(prev || []).map((l: any) => l.topic).join("; ") || "ще не було — почни з основи"}.
${nums ? "Його реальні цифри (використай у прикладах і задачі):\n" + nums + "\n" : ""}${wish ? "Побажання до уроку: " + wish + "\n" : ""}
Дай НАСТУПНИЙ урок у логічній послідовності (не повторюй теми). Поверни ТІЛЬКИ JSON:
{"topic":"коротка назва","content":"урок у markdown: ## заголовки, списки, формули текстом","exercise":"1 конкретне завдання, яке він робить письмово за 5–10 хв (для quant — задача з числовою відповіддю на його цифрах; для chinese — переклад/складання речень з ієрогліфами й піньїнем; для core — питання для роздуму про його життя)"}`;
  const out = await claude(db, uid, { model: MODEL_DEEP, max_tokens: 3500, system: STYLE, messages: [{ role: "user", content: prompt }] });
  const j = parseJSON(textOf(out));
  const { data, error } = await db.from("fp_lessons").insert({ user_id: uid, track, topic: j.topic, content: j.content, exercise: j.exercise }).select().single();
  if (error) throw new Error(error.message);
  return data;
}

async function checkAnswer(db: any, uid: string, id: string, answer: string) {
  const { data: l } = await db.from("fp_lessons").select("*").eq("id", id).eq("user_id", uid).single();
  if (!l) throw new Error("Урок не знайдено");
  if (!(await budgetOk(db, uid))) throw new Error("Ліміт AI на місяць вичерпано");
  const out = await claude(db, uid, {
    model: MODEL_DEEP, max_tokens: 1500, system: STYLE,
    messages: [{ role: "user", content: `Урок: ${l.topic}\n\n${l.content}\n\nЗавдання: ${l.exercise}\n\nВідповідь Нестора: ${answer}\n\nПеревір: що правильно, що ні (з поясненням і правильним розв'язком, якщо є помилка), оцінка 1–5, і один наступний крок. Коротко, markdown.` }],
  });
  const feedback = textOf(out);
  await db.from("fp_lessons").update({ user_answer: answer, feedback, status: "checked" }).eq("id", id);
  return { feedback };
}

async function makeCards(db: any, uid: string, topic: string, n: number) {
  if (!(await budgetOk(db, uid))) throw new Error("Ліміт AI на місяць вичерпано");
  const { data: ex } = await db.from("fp_cards").select("front").eq("user_id", uid).limit(500);
  const have = (ex || []).map((c: any) => c.front).join(" ");
  const out = await claude(db, uid, {
    model: MODEL_FAST, max_tokens: 2500,
    messages: [{ role: "user", content: `Склади ${n} карток китайської рівня HSK 3 (спрощені ієрогліфи) на тему: «${topic || "базова лексика HSK 3"}». Не повторюй: ${have.slice(0, 1500) || "—"}.
Поверни ТІЛЬКИ JSON-масив: [{"front":"слово або коротка фраза ієрогліфами","pinyin":"піньїнь з тонами","back":"переклад українською"}]` }],
  });
  const arr = parseJSON(textOf(out));
  const rows = (Array.isArray(arr) ? arr : []).filter((c: any) => c.front && c.back).slice(0, n)
    .map((c: any) => ({ user_id: uid, front: String(c.front), pinyin: c.pinyin ? String(c.pinyin) : null, back: String(c.back), tag: topic || null }));
  if (rows.length) await db.from("fp_cards").insert(rows);
  return { added: rows.length };
}

export const mondayOf = (d: string) => {
  const x = new Date(d + "T12:00:00");
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return x.toISOString().slice(0, 10);
};
const addD = (d: string, n: number) => { const x = new Date(d + "T12:00:00"); x.setDate(x.getDate() + n); return x.toISOString().slice(0, 10); };
export const dayScore = (r: any) => (r?.sleep_ok ? 1 : 0) + (r?.move ? 1 : 0) + (r?.program ? 1 : 0) + (r?.fun_ok ? 1 : 0);

export async function weeklyReview(db: any, uid: string, weekStart?: string) {
  const ws = weekStart || mondayOf(localNow().date);
  const we = addD(ws, 6);
  const [{ data: days }, { data: prevW }, { data: checks }, { data: lessons }, { data: tasks }, { data: tx }, { data: p }] = await Promise.all([
    db.from("fp_days").select("*").eq("user_id", uid).gte("day", ws).lte("day", we),
    db.from("fp_weekly").select("week_start,score").eq("user_id", uid).order("week_start", { ascending: false }).limit(4),
    db.from("fp_checks").select("score,taken_on").eq("user_id", uid).order("taken_on", { ascending: false }).limit(3),
    db.from("fp_lessons").select("track,topic,status").eq("user_id", uid).gte("created_at", ws),
    db.from("tasks").select("title,status,due_date,spheres(name)").eq("user_id", uid).gte("due_date", ws).lte("due_date", we),
    db.from("transactions").select("amount").eq("user_id", uid).gte("occurred_at", ws).lte("occurred_at", we + "T23:59:59"),
    db.from("params").select("fp_start").eq("user_id", uid).single(),
  ]);
  const score = (days || []).reduce((s: number, r: any) => s + dayScore(r), 0);
  const income = (tx || []).filter((t: any) => +t.amount > 0).reduce((s: number, t: any) => s + +t.amount, 0);
  const spent = (tx || []).filter((t: any) => +t.amount < 0).reduce((s: number, t: any) => s - +t.amount, 0);
  const weekN = Math.floor((new Date(ws).getTime() - new Date(mondayOf(p?.fp_start || ws)).getTime()) / 6048e5) + 1;
  const daysTxt = (days || []).map((r: any) => `${r.day}: сон≤00:45 ${r.sleep_ok ? "так" : "ні"}${r.bed_time ? ` (ліг ${r.bed_time})` : ""}, рух ${r.move ? "так" : "ні"}, програма ${r.program ? "так" : "ні"}, розваги≤1год ${r.fun_ok ? "так" : "ні"}`).join("\n");
  const prompt = `Тижневий огляд програми, тиждень №${weekN} (${ws}–${we}). Бали: ${score}/28. Попередні тижні: ${(prevW || []).map((w: any) => `${w.week_start}: ${w.score}`).join(", ") || "—"}.
Дні:\n${daysTxt || "відміток немає"}
PHQ-9: ${(checks || []).map((c: any) => `${c.taken_on}: ${c.score}`).join(", ")}
Уроки тижня: ${(lessons || []).map((l: any) => `${l.track}: ${l.topic} [${l.status}]`).join("; ") || "—"}
Задачі тижня: ${(tasks || []).map((t: any) => `${t.title} [${t.status}${t.spheres?.name ? ", " + t.spheres.name : ""}]`).join("; ") || "—"}
Гроші тижня: надходження ${Math.round(income)} ₴, витрати ${Math.round(spent)} ₴.
Фаза 0 (до 03.01.2027): сон, телефон, рух; ворота — 20 з 28 ночей 6,5+ год, розваги ≤10 год/тиж. Фаза 1 (січ–лип 2027): подушка $700, цілі, +3 учні, теорія 4–5 год/тиж, китайська.

Структура (markdown, коротко, без води):
## Підсумок — бал і одне речення, що це означає.
## Що спрацювало — 1–2 пункти з фактами.
## Що заважало — 1–2 пункти, чесно.
## Корекція на наступний тиждень — 3 конкретні дії, не більше; якщо бал < 14 — зменш навантаження, а не підвищуй.`;
  const out = await claude(db, uid, { model: MODEL_DEEP, max_tokens: 2000, system: STYLE, messages: [{ role: "user", content: prompt }] });
  const text = textOf(out);
  await db.from("fp_weekly").upsert({ user_id: uid, week_start: ws, score, text }, { onConflict: "user_id,week_start" });
  return { week_start: ws, score, text, weekN };
}

export async function appHandler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const db = admin();
  const user = await userFromReq(db, req);
  if (!user) return json({ error: "Не авторизовано" }, 401);
  const uid = user.id;
  const body = await req.json().catch(() => ({}));
  try {
    if (body.action === "lesson") return json({ lesson: await makeLesson(db, uid, body.track, body.wish || "") });
    if (body.action === "study") return json(await study(db, uid, String(body.item_id), String(body.text || ""), String(body.mode || "entry")));
    if (body.action === "transcribe") return json(await transcribe(db, uid, String(body.audio || ""), String(body.mime || ""), Number(body.seconds) || 0));
    if (body.action === "check") return json(await checkAnswer(db, uid, body.id, String(body.answer || "")));
    if (body.action === "cards") return json(await makeCards(db, uid, String(body.topic || ""), Math.min(20, Math.max(3, Number(body.n) || 10))));
    if (body.action === "weekly") {
      if (!(await budgetOk(db, uid))) return json({ error: "Ліміт AI на місяць вичерпано" }, 400);
      return json(await weeklyReview(db, uid, body.week_start));
    }
    return json({ error: "unknown action" }, 400);
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
}
