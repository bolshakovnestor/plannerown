// Щоденник опрацювання книжки/курсу: запис дня або питання → відповідь Claude + оновлений конспект.
import { claude, monthSpendUSD, logicalDay, MODEL_DEEP } from "./lite.ts";

const SEP = "===КОНСПЕКТ===";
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
Після відповіді ОБОВ'ЯЗКОВО напиши рядок ${SEP} і під ним ОНОВЛЕНИЙ конспект усього опрацьованого (markdown, до 250 слів): «## Головні ідеї» (пункти), «## Мої інсайти» (його власні думки й застосування), «## Повторити / відкриті питання». Збережи все цінне з попереднього конспекту й додай нове.`;

  const context = `Попередній конспект:\n${item.summary || "(ще порожній — це перший запис)"}\n\nЗаписів у щоденнику до сьогодні: ${daysBefore || 0}. Сьогодні: ${day}.`;
  const messages: any[] = [{ role: "user", content: context }, { role: "assistant", content: "Зрозумів, продовжуємо." }];
  for (const h of past) {
    const last = messages[messages.length - 1];
    if (last.role === h.role) last.content += "\n\n" + h.content; else messages.push({ role: h.role, content: h.content });
  }
  const last = messages[messages.length - 1];
  if (last.role === "user") last.content += "\n\n" + msg; else messages.push({ role: "user", content: msg });

  const out = await claude(db, uid, { model: MODEL_DEEP, max_tokens: 1600, system, messages });
  const full = (out.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n").trim();
  const [reply, summary] = full.includes(SEP) ? [full.split(SEP)[0].trim(), full.split(SEP)[1].trim()] : [full, ""];

  await db.from("fp_study").insert({ user_id: uid, item_id: itemId, role: "assistant", content: reply, day });
  const patch: any = {};
  if (summary) { patch.summary = summary; patch.summary_at = new Date().toISOString(); }
  if (item.status === "todo") patch.status = "doing";
  if (Object.keys(patch).length) await db.from("fp_items").update(patch).eq("id", itemId);
  // Опрацював матеріал — пункт «Програма» на сьогодні зараховано
  await db.from("fp_days").upsert({ user_id: uid, day, program: true, updated_at: new Date().toISOString() }, { onConflict: "user_id,day" });
  return { reply, summary: summary || item.summary, day };
}
