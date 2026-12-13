// Telegram-бот планера: ранковий бриф, вечірній чек-ін з кнопками, вільний текст/голос → записи,
// бюджет, цілі (скільки відкласти), «чи можу купити», поради. Окремий бот (секрет PLANNER_BOT_TOKEN).
import {
  admin, json, cfg, loadState, contextText, claude, monthSpendUSD, PERSONA, MODEL_FAST, MODEL_DEEP,
  localNow, safeToSpend, simulate, avgFree, type State,
} from "./_shared/core.ts";
import { goalPlan, allocate, planText } from "./_shared/goals.ts";
import {
  TOOLS, MONEY_TOOLS, PROPOSE_TOOL, RULES, find, runAgent, applyMoney, previewMoney, runImmediate, itemToTool, revert, type Op,
} from "./r_assistant.ts";

const TOKEN = () => Deno.env.get("PLANNER_BOT_TOKEN");
const f = (n: number) => Math.round(Number(n) || 0).toLocaleString("uk-UA").replace(/,/g, " ");

// ---------- Telegram API ----------
export async function tg(method: string, body: Record<string, unknown>) {
  const t = TOKEN();
  if (!t) return null;
  const r = await fetch(`https://api.telegram.org/bot${t}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) console.log("tg error", method, JSON.stringify(j).slice(0, 300));
  return j;
}
type Btn = { text: string; callback_data: string };
const kb = (rows: Btn[][]) => ({ inline_keyboard: rows });
const b = (text: string, data: string): Btn => ({ text, callback_data: data.slice(0, 64) });

const MENU = {
  keyboard: [
    [{ text: "📝 Чек-ін" }, { text: "📋 Сьогодні" }],
    [{ text: "💰 Бюджет" }, { text: "🎯 Цілі" }],
    [{ text: "🛒 Чи можу купити?" }, { text: "⚙️ Налаштування" }],
  ],
  resize_keyboard: true, is_persistent: true,
};

// Markdown у Telegram капризний — шлемо як HTML з екрануванням
const esc = (s: string) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const mdToHtml = (s: string) => esc(s)
  .replace(/^#{1,3} (.+)$/gm, "<b>$1</b>")
  .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
  .replace(/(^|\s)\*(\S.+?)\*(?=\s|$)/g, "$1<i>$2</i>")
  .replace(/^[-*] /gm, "• ");

async function send(chat: number, text: string, extra: Record<string, unknown> = {}) {
  const chunks: string[] = [];
  let s = text;
  while (s.length > 3900) { const cut = s.lastIndexOf("\n", 3900); chunks.push(s.slice(0, cut > 0 ? cut : 3900)); s = s.slice(cut > 0 ? cut : 3900); }
  chunks.push(s);
  let last: any = null;
  for (let i = 0; i < chunks.length; i++) {
    last = await tg("sendMessage", { chat_id: chat, text: chunks[i], parse_mode: "HTML", disable_web_page_preview: true, ...(i === chunks.length - 1 ? extra : {}) });
  }
  return last;
}

// ---------- Стан ----------
async function getState(db: any, uid: string) {
  const { data } = await db.from("tg_state").select("*").eq("user_id", uid).maybeSingle();
  return data;
}
async function setFlow(db: any, uid: string, flow: any) {
  await db.from("tg_state").update({ flow, updated_at: new Date().toISOString() }).eq("user_id", uid);
}

/** Логічний день: після опівночі до 05:00 — це ще «вчора» (чек-ін о 00:40 про день, що минув). */
function logicalDay() {
  const now = localNow();
  if (now.time < "05:00") {
    const d = new Date(now.date + "T12:00:00"); d.setDate(d.getDate() - 1);
    return d.toISOString().slice(0, 10);
  }
  return now.date;
}
const addDays = (d: string, n: number) => { const x = new Date(d + "T12:00:00"); x.setDate(x.getDate() + n); return x.toISOString().slice(0, 10); };
const dow = (d: string) => new Date(d + "T12:00:00").getDay();

// ---------- Біблійні вірші за ситуацією (без Claude, детерміновано) ----------
async function verseFor(db: any, uid: string, tags: string[]) {
  const st = await getState(db, uid);
  const recent: number[] = st?.recent_verses || [];
  const { data } = await db.from("verses").select("id,ref,text,tags").eq("active", true).overlaps("tags", tags);
  const pool = (data || []).filter((v: any) => !recent.includes(v.id));
  const list = pool.length ? pool : (data || []);
  if (!list.length) return "";
  const v = list[Math.floor(Math.random() * list.length)];
  await db.from("tg_state").update({ recent_verses: [v.id, ...recent].slice(0, 20) }).eq("user_id", uid);
  return `\n\n📖 <i>«${esc(v.text)}»</i> — ${esc(v.ref)}`;
}

// ---------- Дані для повідомлень ----------
async function monthTx(db: any, uid: string) {
  const start = localNow().date.slice(0, 7) + "-01";
  const { data } = await db.from("transactions").select("amount,category_id,occurred_at,currency").eq("user_id", uid).gte("occurred_at", start);
  return data || [];
}
async function goalMoves(db: any, uid: string) {
  const start = localNow().date.slice(0, 7) + "-01";
  const { data } = await db.from("goal_moves").select("goal_id,amount_uah,day").eq("user_id", uid).gte("day", start);
  return data || [];
}
async function plans(db: any, uid: string, st: State) {
  const today = localNow().date;
  const plan = goalPlan(st.goals as any, st.params, await goalMoves(db, uid), today);
  const sim = simulate({ params: st.params, debts: st.debts, streams: st.streams, categories: st.categories, goals: st.goals, accounts: st.accounts, opts: { today, months: 6 } });
  return { plan, free: avgFree(sim) };
}

async function budgetText(db: any, uid: string, st: State) {
  const tx = await monthTx(db, uid);
  const spent: Record<string, number> = {};
  for (const t of tx) if (Number(t.amount) < 0) spent[t.category_id] = (spent[t.category_id] || 0) - Number(t.amount);
  const now = localNow();
  const dim = new Date(Number(now.date.slice(0, 4)), Number(now.date.slice(5, 7)), 0).getDate();
  const dayPct = Number(now.date.slice(8, 10)) / dim;
  const rows = st.categories.filter((c) => c.kind === "expense").map((c) => {
    const s = spent[c.id] || 0, lim = Number(c.monthly_budget) || 0;
    const flag = lim === 0 ? (s > 0 ? "⚪" : "") : s > lim ? "🔴" : s > lim * dayPct * 1.1 ? "🟡" : "🟢";
    return `${flag} ${esc(c.name)}: ${f(s)} / ${f(lim)}`;
  });
  const sts = safeToSpend({ categories: st.categories, transactions: tx, params: st.params, today: new Date(now.date + "T12:00:00") });
  return `<b>Бюджет ${now.date.slice(0, 7)}</b> (минуло ${Math.round(dayPct * 100)}% місяця)\n${rows.join("\n")}\n\n` +
    `Вільні категорії (їжа, дозвілля, інше): можна ~<b>${f(sts.perDay)} ₴/день</b>, сьогодні лишилось ${f(sts.today)} ₴, до кінця місяця ${f(sts.leftMonth)} ₴.`;
}

async function goalsText(db: any, uid: string, st: State) {
  const { plan, free } = await plans(db, uid, st);
  if (!plan.rows.length) return "Цілей ще немає. Напиши, наприклад: «нова ціль: ноутбук 30000 до 1 травня».";
  return `<b>🎯 Цілі</b>\n${esc(planText(plan, free))}`;
}

async function todayTasks(db: any, uid: string, day: string) {
  const { data } = await db.from("tasks").select("id,title,due_date,due_time,priority,postponed_count").eq("user_id", uid).eq("status", "todo")
    .lte("due_date", day).order("priority").order("due_time", { nullsFirst: false }).limit(10);
  return data || [];
}
function taskButtons(tasks: any[]) {
  return tasks.map((t) => [
    b(`${t.due_time ? t.due_time.slice(0, 5) + " " : ""}${t.title}`.slice(0, 40), `t:i:${t.id}`),
    b("✅", `t:d:${t.id}`), b("➡️", `t:p:${t.id}`), b("✖️", `t:x:${t.id}`),
  ]);
}

// ---------- Ранковий бриф ----------
export async function sendBrief(db: any, uid: string, title: string, text: string, weekly: boolean) {
  const s = await getState(db, uid);
  if (!s?.chat_id || !TOKEN()) return false;
  const st = await loadState(db, uid);
  const day = localNow().date;
  const tasks = await todayTasks(db, uid, day);
  const tx = await monthTx(db, uid);
  const over = st.categories.some((c) => c.kind === "expense" && Number(c.monthly_budget) > 0 &&
    tx.filter((t: any) => t.category_id === c.id && Number(t.amount) < 0).reduce((x: number, t: any) => x - Number(t.amount), 0) > Number(c.monthly_budget));
  const tags = weekly ? ["rest", "gratitude", "plans"] : dow(day) === 1 ? ["plans", "work"] : tasks.length >= 5 ? ["work", "fatigue", "discipline"] : over ? ["money", "discipline"] : ["hope", "work", "plans"];
  const verse = await verseFor(db, uid, tags);
  await send(s.chat_id, `<b>${esc(title)}</b>\n\n${mdToHtml(text)}${verse}`);
  if (tasks.length) await send(s.chat_id, "Задачі на сьогодні — відмічай одразу:", { reply_markup: kb(taskButtons(tasks)) });
  return true;
}

// ---------- Чек-ін ----------
async function checkinPrompt(db: any, uid: string, chat: number) {
  await send(chat, "🌙 Підбиваємо день. 1 хвилина.", { reply_markup: kb([[b("▶️ Почати", "ci:go")], [b("⏰ Через годину", "ci:snooze"), b("Сьогодні пропущу", "ci:skip")]]) });
}

async function stepUklon(chat: number) {
  await send(chat, "🚕 Уклон сьогодні — скільки <b>чистими</b> (після комісії й пального)?", {
    reply_markup: kb([
      [b("Не їздив", "u:0")],
      [b("500", "u:500"), b("800", "u:800"), b("1000", "u:1000")],
      [b("1200", "u:1200"), b("1500", "u:1500"), b("2000", "u:2000")],
      [b("✍️ Інша сума", "u:other")],
    ]),
  });
}
async function stepUklonCash(chat: number, net: number) {
  await send(chat, `З ${f(net)} ₴ скільки <b>готівкою</b>? (карткові Моно підтягне сам)`, {
    reply_markup: kb([[b("0", "uc:0"), b("200", "uc:200"), b("500", "uc:500")], [b("Половина", `uc:${Math.round(net / 2)}`), b("Усе", `uc:${net}`), b("✍️ Сума", "uc:other")]]),
  });
}
async function stepOtherIncome(chat: number) {
  await send(chat, "💸 Інший дохід сьогодні (репетиторство, переклад, щось ще)?", {
    reply_markup: kb([[b("Нема", "oi:0"), b("✍️ Є — напишу", "oi:text")]]),
  });
}
async function stepHabits(db: any, uid: string, chat: number, flow: any) {
  const st = await loadState(db, uid);
  const day = flow.day;
  const { data: logs } = await db.from("habit_logs").select("habit_id").eq("user_id", uid).eq("day", day);
  const done = new Set((logs || []).map((l: any) => l.habit_id));
  const hs = st.habits.filter((h) => h.is_active && (h.schedule === "daily" || !h.schedule || done.has(h.id) || isDueHabit(h.schedule, day)));
  if (!hs.length) return nextStep(db, uid, chat, flow);
  const rows = hs.map((h) => [b(`${done.has(h.id) ? "✅" : "⬜"} ${h.name}`, `h:${h.id}`)]);
  rows.push([b("Далі ➡️", "h:next")]);
  const r = await send(chat, "🙏 Звички за день — натискай, що було:", { reply_markup: kb(rows) });
  flow.habits_msg = r?.result?.message_id;
}
function isDueHabit(schedule: string, day: string) {
  if (schedule.startsWith("weekly")) {
    const days = (schedule.split(":")[1] || "").split(",").map(Number).filter(Boolean);
    const d = ((dow(day) + 6) % 7) + 1;
    return !days.length ? d === 7 : days.includes(d);
  }
  return false;
}
async function stepTasks(db: any, uid: string, chat: number, flow: any) {
  const tasks = await todayTasks(db, uid, flow.day);
  if (!tasks.length) return nextStep(db, uid, chat, flow);
  await send(chat, `📋 Відкриті задачі (${tasks.length}): ✅ зроблено · ➡️ на завтра · ✖️ скасувати`, {
    reply_markup: kb([...taskButtons(tasks), [b("Далі ➡️", "t:next")]]),
  });
}
async function stepExpenses(chat: number) {
  await send(chat, "🧾 Готівкові витрати, яких нема в Моно (кава, заправка готівкою, ринок)?", {
    reply_markup: kb([[b("Нема", "ex:0"), b("✍️ Напишу/надиктую", "ex:text")]]),
  });
}
async function stepNote(chat: number) {
  await send(chat, "✍️ Одним рядком: що сьогодні було головне і що першим на завтра? (Можна голосом.)", {
    reply_markup: kb([[b("Пропустити", "dn:skip")]]),
  });
}

const STEPS = ["uklon", "other", "habits", "tasks", "expenses", "note", "summary"];
async function nextStep(db: any, uid: string, chat: number, flow: any) {
  const i = STEPS.indexOf(flow.step);
  flow.step = STEPS[i + 1] || "summary";
  flow.await = null;
  await runStep(db, uid, chat, flow);
}
async function runStep(db: any, uid: string, chat: number, flow: any) {
  if (flow.step === "summary") return summary(db, uid, chat, flow);
  if (flow.step === "note") flow.await = "note";
  if (flow.step === "uklon") await stepUklon(chat);
  else if (flow.step === "other") await stepOtherIncome(chat);
  else if (flow.step === "habits") await stepHabits(db, uid, chat, flow);
  else if (flow.step === "tasks") await stepTasks(db, uid, chat, flow);
  else if (flow.step === "expenses") await stepExpenses(chat);
  else if (flow.step === "note") await stepNote(chat);
  // крок міг сам перейти далі (і навіть до підсумку, який зберіг свій стан) — тоді не перезаписуємо
  if (flow.step !== "summary") await setFlow(db, uid, flow);
}

async function startCheckin(db: any, uid: string, chat: number) {
  const day = logicalDay();
  await db.from("params").update({ last_tg_checkin: day }).eq("user_id", uid);
  await db.from("tg_state").update({ snooze_until: null }).eq("user_id", uid);
  const flow = { mode: "checkin", day, step: "uklon", earned: 0, earned_note: [] as string[], done: 0, moved: 0 };
  await send(chat, `Чек-ін за <b>${day}</b>.`);
  await runStep(db, uid, chat, flow);
}

async function logAction(db: any, uid: string, tool: string, args: any, text: string, undo: Op[]) {
  const { data } = await db.from("ai_actions").insert({ user_id: uid, tool, args, preview: [text], undo, status: "applied" }).select("id").single();
  return data?.id as string;
}

async function recordShift(db: any, uid: string, flow: any, net: number, cash: number) {
  const st = await loadState(db, uid);
  const undo: Op[] = [];
  const { data: sh } = await db.from("uklon_shifts").insert({ user_id: uid, day: flow.day, net, net_fuel: net, cash: cash || null, notes: "Telegram чек-ін" }).select("id").single();
  undo.push({ table: "uklon_shifts", op: "insert", id: sh.id });
  if (cash > 0) {
    const acc = find(st.accounts, "Готівка"); const cat = find(st.categories, "Уклон");
    const { data: tx } = await db.from("transactions").insert({ user_id: uid, account_id: acc?.id, category_id: cat?.id, amount: cash, occurred_at: new Date(flow.day + "T21:00:00").toISOString(), description: "Уклон готівкою (чек-ін)", source: "manual" }).select("id").single();
    undo.push({ table: "transactions", op: "insert", id: tx.id });
    if (acc) { await db.from("accounts").update({ balance: Number(acc.balance) + cash }).eq("id", acc.id); undo.push({ table: "accounts", op: "update", id: acc.id, before: { balance: acc.balance } }); }
  }
  const text = `Уклон ${flow.day}: ${f(net)} ₴ чистими${cash ? `, з них готівкою ${f(cash)}` : ""}`;
  flow.undo_ids = [...(flow.undo_ids || []), await logAction(db, uid, "tg_shift", { net, cash, day: flow.day }, text, undo)];
  flow.earned += net; flow.earned_note.push(`Уклон ${f(net)}`);
}

async function summary(db: any, uid: string, chat: number, flow: any) {
  const st = await loadState(db, uid);
  const { plan, free } = await plans(db, uid, st);
  const tx = await monthTx(db, uid);
  const sts = safeToSpend({ categories: st.categories, transactions: tx, params: st.params, today: new Date(localNow().date + "T12:00:00") });
  const L: string[] = [`<b>Підсумок ${flow.day}</b>`];
  L.push(`💵 Заробив: ${flow.earned ? `<b>${f(flow.earned)} ₴</b> (${esc(flow.earned_note.join(", "))})` : "0"}`);
  if (flow.done || flow.moved) L.push(`📋 Задачі: ✅ ${flow.done} · ➡️ ${flow.moved}`);
  L.push(`🛒 Вільні витрати: ~${f(sts.perDay)} ₴/день до кінця місяця`);
  const goalsLine = plan.rows.filter((r) => !r.waiting).map((r) => `${esc(r.name)} ${r.pct}%`).join(" · ");
  if (goalsLine) L.push(`🎯 ${goalsLine}`);
  let markup: any;
  const share = Number(st.params.save_share ?? 0.5);
  const al = allocate(plan, flow.earned, share);
  if (al.parts.length) {
    L.push(`\n<b>Відклади з сьогоднішніх ${f(flow.earned)} ₴ (${Math.round(share * 100)}%):</b>`);
    for (const p of al.parts) L.push(`• ${esc(p.name)} — ${f(p.uah)} ₴${p.jar ? ` → банка «${esc(p.jar)}»` : ""}`);
    if (al.rest > 0) L.push(`• решта ${f(al.rest)} ₴ — на борги/подушку`);
    markup = kb([[b("✅ Відклав", "ga:ok"), b("Пізніше", "ga:later")]]);
  } else if (flow.earned > 0 && plan.rows.length) {
    L.push(`\nПлан по цілях на цей місяць уже закритий — гроші з сьогодні краще на борги/подушку.`);
  }
  if (plan.needMonth > free && plan.rows.length) L.push(`\n⚠️ На цілі треба ${f(plan.needMonth)} ₴/міс, а прогноз вільних ${f(free)} ₴/міс. Відкрий 🎯 Цілі — розберемо, що зсунути.`);
  const tags = flow.earned === 0 && flow.done === 0 ? ["fatigue", "rest", "hope"] : flow.moved > flow.done ? ["patience", "discipline", "hope"] : ["gratitude", "work"];
  L.push(await verseFor(db, uid, tags));
  // чек-ін завершено: лишаємо тільки розподіл і незатверджені чернетки
  await setFlow(db, uid, { mode: al.parts.length ? "alloc" : null, alloc: al.parts.length ? al.parts : null, day: flow.day, drafts: flow.drafts || null });
  await send(chat, L.join("\n"), markup ? { reply_markup: markup } : {});
}

// ---------- Claude у боті ----------
async function aiBudgetOk(db: any, uid: string, st: State) {
  const spent = await monthSpendUSD(db, uid);
  return { ok: spent < Number(st.params?.ai_budget_usd || 5), spent };
}

async function capture(db: any, uid: string, chat: number, text: string, hint = "") {
  const st = await loadState(db, uid);
  const q = await aiBudgetOk(db, uid, st);
  if (!q.ok) return send(chat, "Ліміт AI на місяць вичерпано — внеси вручну в застосунку або підніми ліміт.");
  const ctx = await contextText(db, uid, st);
  const out = await claude(db, uid, {
    model: MODEL_FAST, max_tokens: 2000, tool_choice: { type: "tool", name: "propose_items" }, tools: [PROPOSE_TOOL],
    system: [{ type: "text", text: `Ти розбираєш написане/надиктоване Нестором на записи для планера. Сьогодні ${localNow().date}, логічний день ${logicalDay()} (після опівночі «сьогодні» = вчорашня дата). Відносні дати переводь у YYYY-MM-DD. Витрати: сума в ₴, категорію і рахунок — з наявних назв (готівка за замовчуванням). Задачам — сферу з наявних. Молитва/Біблія/церква — type=habit з точною назвою. Стійкі відомості про себе — type=fact. Платіж по кредиту — debt_payment. Зміна в таксі — shift (amount = чистими після пального, cash = скільки з них готівкою). ${hint}` }, { type: "text", text: "КОНТЕКСТ:\n" + ctx }],
    messages: [{ role: "user", content: text }],
  });
  const use = (out.content || []).find((c: any) => c.type === "tool_use");
  const items = use?.input?.items || [];
  if (!items.length) return send(chat, `Не знайшов, що записати.${use?.input?.comment ? " " + esc(use.input.comment) : ""} Напиши інакше або постав питання зі знаком «?».`);
  const lines = items.map((it: any, i: number) => {
    const { tool, args } = itemToTool(it);
    const pv = MONEY_TOOLS.has(tool) ? previewMoney(st, tool, args) : { lines: [describeImmediate(tool, args)] };
    return `${i + 1}. ${esc(pv.error || pv.lines[0] || tool)}`;
  });
  const s = await getState(db, uid);
  await setFlow(db, uid, { ...(s?.flow || {}), drafts: items });
  await send(chat, `<b>Чернетки:</b>\n${lines.join("\n")}${use?.input?.comment ? `\n\n<i>${esc(use.input.comment)}</i>` : ""}`, {
    reply_markup: kb([[b("✅ Записати все", "dr:ok"), b("❌ Скасувати", "dr:no")]]),
  });
}
function describeImmediate(tool: string, a: any) {
  if (tool === "create_task") return `Задача: ${a.title}${a.due_date ? ` (${a.due_date}${a.due_time ? " " + a.due_time : ""})` : ""}`;
  if (tool === "log_habit") return `Звичка: ${a.habit}${a.day ? " " + a.day : ""}`;
  if (tool === "add_important_date") return `Дата: ${a.title} ${a.date}`;
  if (tool === "remember_fact") return `Запам'ятати: ${a.text}`;
  return tool;
}

async function commitDrafts(db: any, uid: string, chat: number, items: any[]) {
  const st = await loadState(db, uid);
  const done: string[] = [], failed: string[] = [];
  for (const it of items) {
    try {
      const { tool, args } = itemToTool(it);
      let undo: Op[], text: string;
      if (MONEY_TOOLS.has(tool)) { undo = await applyMoney(db, uid, st, tool, args); text = previewMoney(st, tool, args).lines[0] || tool; }
      else { const x = await runImmediate(db, uid, st, tool, args); undo = x.undo; text = x.text; }
      await logAction(db, uid, tool, args, text, undo);
      done.push(text);
    } catch (e) { failed.push((e as Error).message); }
  }
  await send(chat, `✓ Записано:\n${done.map((d) => "• " + esc(d)).join("\n") || "нічого"}${failed.length ? `\n\nНе вдалось:\n${failed.map((x) => "• " + esc(x)).join("\n")}` : ""}`);
}

async function ask(db: any, uid: string, chat: number, question: string, mode: "chat" | "buy" | "budget" | "goals" = "chat") {
  const st = await loadState(db, uid);
  const q = await aiBudgetOk(db, uid, st);
  if (!q.ok) return send(chat, `Ліміт AI на місяць вичерпано ($${q.spent.toFixed(2)}).`);
  await tg("sendChatAction", { chat_id: chat, action: "typing" });
  const ctx = await contextText(db, uid, st);
  const extra: Record<string, string> = {
    chat: "Відповідай для Telegram: до 12 рядків, без таблиць.",
    buy: `ПЕРЕВІРКА ПОКУПКИ. Порядок: 1) з якої категорії бюджету і скільки там лишилось цього місяця; 2) what_if з one_time_amount = ціна, дата — сьогодні; 3) як це зсуне цілі (подушка/Тенеріфе/весілля) — з what_if і ЦІЛІ І ПЛАН; 4) вердикт одним словом: «Бери» / «Не зараз» / «Бери, якщо…» + умова (наприклад «після 2 додаткових змін»), і дешевша альтернатива, якщо є. До 10 рядків.`,
    budget: `НАЛАШТУВАННЯ БЮДЖЕТУ. Порівняй фактичні витрати цього місяця з лімітами (де ліміт нереальний — категорія вже вище ліміту на половині місяця, або «Інше» роздуте через некатегоризовані покупки). Ліміти мають залишати гроші на ЦІЛІ (план ₴/міс) і обов'язкові платежі. Запропонуй нові ліміти через set_category_budget (лише ті, що треба змінити, кожен з причиною в 1 рядок). Якщо цілі не тягнуться навіть після урізання — прямо скажи і запропонуй, що зсунути (update_goal) або скільки додаткових змін Уклону треба (what_if extra_shifts). До 14 рядків.`,
    goals: `ПЕРЕГЛЯД ЦІЛЕЙ. Перевір, чи реальні суми й дедлайни при прогнозі вільних грошей. Для кожної цілі: скільки на місяць/тиждень, чи встигає. Якщо ні — конкретні варіанти з what_if (додаткові зміни, урізання категорії, перенесення дедлайну) і пропозиції через update_goal/set_category_budget. Якщо Нестор описує нову ситуацію (отримав гроші, зросли витрати, змінилась дата) — оформи зміни відповідними інструментами. До 14 рядків.`,
  };
  const model = (mode === "budget" || mode === "goals") && q.spent < Number(st.params.ai_budget_usd || 5) * 0.7 ? MODEL_DEEP : MODEL_FAST;
  const tools = mode === "buy" ? TOOLS.filter((t) => t.name === "what_if") : TOOLS;
  const { data: hist } = await db.from("ai_messages").select("role,content").eq("user_id", uid).in("role", ["user", "assistant"]).order("created_at", { ascending: false }).limit(6);
  const messages: any[] = mode === "chat" ? (hist || []).reverse().map((m: any) => ({ role: m.role, content: m.content })) : [];
  while (messages.length && messages[0].role !== "user") messages.shift();
  messages.push({ role: "user", content: question });
  // історія має чергуватись user/assistant
  const clean: any[] = [];
  for (const m of messages) { if (clean.length && clean[clean.length - 1].role === m.role) clean[clean.length - 1] = m; else clean.push(m); }
  const r = await runAgent(db, uid, st, {
    model, maxTokens: model === MODEL_DEEP ? 5000 : 1800, tools, stopOn: null, messages: clean,
    system: [{ type: "text", text: PERSONA + RULES + "\n" + extra[mode] }, { type: "text", text: "КОНТЕКСТ:\n" + ctx }],
  });
  const text = r.finalText || (r.proposals.length ? "Перевір зміни нижче." : "Готово.");
  await db.from("ai_messages").insert([{ user_id: uid, role: "user", content: `[TG] ${question}` }, { user_id: uid, role: "assistant", content: text }]);
  const tags = mode === "buy" ? ["purchase", "money"] : null;
  await send(chat, mdToHtml(text) + (tags ? await verseFor(db, uid, tags) : ""));
  if (r.applied.length) await send(chat, `✓ ${r.applied.map((a: any) => esc(a.text)).join("\n✓ ")}`, { reply_markup: kb(r.applied.slice(0, 5).map((a: any) => [b(`↩️ Скасувати: ${a.text}`.slice(0, 40), `un:${a.id}`)])) });
  for (const p of r.proposals) {
    await send(chat, `<b>Запропонована зміна:</b>\n${p.preview.map((l: string) => "• " + esc(l)).join("\n")}`, { reply_markup: kb([[b("✅ Застосувати", `pa:${p.id}`), b("❌ Ні", `pr:${p.id}`)]]) });
  }
  for (const a of r.advice) {
    await send(chat, `💡 <b>${esc(a.title)}</b>\n${esc(a.detail || "")}\n<i>${esc(a.effect?.text || "")}</i>`, { reply_markup: kb([[b("Беру", `aa:${a.id}`), b("Не підходить", `ar:${a.id}`)]]) });
  }
}

// ---------- Голос ----------
async function transcribe(db: any, uid: string, fileId: string, seconds: number) {
  const key = Deno.env.get("OPENAI_API_KEY");
  if (!key) return null;
  const fi = await tg("getFile", { file_id: fileId });
  const path = fi?.result?.file_path;
  if (!path) return null;
  const audio = await (await fetch(`https://api.telegram.org/file/bot${TOKEN()}/${path}`)).arrayBuffer();
  const fd = new FormData();
  fd.append("file", new Blob([audio], { type: "audio/ogg" }), "voice.ogg");
  fd.append("model", "gpt-4o-transcribe");
  fd.append("language", "uk");
  fd.append("prompt", "Уклон, Моно, Crédit Agricole, ІФЦем, Тенеріфе, весілля, гривень.");
  const r = await fetch("https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: fd });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("Розпізнавання: " + (j?.error?.message || r.status));
  await db.from("ai_usage").insert({ user_id: uid, model: "gpt-4o-transcribe", input_tokens: 0, output_tokens: 0, cost_usd: (Math.max(1, seconds) / 60) * 0.006 });
  return String(j.text || "").trim();
}

const parseAmount = (s: string) => { const m = s.replace(/\s/g, "").match(/-?\d+(?:[.,]\d+)?/); return m ? Number(m[0].replace(",", ".")) : NaN; };

// ---------- Текст ----------
async function onText(db: any, uid: string, chat: number, text: string, s: any) {
  const flow = s.flow || {};
  const t = text.trim();

  // кнопки меню
  if (/^\/start$|^\/menu$/.test(t)) return send(chat, "Меню знизу 👇", { reply_markup: MENU });
  if (t === "📝 Чек-ін" || t === "/checkin") return startCheckin(db, uid, chat);
  if (t === "📋 Сьогодні" || t === "/today") {
    const tasks = await todayTasks(db, uid, logicalDay());
    return send(chat, tasks.length ? `Задачі на ${logicalDay()}:` : "На сьогодні відкритих задач нема. Напиши «задача: …», щоб додати.", tasks.length ? { reply_markup: kb(taskButtons(tasks)) } : {});
  }
  if (t === "💰 Бюджет" || t === "/budget") {
    const st = await loadState(db, uid);
    return send(chat, await budgetText(db, uid, st), { reply_markup: kb([[b("🔧 Налаштувати з Claude", "ai:budget")]]) });
  }
  if (t === "🎯 Цілі" || t === "/goals") {
    const st = await loadState(db, uid);
    return send(chat, await goalsText(db, uid, st), { reply_markup: kb([[b("➕ Відклав гроші", "g:add"), b("🔧 Переглянути з Claude", "ai:goals")], [b("✍️ Змінилась ситуація", "g:sit")]]) });
  }
  if (t === "🛒 Чи можу купити?" || t === "/buy") {
    await setFlow(db, uid, { ...flow, await: "buy" });
    return send(chat, "Що і за скільки? Наприклад: «навушники 3500» або «куртка 4000, стара ще норм».");
  }
  if (t === "⚙️ Налаштування" || t === "/settings") {
    const st = await loadState(db, uid);
    const p = st.params;
    return send(chat, `<b>Налаштування</b>\nРанковий бриф: ${String(p.brief_time).slice(0, 5)}\nЧек-ін у будні: ${String(p.tg_checkin_weekday).slice(0, 5)}\nЧек-ін у вихідні: ${String(p.tg_checkin_weekend).slice(0, 5)}\nВідкладати з додаткових доходів: ${Math.round(Number(p.save_share ?? 0.5) * 100)}%\nКурси: $ ${p.usd_rate}, € ${p.eur_rate} (НБУ, щодня)\n\nЗмінити:\n<code>/час 00:40</code> — чек-ін у будні\n<code>/час_вихідні 23:00</code>\n<code>/бриф 08:45</code>\n<code>/відкладати 50</code> — % з Уклону/сайдів на цілі`);
  }
  let m;
  if ((m = t.match(/^\/(час|час_вихідні|бриф)\s+(\d{1,2}):(\d{2})$/))) {
    const hhmm = `${m[2].padStart(2, "0")}:${m[3]}`;
    const col = m[1] === "час" ? "tg_checkin_weekday" : m[1] === "час_вихідні" ? "tg_checkin_weekend" : "brief_time";
    await db.from("params").update({ [col]: hhmm }).eq("user_id", uid);
    return send(chat, `✓ ${m[1] === "бриф" ? "Бриф" : "Чек-ін"} о ${hhmm}`);
  }
  if ((m = t.match(/^\/відкладати\s+(\d{1,3})/))) {
    const v = Math.min(100, Number(m[1])) / 100;
    await db.from("params").update({ save_share: v }).eq("user_id", uid);
    return send(chat, `✓ Радитиму відкладати ${Math.round(v * 100)}% з додаткових доходів`);
  }

  // очікування відповіді в потоці
  if (flow.await === "uklon_amount") {
    const n = parseAmount(t); if (!(n >= 0)) return send(chat, "Напиши числом, наприклад 1350");
    flow.net = n; flow.await = null; await setFlow(db, uid, flow);
    return n > 0 ? stepUklonCash(chat, n) : nextStep(db, uid, chat, flow);
  }
  if (flow.await === "uklon_cash") {
    const n = parseAmount(t); if (!(n >= 0)) return send(chat, "Числом, наприклад 400");
    await recordShift(db, uid, flow, flow.net, Math.min(n, flow.net));
    return nextStep(db, uid, chat, flow);
  }
  if (flow.await === "other_income") {
    const n = parseAmount(t); if (!(n > 0)) return send(chat, "Напиши суму і що це, наприклад «800 репетиторство готівкою»");
    const cash = /готів|кеш|cash/i.test(t);
    const desc = t.replace(/-?\d+(?:[.,]\d+)?/, "").replace(/готівкою|готівка|карткою|на картку/gi, "").trim() || "Інший дохід";
    if (cash) {
      const st = await loadState(db, uid);
      const args = { amount: n, kind: "income", category: "Сайд-проєкти", account: "Готівка", date: flow.day, description: desc };
      const undo = await applyMoney(db, uid, st, "add_transaction", args);
      await logAction(db, uid, "add_transaction", args, `+${n} ${desc} (готівка)`, undo);
    }
    flow.earned += n; flow.earned_note.push(`${desc} ${f(n)}${cash ? "" : " (картка — Моно підтягне)"}`);
    return nextStep(db, uid, chat, flow);
  }
  if (flow.await === "expenses") {
    flow.await = null; await setFlow(db, uid, flow);
    await capture(db, uid, chat, t, `Це готівкові витрати за ${flow.day} — дата ${flow.day}, рахунок Готівка.`);
    const s2 = await getState(db, uid);
    return nextStep(db, uid, chat, { ...s2.flow, ...flow, drafts: s2.flow?.drafts });
  }
  if (flow.await === "note") {
    await db.from("journal_entries").insert({ user_id: uid, day: flow.day, text: t });
    flow.await = null;
    if (/завтра|треба|зробити|задач/i.test(t)) await capture(db, uid, chat, t, `Витягни ЛИШЕ задачі на завтра (${addDays(flow.day, 1)}), решту ігноруй.`);
    const s2 = await getState(db, uid);
    return nextStep(db, uid, chat, { ...flow, drafts: s2.flow?.drafts });
  }
  if (flow.await === "buy") { await setFlow(db, uid, { ...flow, await: null }); return ask(db, uid, chat, `Чи можу купити: ${t}`, "buy"); }
  if (flow.await === "goal_add") {
    await setFlow(db, uid, { ...flow, await: null });
    const n = parseAmount(t); const st = await loadState(db, uid);
    const g = st.goals.find((x) => t.toLowerCase().includes(x.name.toLowerCase().slice(0, 5)));
    if (!(n > 0) || !g) return send(chat, `Не зрозумів. Формат: «Тенеріфе 2000». Цілі: ${st.goals.map((x) => esc(x.name)).join(", ")}`);
    const args = { goal: g.name, amount_uah: n };
    const undo = await applyMoney(db, uid, st, "goal_contribute", args);
    const id = await logAction(db, uid, "goal_contribute", args, `Відкладено ${n} → ${g.name}`, undo);
    return send(chat, `✓ ${f(n)} ₴ → «${esc(g.name)}»`, { reply_markup: kb([[b("↩️ Скасувати", `un:${id}`)]]) });
  }
  if (flow.await === "situation") { await setFlow(db, uid, { ...flow, await: null }); return ask(db, uid, chat, t, "goals"); }

  // вільний текст: питання → Claude-порадник, інакше → чернетки записів
  if (/\?\s*$/.test(t) || /^(чи|можу|скільки|як |що |порадь|проаналізуй|поясни|чому)/i.test(t)) return ask(db, uid, chat, t);
  return capture(db, uid, chat, t);
}

// ---------- Кнопки ----------
async function onCallback(db: any, uid: string, chat: number, cq: any, s: any) {
  const data: string = cq.data || "";
  const flow = s.flow || {};
  await tg("answerCallbackQuery", { callback_query_id: cq.id });
  const msgId = cq.message?.message_id;
  const drop = () => tg("editMessageReplyMarkup", { chat_id: chat, message_id: msgId, reply_markup: { inline_keyboard: [] } });
  const [k, v, id] = data.split(":");

  if (k === "ci") {
    await drop();
    if (v === "go") return startCheckin(db, uid, chat);
    if (v === "snooze") { await db.from("tg_state").update({ snooze_until: new Date(Date.now() + 3600e3).toISOString() }).eq("user_id", uid); return send(chat, "⏰ Нагадаю через годину."); }
    if (v === "skip") { await db.from("params").update({ last_tg_checkin: logicalDay() }).eq("user_id", uid); return send(chat, "Ок, сьогодні без чек-іну. Відпочивай."); }
  }
  if (flow.mode === "checkin" && k === "u") {
    await drop();
    if (v === "other") { flow.await = "uklon_amount"; await setFlow(db, uid, flow); return send(chat, "Скільки чистими?"); }
    const n = Number(v);
    if (n === 0) return nextStep(db, uid, chat, flow);
    flow.net = n; await setFlow(db, uid, flow);
    return stepUklonCash(chat, n);
  }
  if (flow.mode === "checkin" && k === "uc") {
    await drop();
    if (v === "other") { flow.await = "uklon_cash"; await setFlow(db, uid, flow); return send(chat, "Скільки готівкою?"); }
    await recordShift(db, uid, flow, flow.net, Math.min(Number(v), flow.net));
    return nextStep(db, uid, chat, flow);
  }
  if (flow.mode === "checkin" && k === "oi") {
    await drop();
    if (v === "text") { flow.await = "other_income"; await setFlow(db, uid, flow); return send(chat, "Сума і що це. Якщо готівкою — так і напиши («800 репетиторство готівкою»)."); }
    return nextStep(db, uid, chat, flow);
  }
  if (k === "h") {
    if (v === "next") { await drop(); return nextStep(db, uid, chat, flow); }
    const day = flow.day || logicalDay();
    const { data: ex } = await db.from("habit_logs").select("id").eq("habit_id", v).eq("day", day).maybeSingle();
    if (ex) await db.from("habit_logs").delete().eq("id", ex.id);
    else await db.from("habit_logs").insert({ user_id: uid, habit_id: v, day, value: 1 });
    // перемалювати кнопки
    const rows = (cq.message?.reply_markup?.inline_keyboard || []).map((row: Btn[]) => row.map((x) =>
      x.callback_data === `h:${v}` ? { ...x, text: (x.text.startsWith("✅") ? "⬜" : "✅") + x.text.slice(x.text.indexOf(" ")) } : x));
    return tg("editMessageReplyMarkup", { chat_id: chat, message_id: msgId, reply_markup: { inline_keyboard: rows } });
  }
  if (k === "t") {
    if (v === "next") { await drop(); return nextStep(db, uid, chat, flow); }
    if (v === "i") return;
    const { data: task } = await db.from("tasks").select("*").eq("id", id).eq("user_id", uid).maybeSingle();
    if (!task) return;
    const st = await loadState(db, uid);
    let note = "";
    if (v === "d") { await runImmediate(db, uid, st, "complete_task", { id }); note = `✅ ${task.title}`; if (flow.mode === "checkin") flow.done = (flow.done || 0) + 1; }
    if (v === "x") { await db.from("tasks").update({ status: "cancelled" }).eq("id", id); note = `✖️ ${task.title}`; }
    if (v === "p") {
      const to = addDays(flow.mode === "checkin" ? flow.day : logicalDay(), 1);
      const cnt = (task.postponed_count || 0) + 1;
      await db.from("tasks").update({ due_date: to, postponed_count: cnt }).eq("id", id);
      note = `➡️ ${task.title} → ${to}`;
      if (flow.mode === "checkin") flow.moved = (flow.moved || 0) + 1;
      if (cnt >= 3) await send(chat, `«${esc(task.title)}» переносиш уже ${cnt}-й раз. Значить, задача або завелика, або не важлива. Що робимо?`, {
        reply_markup: kb([[b("✂️ Розбити на кроки", `tp:split:${id}`)], [b("📦 У беклог (без дати)", `tp:back:${id}`), b("🗑 Викинути", `tp:del:${id}`)]]),
      });
    }
    if (flow.mode === "checkin") await setFlow(db, uid, flow);
    const rows = (cq.message?.reply_markup?.inline_keyboard || []).filter((row: Btn[]) => !row.some((x) => x.callback_data.endsWith(id)));
    await tg("editMessageReplyMarkup", { chat_id: chat, message_id: msgId, reply_markup: { inline_keyboard: rows } });
    return send(chat, esc(note), { disable_notification: true });
  }
  if (k === "tp") {
    await drop();
    const { data: task } = await db.from("tasks").select("title").eq("id", id).maybeSingle();
    if (v === "back") { await db.from("tasks").update({ due_date: null, postponed_count: 0 }).eq("id", id); return send(chat, "📦 У беклозі."); }
    if (v === "del") { await db.from("tasks").update({ status: "cancelled" }).eq("id", id); return send(chat, "🗑 Викинув."); }
    if (v === "split") return ask(db, uid, chat, `Задачу «${task?.title}» (id ${id}) я постійно переношу. Розбий її на 2–4 маленькі кроки по 15–45 хв: створи їх як окремі задачі на найближчі дні (create_task) і видали або закрий стару (delete_task). Коротко поясни.`);
  }
  if (flow.mode === "checkin" && k === "ex") {
    await drop();
    if (v === "text") { flow.await = "expenses"; await setFlow(db, uid, flow); return send(chat, "Пиши або надиктовуй: «кава 60, заправка 500 готівкою»"); }
    return nextStep(db, uid, chat, flow);
  }
  if (flow.mode === "checkin" && k === "dn") {
    await drop();
    if (v === "skip") return nextStep(db, uid, chat, flow);
  }
  if (k === "dr") {
    await drop();
    const items = flow.drafts || [];
    await setFlow(db, uid, { ...flow, drafts: null });
    if (v === "ok" && items.length) return commitDrafts(db, uid, chat, items);
    return send(chat, "Скасовано.");
  }
  if (k === "ga") {
    await drop();
    if (v === "later") { await setFlow(db, uid, { drafts: flow.drafts || null }); return send(chat, "Ок. Коли відкладеш — 🎯 Цілі → «Відклав гроші»."); }
    const st = await loadState(db, uid);
    const out: string[] = [];
    for (const p of flow.alloc || []) {
      const args = { goal: p.name, amount_uah: p.uah, day: flow.day };
      const undo = await applyMoney(db, uid, st, "goal_contribute", args);
      await logAction(db, uid, "goal_contribute", args, `Відкладено ${p.uah} → ${p.name}`, undo);
      out.push(`${esc(p.name)} +${f(p.uah)} ₴`);
    }
    await setFlow(db, uid, { drafts: flow.drafts || null });
    return send(chat, `✓ ${out.join(", ")}. Переклади ці суми в банки Моно, щоб не з'їлись.`);
  }
  if (k === "g") {
    await drop();
    if (v === "add") { await setFlow(db, uid, { ...flow, await: "goal_add" }); return send(chat, "Куди і скільки? Наприклад «Тенеріфе 2000» або «весілля 5000»."); }
    if (v === "sit") { await setFlow(db, uid, { ...flow, await: "situation" }); return send(chat, "Опиши, що змінилось: отримав/витратив гроші, нова ціна, інша дата, батьки допоможуть тощо. Перерахую план."); }
  }
  if (k === "ai") { await drop(); return ask(db, uid, chat, v === "budget" ? "Налаштуй мій бюджет під цілі." : "Переглянь мої цілі і план накопичень.", v as any); }
  if (k === "pa" || k === "pr") {
    await drop();
    const { data: act } = await db.from("ai_actions").select("*").eq("user_id", uid).eq("id", v).eq("status", "proposed").maybeSingle();
    if (!act) return send(chat, "Цю пропозицію вже оброблено.");
    if (k === "pr") { await db.from("ai_actions").update({ status: "rejected" }).eq("id", v); return send(chat, "Відхилено."); }
    const st = await loadState(db, uid);
    const undo = await applyMoney(db, uid, st, act.tool, act.args);
    await db.from("ai_actions").update({ status: "applied", undo }).eq("id", v);
    return send(chat, `✓ Застосовано: ${esc((act.preview || [])[0] || act.tool)}`, { reply_markup: kb([[b("↩️ Скасувати", `un:${v}`)]]) });
  }
  if (k === "un") {
    await drop();
    const { data: act } = await db.from("ai_actions").select("*").eq("user_id", uid).eq("id", v).eq("status", "applied").maybeSingle();
    if (!act) return send(chat, "Вже скасовано або не знайдено.");
    await revert(db, uid, act.undo || []);
    await db.from("ai_actions").update({ status: "undone" }).eq("id", v);
    return send(chat, "↩️ Скасовано.");
  }
  if (k === "aa" || k === "ar") {
    await drop();
    const { data: adv } = await db.from("ai_advice").select("*").eq("id", v).eq("user_id", uid).maybeSingle();
    if (!adv) return;
    if (k === "ar") {
      await db.from("ai_advice").update({ status: "rejected" }).eq("id", v);
      await db.from("ai_facts").insert({ user_id: uid, kind: "rejected", text: `Не пропонувати: «${adv.title}»` });
      return send(chat, "Ок, більше не пропоную.");
    }
    await db.from("ai_advice").update({ status: "accepted" }).eq("id", v);
    await db.from("ai_facts").insert({ user_id: uid, kind: "habit", text: `Взяв у роботу: ${adv.title}` });
    return send(chat, "✓ Взяв у роботу.");
  }
}

// ---------- Вебхук ----------
export default async function handler(req: Request): Promise<Response> {
  const db = admin();
  const secret = await cfg(db, "cron_secret");
  if (req.headers.get("x-telegram-bot-api-secret-token") !== secret) return json({ error: "forbidden" }, 403);
  const uid = (await cfg(db, "owner_uid"))!;
  const upd = await req.json().catch(() => ({}));
  const s = await getState(db, uid);
  const msg = upd.message;
  const cq = upd.callback_query;
  const chat: number = msg?.chat?.id ?? cq?.message?.chat?.id;
  try {
    // прив'язка: /start <link_token>
    if (msg?.text?.startsWith("/start ") && msg.text.split(" ")[1] === s?.link_token) {
      await db.from("tg_state").update({ chat_id: chat, flow: {} }).eq("user_id", uid);
      await send(chat, "Підключено ✓ Це твій планер.\n\n• Ранковий бриф з задачами\n• Вечірній чек-ін з кнопками\n• Пиши або надиктовуй що завгодно — розкладу в записи\n• Питання з «?» — порада з цифрами\n• 🎯 Цілі — скільки відкладати й куди\n\nСпробуй: «завтра о 10 подзвонити в деканат» або «чи вкладаюсь я в Тенеріфе?»", { reply_markup: MENU });
      return json({ ok: true });
    }
    if (!s?.chat_id || chat !== Number(s.chat_id)) return json({ ok: true }); // чужі чати ігноруємо
    if (cq) await onCallback(db, uid, chat, cq, s);
    else if (msg?.voice || msg?.audio) {
      const v = msg.voice || msg.audio;
      const text = await transcribe(db, uid, v.file_id, v.duration || 10);
      if (text === null) await send(chat, "Голосові поки не підключені (немає ключа розпізнавання). Надиктуй через мікрофон на клавіатурі — це те саме.");
      else if (!text) await send(chat, "Не розчув, повтори.");
      else { await send(chat, `🎙 <i>${esc(text)}</i>`, { disable_notification: true }); await onText(db, uid, chat, text, s); }
    } else if (msg?.text) await onText(db, uid, chat, msg.text, s);
    else if (msg?.photo) await send(chat, "Скриншоти Уклону розпізнаватиму в наступній фазі. Поки напиши суму текстом.");
  } catch (e) {
    console.log("tg handler error", (e as Error).stack);
    if (chat) await send(chat, `⚠️ Помилка: ${esc((e as Error).message)}`);
  }
  return json({ ok: true });
}

// ---------- Виклики з крону ----------
export async function tgTick(db: any, uid: string, log: string[]) {
  if (!TOKEN()) return;
  const secret = await cfg(db, "cron_secret");
  let s = await getState(db, uid);
  if (!s) { await db.from("tg_state").insert({ user_id: uid }); s = await getState(db, uid); }
  // 1) вебхук і меню команд — один раз
  if (!s.webhook_set) {
    const url = `${Deno.env.get("SUPABASE_URL")}/functions/v1/api/tg`;
    const r = await tg("setWebhook", { url, secret_token: secret, allowed_updates: ["message", "callback_query"], drop_pending_updates: true });
    const me = await tg("getMe", {});
    await tg("setMyCommands", { commands: [
      { command: "checkin", description: "Чек-ін зараз" }, { command: "today", description: "Задачі на сьогодні" },
      { command: "budget", description: "Бюджет місяця" }, { command: "goals", description: "Цілі й скільки відкладати" },
      { command: "buy", description: "Чи можу купити?" }, { command: "settings", description: "Налаштування" },
    ] });
    await db.from("tg_state").update({ webhook_set: !!r?.ok, bot_username: me?.result?.username || null }).eq("user_id", uid);
    log.push("tg webhook " + (r?.ok ? "set" : "FAILED"));
  }
  if (!s.chat_id) return;
  const now = localNow();
  const { data: p } = await db.from("params").select("*").eq("user_id", uid).single();
  // 2) чек-ін за розкладом
  const day = logicalDay();
  const weekend = [0, 6].includes(dow(day));
  const at = String(weekend ? p.tg_checkin_weekend : p.tg_checkin_weekday || "00:40").slice(0, 5);
  const due = at < "05:00" ? (now.time < "05:00" && now.time >= at) : now.time >= at;
  if (due && p.last_tg_checkin !== day && s.flow?.mode !== "checkin") {
    await db.from("params").update({ last_tg_checkin: day }).eq("user_id", uid);
    await checkinPrompt(db, uid, s.chat_id);
    log.push("tg checkin prompt");
  }
  // 3) відкладене нагадування
  if (s.snooze_until && new Date(s.snooze_until) <= new Date()) {
    await db.from("tg_state").update({ snooze_until: null }).eq("user_id", uid);
    await checkinPrompt(db, uid, s.chat_id);
    log.push("tg snooze fired");
  }
}

/** Курси НБУ (USD, EUR) раз на день */
export async function updateRates(db: any, uid: string, log: string[]) {
  const today = localNow().date;
  const { data: p } = await db.from("params").select("rates_updated").eq("user_id", uid).single();
  if (p?.rates_updated === today) return;
  const r = await fetch("https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?json");
  if (!r.ok) return;
  const list = await r.json();
  const get = (cc: string) => list.find((x: any) => x.cc === cc)?.rate;
  const usd = get("USD"), eur = get("EUR");
  if (usd && eur) {
    await db.from("params").update({ usd_rate: Math.round(usd * 100) / 100, eur_rate: Math.round(eur * 100) / 100, rates_updated: today }).eq("user_id", uid);
    log.push(`rates USD ${usd} EUR ${eur}`);
  }
}
