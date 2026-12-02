// Функція «grow»: програма вільної людини.
//   /grow/app  — дії застосунку (уроки, перевірка, картки, огляд тижня), з JWT користувача
//   /grow/tg   — вебхук Telegram: свої кнопки обробляє тут, решту пересилає в api/tg
//   /grow/tick — крон кожні 15 хв: вечірні 3 пункти, ранкове питання про сон, огляд тижня, фікс завислого чек-іну
import { admin, json, cors, cfg, localNow, logicalDay, tg, send, kb, b, mdToHtml } from "./lite.ts";
import { appHandler, weeklyReview, dayScore, mondayOf } from "./r_grow.ts";

const MENU = {
  keyboard: [
    [{ text: "🌱 Ріст" }, { text: "📝 Чек-ін" }, { text: "📋 Сьогодні" }],
    [{ text: "💰 Бюджет" }, { text: "🎯 Цілі" }],
    [{ text: "🛒 Чи можу купити?" }, { text: "⚙️ Налаштування" }],
  ],
  resize_keyboard: true, is_persistent: true,
};
const LABEL: Record<string, string> = { move: "🏃 Рух", program: "📚 Програма", fun_ok: "📵 Розваги ≤ 1 год" };

async function row(db: any, uid: string, day: string) {
  const { data } = await db.from("fp_days").select("*").eq("user_id", uid).eq("day", day).maybeSingle();
  return data || { day };
}
function keyboard(r: any, day: string) {
  const rows = Object.entries(LABEL).map(([k, l]) => [b(`${r[k] ? "✅" : "⬜"} ${l}`, `fp:${k}:${day}`)]);
  rows.push([b("Готово ✓", `fp:ok:${day}`)]);
  return kb(rows);
}
async function weekText(db: any, uid: string, day: string) {
  const { data } = await db.from("fp_days").select("*").eq("user_id", uid).gte("day", mondayOf(day)).lte("day", day);
  return `Тиждень: <b>${(data || []).reduce((s: number, r: any) => s + dayScore(r), 0)}/28</b>`;
}
async function prompt(db: any, uid: string, chat: number, day: string) {
  await send(chat, `🌱 День ${day}. Відміть, що було (сон спитаю зранку):\n${await weekText(db, uid, day)}`, { reply_markup: keyboard(await row(db, uid, day), day) });
}
async function sleepAsk(chat: number, day: string) {
  await send(chat, `😴 О котрій ліг після ${day}?`, {
    reply_markup: kb([[b("До 00:45 ✅", `fs:y:${day}`)], [b("00:45–01:30", `fs:n1:${day}`), b("Пізніше", `fs:n2:${day}`)]]),
  });
}
async function onCallback(db: any, uid: string, chat: number, cq: any) {
  const [k, v, day] = String(cq.data).split(":");
  const msgId = cq.message?.message_id;
  await tg("answerCallbackQuery", { callback_query_id: cq.id });
  const now = new Date().toISOString();
  if (k === "fs") {
    const ok = v === "y";
    await db.from("fp_days").upsert({ user_id: uid, day, sleep_ok: ok, bed_time: ok ? "до 00:45" : v === "n1" ? "00:45–01:30" : "після 01:30", updated_at: now }, { onConflict: "user_id,day" });
    await tg("editMessageReplyMarkup", { chat_id: chat, message_id: msgId, reply_markup: { inline_keyboard: [] } });
    return send(chat, `${ok ? "✅ Сон зараховано." : "Записав. Сьогодні мета — лягти до 00:45."} ${await weekText(db, uid, day)}`);
  }
  if (v === "ok") {
    await tg("editMessageReplyMarkup", { chat_id: chat, message_id: msgId, reply_markup: { inline_keyboard: [] } });
    const r = await row(db, uid, day);
    const n = (r.move ? 1 : 0) + (r.program ? 1 : 0) + (r.fun_ok ? 1 : 0);
    return send(chat, `${n === 3 ? "🔥 3 з 3." : `${n} з 3.`} ${await weekText(db, uid, day)}\nТелефон на зарядку — і спати до 00:45.`);
  }
  if (!LABEL[v]) return;
  const r = await row(db, uid, day);
  const patch: any = { user_id: uid, day, updated_at: now, [v]: !r[v] };
  await db.from("fp_days").upsert(patch, { onConflict: "user_id,day" });
  return tg("editMessageReplyMarkup", { chat_id: chat, message_id: msgId, reply_markup: keyboard({ ...r, ...patch }, day) });
}

async function tgHook(req: Request) {
  const db = admin();
  const secret = await cfg(db, "cron_secret");
  if (req.headers.get("x-telegram-bot-api-secret-token") !== secret) return json({ error: "forbidden" }, 403);
  const raw = await req.text();
  let upd: any = {};
  try { upd = JSON.parse(raw); } catch { /* */ }
  const uid = (await cfg(db, "owner_uid"))!;
  const { data: s } = await db.from("tg_state").select("chat_id").eq("user_id", uid).maybeSingle();
  const cq = upd.callback_query;
  const text = String(upd.message?.text || "").trim();
  const chat = upd.message?.chat?.id ?? cq?.message?.chat?.id;
  const mine = s?.chat_id && chat === Number(s.chat_id);
  try {
    if (mine && cq && /^(fp|fs):/.test(cq.data || "")) { await onCallback(db, uid, chat, cq); return json({ ok: true }); }
    if (mine && (text === "🌱 Ріст" || text === "/grow")) { await prompt(db, uid, chat, logicalDay()); return json({ ok: true }); }
  } catch (e) {
    console.log("grow tg error", (e as Error).stack);
    return json({ ok: true });
  }
  // усе інше — основному боту
  await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/api/tg`, {
    method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret! }, body: raw,
  }).catch((e) => console.log("forward error", e));
  return json({ ok: true });
}

async function tick(req: Request) {
  const db = admin();
  const secret = await cfg(db, "cron_secret");
  if (new URL(req.url).searchParams.get("k") !== secret) return json({ error: "forbidden" }, 403);
  const uid = await cfg(db, "owner_uid");
  if (!uid) return json({ ok: true });
  const log: string[] = [];
  const { data: s } = await db.from("tg_state").select("*").eq("user_id", uid).maybeSingle();
  const { data: p } = await db.from("params").select("*").eq("user_id", uid).single();
  const now = localNow();
  const day = logicalDay();
  // 0) Вебхук на «grow» — один раз
  if ((await cfg(db, "grow_webhook")) !== "1" && Deno.env.get("PLANNER_BOT_TOKEN")) {
    const r = await tg("setWebhook", { url: `${Deno.env.get("SUPABASE_URL")}/functions/v1/grow/tg`, secret_token: secret, allowed_updates: ["message", "callback_query"] });
    if (r?.ok) {
      await db.from("app_config").upsert({ key: "grow_webhook", value: "1" }, { onConflict: "key" });
      await tg("setMyCommands", { commands: [
        { command: "grow", description: "Ріст: відмітити день" }, { command: "checkin", description: "Чек-ін зараз" },
        { command: "today", description: "Задачі на сьогодні" }, { command: "budget", description: "Бюджет місяця" },
        { command: "goals", description: "Цілі й скільки відкладати" }, { command: "buy", description: "Чи можу купити?" },
        { command: "settings", description: "Налаштування" },
      ] });
      if (s?.chat_id) await send(s.chat_id, "🌱 <b>Програма вільної людини підключена.</b>\n\n• О 23:50 — 3 кнопки: рух, програма, розваги ≤ 1 год\n• Зранку — питання, о котрій ліг\n• Неділя 20:00 — огляд тижня від Claude\n• Кнопка «🌱 Ріст» — відмітити будь-коли", { reply_markup: MENU });
      log.push("grow webhook set");
    } else log.push("grow webhook FAILED");
  }
  if (!s?.chat_id) return json({ ok: true, log });
  // 1) завислий чек-ін з минулого дня блокував усі наступні нагадування
  if (s.flow?.mode === "checkin" && s.flow.day !== day) {
    await db.from("tg_state").update({ flow: {} }).eq("user_id", uid);
    log.push("stale checkin reset");
  }
  try {
    const at = String(p.fp_checkin_time || "23:50").slice(0, 5);
    if (now.time >= at && now.date === day && p.last_fp_prompt !== day) {
      await db.from("params").update({ last_fp_prompt: day }).eq("user_id", uid);
      await prompt(db, uid, s.chat_id, day);
      log.push("fp prompt");
    }
    if (now.time >= "08:00" && now.time < "12:00" && p.last_fp_sleep !== now.date) {
      await db.from("params").update({ last_fp_sleep: now.date }).eq("user_id", uid);
      const y = new Date(now.date + "T12:00:00"); y.setDate(y.getDate() - 1);
      await sleepAsk(s.chat_id, y.toISOString().slice(0, 10));
      log.push("sleep ask");
    }
    if (now.dow === 0 && now.time >= "20:00" && p.last_fp_weekly !== now.date) {
      await db.from("params").update({ last_fp_weekly: now.date }).eq("user_id", uid);
      const w = await weeklyReview(db, uid);
      await send(s.chat_id, `<b>🌱 Огляд тижня №${w.weekN}: ${w.score}/28</b>\n\n${mdToHtml(w.text)}`);
      log.push("weekly");
    }
  } catch (e) { log.push("error: " + (e as Error).message); }
  return json({ ok: true, at: now.iso, log });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const route = new URL(req.url).pathname.split("/").filter(Boolean).pop();
  try {
    if (route === "app") return await appHandler(req);
    if (route === "tg") return await tgHook(req);
    if (route === "tick") return await tick(req);
    return json({ error: "unknown route " + route }, 404);
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
