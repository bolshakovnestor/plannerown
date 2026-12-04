// Щоденник опрацювання книжки/курсу: запис дня або питання → відповідь Claude + оновлений конспект.
import { claude, monthSpendUSD, logicalDay, MODEL_DEEP } from "./lite.ts";

const SEP = "===КОНСПЕКТ===";
const PSEP = "===ПРОГРЕС===";
const hm = (m: number) => `${Math.floor(m / 60)}:${String(Math.round(m % 60)).padStart(2, "0")}`;
const ABOUT = `Нестор, 22 роки, Івано-Франківськ. Інженер із закупівель і перекладач на цементному заводі (новий власник — тайванська компанія), вечорами таксує в Uklon, репетитор англійської. Весілля 7.08.2027. Закінчує магістратуру з філології, вчить прикладну механіку. Християнин. Сильні сторони: любов до людей, мудрість, чесність, духовність, надія, напористість. Слабкі: наполегливість, самодисципліна, організованість (тести). Зараз Програма вільної людини, фаза 0 «Енергія»: сон до 00:45, рух, телефон ≤ 1 год розваг. Вільний час — аудіокниги за кермом.`;

const MODES: Record<string, string> = {
  entry: "",
  quiz: "Перевір мене: постав 3 питання на пригадування й розуміння з того, що я вже опрацював (за конспектом і записами). Тільки питання, без відповідей. Відповідати буду наступним повідомленням.",
  apply: "Як застосувати те, що я вже опрацював, до мого життя цього тижня? Дай 2–3 дуже конкретні дії під мою ситуацію.",
  summary: "Підсумуй усе, що я опрацював на сьогодні: головні ідеї, мої інсайти, що варто повторити.",
};

export async function study(db: any, uid: string, itemId: string, text: string, mode = "entry") {
  const { data: item } = await db.from("fp_items").select("*").eq("id", itemId).eq("user_id", uid).single();
  if (!item) throw new Error("Матеріал не знайдено");
  const { data: p } = await db.from("params").select("ai_budget_usd").eq("user_id", uid).single();
  if ((await monthSpendUSD(db, uid)) >= Number(p?.ai_budget_usd || 5)) throw new Error("Ліміт AI на місяць вичерпано — підніми його в Налаштуваннях");
  const msg = (MODES[mode] || "") || text.trim();
  if (!msg) throw new Error("Порожній запис");
  const day = logicalDay();

  const { data: hist } = await db.from("fp_study").select("role,content,day").eq("item_id", itemId).order("created_at", { ascending: false }).limit(14);
  const past = (hist || []).reverse();
  const { count: daysBefore } = await db.from("fp_study").select("day", { count: "exact", head: true }).eq("item_id", itemId).eq("role", "user");

  await db.from("fp_study").insert({ user_id: uid, item_id: itemId, role: "user", content: msg, day });

  const system = `Ти — наставник-співрозмовник Нестора з опрацювання матеріалу: «${item.title}»${item.author ? ` (${item.author})` : ""}. Українською, звертайся «бро», без води й дисклеймерів.
Про нього: ${ABOUT}
Мета — не просто прослухати, а засвоїти й застосувати. Коли він розповідає, що запам'ятав:
1) коротко підтвердь, що зрозумів правильно (1 речення);
2) якщо щось неточно або хибно щодо змісту матеріалу — прямо поправ і поясни; якщо не впевнений у деталях книжки — так і скажи, не вигадуй цитат, номерів розділів чи фактів;
3) зв'яжи ідею з його реальним життям (робота, таксі, сон, Віка, гроші, віра) — 1–2 речення;
4) закінчи 1 питанням, яке змусить подумати глибше або пригадати (не більше 2).
Якщо він відповідає на твої питання — оціни відповідь чесно, доповни, чого бракує.
Обсяг відповіді — до 180 слів, markdown.
Після відповіді ОБОВ'ЯЗКОВО напиши рядок ${SEP} і під ним ОНОВЛЕНИЙ конспект усього опрацьованого (markdown, до 250 слів): «## Головні ідеї» (пункти), «## Мої інсайти» (його власні думки й застосування), «## Повторити / відкриті питання». Збережи все цінне з попереднього конспекту й додай нове.
Якщо в ЦЬОМУ його повідомленні є дані про обсяг прослуханого/прочитаного (хвилини, години, «дійшов до 1:20», «з 5 годин», «розділ 4 з 20», «половину») — після конспекту напиши рядок ${PSEP} і під ним ОДИН рядок JSON:
{"position_min": позиція в хвилинах від початку або null, "delta_min": скільки хвилин прослухав саме зараз або null, "total_min": загальна тривалість у хвилинах або null, "percent": відсоток пройденого або null}
Позицію («я на 1:20», «дійшов до 80-ї хвилини») пиши в position_min, а «прослухав 40 хвилин» — у delta_min. Розділи/сторінки переводь у percent. Години переводь у хвилини (5 год 30 хв = 330). Якщо даних про обсяг немає — блок ${PSEP} не пиши взагалі. Не згадуй цей блок у відповіді.`;

  const prog = item.total_min ? `Прослухано: ${hm(item.done_min || 0)} з ${hm(item.total_min)} (${item.progress}%).` : `Прогрес: ${item.progress || 0}%${item.done_min ? `, прослухано ${hm(item.done_min)}` : ""}; загальна тривалість невідома.`;
  const context = `Попередній конспект:\n${item.summary || "(ще порожній — це перший запис)"}\n\n${prog}\nЗаписів у щоденнику до сьогодні: ${daysBefore || 0}. Сьогодні: ${day}.`;
  const messages: any[] = [{ role: "user", content: context }, { role: "assistant", content: "Зрозумів, продовжуємо." }];
  for (const h of past) {
    const last = messages[messages.length - 1];
    if (last.role === h.role) last.content += "\n\n" + h.content; else messages.push({ role: h.role, content: h.content });
  }
  const last = messages[messages.length - 1];
  if (last.role === "user") last.content += "\n\n" + msg; else messages.push({ role: "user", content: msg });

  const out = await claude(db, uid, { model: MODEL_DEEP, max_tokens: 1600, system, messages });
  const full = (out.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n").trim();
  const [body, progRaw] = full.includes(PSEP) ? [full.split(PSEP)[0], full.split(PSEP)[1]] : [full, ""];
  const [reply, summary] = body.includes(SEP) ? [body.split(SEP)[0].trim(), body.split(SEP)[1].trim()] : [body.trim(), ""];
  // Прогрес: позиція / приріст / загальна тривалість / відсоток
  let progress: any = null;
  try {
    const m = progRaw.match(/\{[\s\S]*?\}/);
    if (m) {
      const j = JSON.parse(m[0]);
      const num = (v: any) => (v === null || v === undefined || v === "" || !isFinite(+v) ? null : Math.max(0, Math.round(+v)));
      const total = num(j.total_min) ?? item.total_min ?? null;
      let done = item.done_min || 0;
      if (num(j.position_min) !== null) done = num(j.position_min)!;
      else if (num(j.delta_min) !== null) done += num(j.delta_min)!;
      else if (total && num(j.percent) !== null) done = Math.round((total * Math.min(100, num(j.percent)!)) / 100);
      let pct = item.progress || 0;
      if (total) { done = Math.min(done, total); pct = Math.min(100, Math.round((done / total) * 100)); }
      else if (num(j.percent) !== null) pct = Math.min(100, num(j.percent)!);
      progress = { total_min: total, done_min: done, progress: pct };
    }
  } catch { /* блок прогресу необов'язковий */ }

  await db.from("fp_study").insert({ user_id: uid, item_id: itemId, role: "assistant", content: reply, day });
  const patch: any = {};
  if (summary) { patch.summary = summary; patch.summary_at = new Date().toISOString(); }
  if (item.status === "todo") patch.status = "doing";
  if (progress) Object.assign(patch, progress);
  if (Object.keys(patch).length) await db.from("fp_items").update(patch).eq("id", itemId);
  // Опрацював матеріал — пункт «Програма» на сьогодні зараховано
  await db.from("fp_days").upsert({ user_id: uid, day, program: true, updated_at: new Date().toISOString() }, { onConflict: "user_id,day" });
  return { reply, summary: summary || item.summary, day, progress };
}

// Розпізнавання голосу для щоденника: gpt-4o-transcribe, а якщо порожньо чи підозріло коротко — whisper-1.
export async function transcribe(db: any, uid: string, b64: string, mimeIn: string, seconds: number) {
  const key = Deno.env.get("OPENAI_API_KEY");
  if (!key) throw new Error("NO_OPENAI_KEY");
  const bin = Uint8Array.from(atob(b64 || ""), (c) => c.charCodeAt(0));
  if (bin.length < 1000) return { text: "" };
  const mime = String(mimeIn || "audio/webm").split(";")[0];
  const ext = mime.includes("mp4") ? "mp4" : mime.includes("ogg") ? "ogg" : mime.includes("wav") ? "wav" : "webm";
  const secs = Math.max(1, Number(seconds) || bin.length / 4000);
  let best = "", lastErr = "";
  for (const model of ["gpt-4o-transcribe", "whisper-1"]) {
    const fd = new FormData();
    fd.append("file", new Blob([bin], { type: mime }), `voice.${ext}`);
    fd.append("model", model);
    fd.append("language", "uk");
    const r = await fetch("https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: fd });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { lastErr = j?.error?.message || `HTTP ${r.status}`; console.log("transcribe fail", model, lastErr); if (r.status === 401 || r.status === 429) break; continue; }
    await db.from("ai_usage").insert({ user_id: uid, model, input_tokens: 0, output_tokens: 0, cost_usd: (secs / 60) * 0.006 });
    const text = String(j.text || "").trim();
    console.log("transcribe", model, `${secs}s`, `${bin.length}B`, `${text.length} chars`);
    if (text.length > best.length) best = text;
    if (best.length >= secs * 3) break; // нормальна мова ~10–15 символів/с; менше 3/с — пробуємо другу модель
  }
  if (!best && lastErr) throw new Error(lastErr);
  return { text: best };
}
