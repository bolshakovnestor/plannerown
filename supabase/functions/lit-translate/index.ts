// Літературний перекладач EN→UK. Рушій уривків і розділів книги + HTTP API. Спільне — core.ts, режим книги — book.ts.
// Кожен виклик action=run робить ОДИН крок у фоні й сам запускає наступний, тож усе йде на сервері. pg_cron підхоплює обірвані кроки.
import {
  db, json, CORS, ANTHROPIC_KEY, SELF_URL, STEP_LOCK_SECONDS, PRICES, appKey, cleanSource, words, segment, TRANSLATOR_CORE, ANALYSIS_PARTS, ANALYST_SYSTEM,
  sourceBlock, callClaude, submitBatch, pollBatch, between, parseParas, parseNotes, numbered, patch, addCost, effortFor, Opts, Usage, CreditError, creditMessage,
  creditInfo, setBalance, typo, fixRunningQuotes, qa, stripFn, curText, saveVersion, chosenUk,
} from "./core.ts";
import { bookAction, bookWorker, loadCtx, chapterSystem, rulesBlock, stepLearn, creditStop, patchBook, termLine } from "./book.ts";

async function stepAnalyze(p: any, k: number) {
  const part = ANALYSIS_PARTS[k];
  const prev = (p.analysis_parts || []).slice(0, k).join("\n\n");
  const task = part.task.replace("{{WEB}}", p.web_research ? " (за потреби скористайся вебпошуком, щоб звірити історичні факти, ціни, реалії епохи та усталені українські відповідники імен)" : "");
  const t0 = Date.now();
  const r = await callClaude({
    model: p.model, effort: effortFor(p, p.effort), maxTokens: 32000, webSearch: k === 1 && p.web_research,
    system: [
      { type: "text", text: ANALYST_SYSTEM },
      { type: "text", text: sourceBlock(p), cache_control: { type: "ephemeral" } },
    ],
    user: `${prev ? `<passport_so_far>\n${prev}\n</passport_so_far>\n\n` : ""}Прочитай увесь оригінальний текст повністю.\n\n${task}\n\nПочни відповідь одразу із заголовка «# ${part.title}».`,
    onText: (full) => { patch(p.id, { progress: full.slice(-5000) }).catch(() => {}); },
  });
  let text = r.text.trim();
  if (r.stop === "max_tokens") text += "\n\n_(частину обрізано через ліміт довжини)_";
  const parts = [...(p.analysis_parts || [])]; parts[k] = text;
  const fields: any = { analysis_parts: parts, progress: null, ...(await addCost(p, p.model, r.usage, `analysis:${part.key}`, Date.now() - t0)) };
  if (k === ANALYSIS_PARTS.length - 1) {
    fields.analysis = parts.join("\n\n---\n\n");
    if (p.pause_after_analysis && !p.approved) fields.status = "waiting_approval";
  }
  await patch(p.id, fields);
}

function translationSystem(p: any): any[] {
  if (p._ctx) return chapterSystem(p);
  return [
    { type: "text", text: TRANSLATOR_CORE },
    {
      type: "text",
      text: `${sourceBlock(p)}\n\n<translation_passport>\nНижче — затверджений перекладацький паспорт цього тексту: аналіз стилю автора, настрою, персонажів, реалій, образності та стратегії. Він обов'язковий до виконання; імена й терміни — строго за ним.\n\n${p.analysis}\n</translation_passport>`,
      cache_control: { type: "ephemeral" },
    },
  ];
}
function prevContext(p: any, i: number) {
  const prev = (p.segments as any[]).slice(Math.max(0, i - 2), i)
    .map((s) => stripFn((s.user || s.final || s.draft || []).join("\n\n"))).join("\n\n");
  return prev ? `<previous_translation>\n(Останні вже перекладені фрагменти — для зв'язності, тону й узгодженості імен. Не перекладай їх повторно.)\n${prev}\n</previous_translation>\n\n` : "";
}

// ───────────────────────── Примітки перекладача ─────────────────────────
const FOOTNOTE_RULES = `ПРИМІТКИ ПЕРЕКЛАДАЧА (виноски внизу сторінки):
• Додавай примітку лише там, де без неї сучасний український читач не зрозуміє важливого для сенсу і де це не можна природно передати в самому тексті: транслітеровані реалії, історичні постаті й події, установи, гроші й ціни епохи, спеціальні терміни, алюзії й цитати, гра слів, яку не вдалося відтворити (коротко — що було в оригіналі).
• Не пояснюй очевидного і того, що зрозуміло з контексту. Не дублюй пояснень, які вже були в попередніх фрагментах (список нижче).
• Позначай місце маркером [^k] одразу після слова, до розділового знака (наприклад: «бакалійника[^1],»). k — номер у межах цього фрагмента, від 1.
• Текст примітки: 1–3 речення, енциклопедично точний, у стилі приміток перекладача в українських виданнях, без слів «Прим. пер.» (їх додасть верстка). Лише перевірені факти; якщо не впевнений у факті — примітку не пиши.
• Орієнтир: 0–3 примітки на фрагмент; часто правильна кількість — нуль.`;

function fixFootnotes(paras: string[], raw: any[]): { paras: string[]; fn: { id: number; text: string }[] } {
  const notes = new Map<number, string>();
  for (const f of raw || []) { const id = +f?.id; if (id > 0 && f?.text) notes.set(id, String(f.text).trim()); }
  const used = new Set<number>();
  const out = paras.map((t) => (t || "").replace(/\[\^(\d+)\]/g, (m, d) => { const id = +d; if (notes.has(id) && !used.has(id)) { used.add(id); return m; } return ""; }));
  // перенумеровуємо 1..n у порядку появи
  const order: number[] = []; out.join("\n").replace(/\[\^(\d+)\]/g, (_m, d) => { order.push(+d); return ""; });
  const map = new Map(order.map((id, k) => [id, k + 1]));
  return {
    paras: out.map((t) => t.replace(/\[\^(\d+)\]/g, (_m, d) => `[^${map.get(+d)}]`)),
    fn: order.map((id) => ({ id: map.get(id)!, text: notes.get(id)! })),
  };
}
function explainedSoFar(p: any, i: number) {
  const list = (p.segments as any[]).slice(0, i).flatMap((s) => (s.fn || []).map((f: any) => "– " + String(f.text).slice(0, 140)));
  return list.length ? `<already_footnoted>\nУ попередніх фрагментах уже є такі примітки — не повторюй їх:\n${list.slice(-60).join("\n")}\n</already_footnoted>\n\n` : "";
}
function parseFootnotes(s: string | null): any[] { return parseNotes(s); }

// перевірки кодом + типографіка для готового фрагмента
function polishCode(p: any, segs: any[], i: number, paras: string[]) {
  let out = paras.map(typo);
  const pSrc = i > 0 ? segs[i - 1].src.slice(-1) : [], pUk = i > 0 ? curText(segs[i - 1]).slice(-1) : [];
  if (pSrc.length && pUk.length) out = fixRunningQuotes([...pSrc, ...segs[i].src], [...pUk, ...out]).slice(1); else out = fixRunningQuotes(segs[i].src, out);
  return out;
}
async function stepTranslate(p: any, i: number) {
  const seg = p.segments[i];
  const n = seg.src.length;
  const t0 = Date.now();
  const r = await callClaude({
    model: p.model, effort: effortFor(p, p.effort), maxTokens: 24000, system: translationSystem(p),
    user: `${prevContext(p, i)}Ти бачиш увесь оригінал вище. Переклади фрагмент ${i + 1} з ${p.segments.length} (${n} абз.), враховуючи все, що відбувається до і після нього, ідіостиль автора, настрій епізоду та всі правила паспорта.

<fragment>
${numbered(seg.src)}
</fragment>

Спершу подумки визнач, хто діє в сцені й де перебуває, настрій епізоду, регістр мови, ключові образи й ризиковані місця. Потім дай ЛИШЕ результат у форматі:
<draft>
[[1]] переклад першого абзацу
[[2]] переклад другого абзацу
…
</draft>
Рівно ${n} абзаців із номерами [[1]]…[[${n}]], відповідно до оригіналу. Діалогові репліки всередині одного абзацу оригіналу можна розбити на рядки, але номер абзацу один.`,
    onText: (full) => { patch(p.id, { progress: full.slice(-5000) }).catch(() => {}); },
  });
  const block = between(r.text, "draft") ?? r.text;
  const paras = parseParas(block, n);
  if (!paras) throw new Error("Не вдалося розібрати переклад фрагмента " + (i + 1));
  const segs = [...p.segments]; segs[i] = { ...seg, draft: paras, final: null, notes: [], pol: false };
  segs[i].draft = polishCode(p, segs, i, paras);
  p.segments = segs;
  await patch(p.id, { segments: segs, progress: null, ...(await addCost(p, p.model, r.usage, `translate:${i + 1}`, Date.now() - t0)) });
}

// Редактор повертає ЛИШЕ правки (а не весь текст) — це головна економія.
function reviewOpts(p: any, i: number): Opts {
  const seg = p.segments[i], checks = qa(seg.src, seg.draft, p._ctx?.terms || []);
  return {
    model: p.model, effort: effortFor(p, p.effort), maxTokens: 20000, system: translationSystem(p),
    user: `${prevContext(p, i)}Тепер ти — головний літературний редактор видавництва і водночас прискіпливий перевіряльник точності. Перед тобою фрагмент ${i + 1} з ${p.segments.length}: оригінал і чернетка перекладу.

<source>
${numbered(seg.src)}
</source>

<draft>
${numbered(seg.draft)}
</draft>
${checks.length ? `\n<automatic_checks>\nПрограма помітила (перевір кожне: може бути хибна тривога, наприклад число передано словами):\n${checks.map((c) => `– абз. ${c.p}, ${c.kind}: ${c.text}`).join("\n")}\n</automatic_checks>\n` : ""}
Перевір чернетку, звіряючись з оригіналом, паспортом і глосарієм:
1. Точність: пропуски, додавання, зміщення сенсу, хибно зрозумілі ідіоми, хибні друзі, застарілі значення.
2. Логіка сцени: чи з перекладу однозначно ясно, хто що робить, хто де перебуває, кому що належить, до кого відносяться займенники — так само, як в оригіналі.
3. Регістр: чи кожен уривок звучить тією мовою, якою має за паспортом (кожна сфера й кожен персонаж говорять по-своєму), чи так справді кажуть українською в такій ситуації.
4. Ідіостиль, ритм, настрій, іронія: такий самий ефект на читача, як в оригіналі.
5. Словесні переклички: чи не загублено повторів, однокореневих слів, протиставлень, на яких тримається думка або жарт.
6. Природність: кальки, канцеляризми, русизми, порядок слів, милозвучність, правопис 2019, пунктуація діалогів.
7. Імена й терміни — строго за глосарієм і паспортом.
Виправляй лише те, що справді поліпшує текст; добре — не чіпай. Не переписуй увесь фрагмент: повертай ЛИШЕ правки.
${p.footnotes ? `\n${FOOTNOTE_RULES.replace("• Позначай місце маркером [^k] одразу після слова, до розділового знака (наприклад: «бакалійника[^1],»). k — номер у межах цього фрагмента, від 1.\n", "")}\n\n${explainedSoFar(p, i)}` : ""}
Відповідь РІВНО у форматі:
<edits>
[{"p": номер абзацу, "before": "ТОЧНА цитата з чернетки, символ у символ; цілі слова; мінімальна, але однозначна в межах абзацу", "after": "на що замінити"}]
</edits>
<notes>
[Лише те, що перекладач-людина має перевірити сама або знати: сумнівні рішення, неочевидна гра слів, свідоме відхилення від оригіналу. 0–4 на фрагмент. {"p": номер абзацу, "type": "metaphor|idiom|wordplay|allusion|realia|name|term|accuracy|style|doubt", "src": "фрагмент оригіналу", "uk": "як перекладено", "strategy": "коротко", "comment": "одне речення", "doubt": true|false}]
</notes>${p.footnotes ? `
<footnotes>
[Примітки перекладача: {"p": номер абзацу, "anchor": "ТОЧНЕ слово чи вислів з тексту після правок, після якого стане виноска", "text": "текст примітки"}; порожній масив, якщо не потрібні]
</footnotes>` : ""}
Якщо одну зміну треба узгодити із сусідніми словами, включи їх у before/after. Якщо абзац треба переписати майже повністю, дай {"p": номер, "rewrite": "новий текст абзацу"}.`,
  };
}
function applyReview(p: any, i: number, text: string) {
  const seg = p.segments[i];
  if (between(text, "edits") == null) throw new Error("Не вдалося розібрати редактуру фрагмента " + (i + 1));
  const base = [...seg.draft], edits = parseNotes(between(text, "edits"));
  for (const e of edits) if (e?.rewrite && base[+e.p - 1] != null) base[+e.p - 1] = String(e.rewrite);
  const items = [
    ...edits.filter((e: any) => e?.before && e.after != null && e.before !== e.after).map((e: any) => {
      let q = +e.p; const has = (k: number, t: string) => (base[k - 1] || "").includes(t);
      let before = String(e.before); if (!has(q, before)) { const t = typo(before); const k = base.findIndex((x) => x.includes(before) || x.includes(t)) + 1; if (k) { q = has(q, t) ? q : k; before = base[q - 1].includes(before) ? before : t; } }
      return { type: "edit", p: q, before, after: String(e.after) };
    }),
    ...(p.footnotes ? parseNotes(between(text, "footnotes")) : []).filter((f: any) => f?.anchor && f.text).map((f: any) => ({ type: "footnote_add", p: +f.p, anchor: typo(String(f.anchor)), text: String(f.text).trim() })),
  ];
  const eds = applyPlan({ final: base, fn: [] }, items.filter((x) => x.type === "edit"));
  const res = applyPlan({ final: eds.paras.map(typo), fn: [] }, items.filter((x) => x.type !== "edit"));
  const notes = parseNotes(between(text, "notes")).filter((x: any) => x && typeof x === "object");
  for (const f of eds.failed) notes.push({ p: f.p, type: "style", src: "", uk: f.before, strategy: "правку не внесено автоматично", comment: `Редактор радить: «${f.after}»`, doubt: true });
  const segs = [...p.segments]; segs[i] = { ...seg, final: res.paras, fn: res.fn, notes, pol: false, nedits: eds.done.length + edits.filter((e: any) => e?.rewrite).length };
  segs[i].final = polishCode(p, segs, i, res.paras);
  segs[i].checks = qa(seg.src, segs[i].final, p._ctx?.terms || []);
  p.segments = segs;
}
async function stepReview(p: any, i: number) {
  const t0 = Date.now();
  const r = await callClaude({ ...reviewOpts(p, i), onText: (full) => { patch(p.id, { progress: full.slice(-5000) }).catch(() => {}); } });
  applyReview(p, i, r.text);
  await patch(p.id, { segments: p.segments, progress: null, ...(await addCost(p, p.model, r.usage, `review:${i + 1}`, Date.now() - t0)) });
}

// ── Читання без оригіналу: ловимо те, що «звучить як переклад» ──
const needPolish = (s: any) => s.final && !s.user && !s.pol;
function polishGroups(p: any): number[][] {
  const out: number[][] = []; let cur: number[] = [], n = 0;
  (p.segments as any[]).forEach((s, i) => {
    if (!needPolish(s)) { if (cur.length) out.push(cur); cur = []; n = 0; return; }
    const w = words(s.src.join(" ")); if (cur.length && n + w > 2300) { out.push(cur); cur = []; n = 0; }
    cur.push(i); n += w;
  });
  if (cur.length) out.push(cur);
  return out;
}
function polishOpts(p: any, g: number[]): Opts {
  const c = p._ctx;
  return {
    model: p.model, effort: "medium", maxTokens: 14000,
    system: [{ type: "text", text: `Ти — вибагливий український читач і літературний редактор. Ти НЕ бачиш оригіналу: читаєш лише український текст, як читав би його покупець книжки. Твоя робота — знайти місця, де видно, що це переклад: неприродний порядок слів, калька, важка чи двозначна фраза, незрозумілий займенник, зайвий канцеляризм, фальшива інтонація репліки, невиправданий повтор, збій милозвучності. Авторський стиль (довгі періоди, архаїчність, пишномовність, іронію) не спрощуй: ${c ? "його описано нижче" : "він навмисний"}. Сенсу не змінюй.` },
      ...(c ? [{ type: "text", text: `<style>\n${(c.book.passport_parts?.[0] || "").slice(0, 9000)}\n</style>\n<chapter>\n${(p.card || "").slice(0, 5000)}\n</chapter>\n<glossary>\nЦі форми затверджено, їх не змінюй:\n${c.terms.map((t: any) => chosenUk(t).join(" / ")).join("; ")}\n</glossary>${rulesBlock(c.rules)}` }] : [])],
    user: `${g.map((i) => curText(p.segments[i]).map((t, k) => `[${i + 1}.${k + 1}] ${t}`).join("\n\n")).join("\n\n")}

Дай лише справді потрібні правки (зазвичай 3–15). Маркери [^1] і [1] не чіпай. Якщо не певен, що правка не змінить сенсу, постав "risk": true — її побачить перекладач, але текст не зміниться.
<edits>
[{"id":"1.2","before":"ТОЧНА цитата, символ у символ, однозначна в межах абзацу","after":"як краще","why":"до 10 слів","risk":false}]
</edits>`,
  };
}
function applyPolish(p: any, g: number[], text: string) {
  if (between(text, "edits") == null) throw new Error("Не вдалося розібрати читання без оригіналу");
  const segs = [...p.segments]; for (const i of g) segs[i] = { ...segs[i], final: [...segs[i].final], notes: [...(segs[i].notes || [])], pol: true };
  const marks = (t: string) => (t.match(/\[\^?\d+\]/g) || []).join();
  for (const e of parseNotes(between(text, "edits"))) {
    const m = String(e?.id || "").match(/(\d+)\.(\d+)/); if (!m || !e.before || e.after == null) continue;
    const i = +m[1] - 1, k = +m[2] - 1, s = segs[i]; if (!g.includes(i) || s.final[k] == null) continue;
    const ok = s.final[k].includes(e.before) && marks(e.before) === marks(String(e.after));
    if (ok && !e.risk) s.final[k] = typo(s.final[k].replace(e.before, () => e.after));
    else if (s.final[k].includes(e.before)) s.notes.push({ p: k + 1, type: "style", src: "", uk: e.before, strategy: "читання без оригіналу", comment: `Можливо, краще: «${e.after}». ${e.why || ""}`, doubt: true });
  }
  for (const i of g) segs[i].checks = qa(segs[i].src, segs[i].final, p._ctx?.terms || []);
  p.segments = segs;
}
async function stepPolish(p: any) {
  const g = polishGroups(p)[0], t0 = Date.now();
  const r = await callClaude(polishOpts(p, g));
  applyPolish(p, g, r.text);
  await patch(p.id, { segments: p.segments, progress: null, ...(await addCost(p, p.model, r.usage, `polish:${g[0] + 1}-${g[g.length - 1] + 1}`, Date.now() - t0)) });
}
// ── Пакетом (−50%): уся редактура розділу або все читання без оригіналу одним пакетом. true = ще чекаємо ──
async function stepBatch(p: any, kind: "review" | "polish"): Promise<string | null> {
  const J = p.batch;
  const groups: number[][] = J?.groups || (kind === "polish" ? polishGroups(p) : p.segments.map((s: any, i: number) => s.draft && !s.final ? [i] : null).filter(Boolean));
  if (!J?.id) {
    const id = await submitBatch(groups.map((g, k) => ({ id: `g${k}`, opts: kind === "polish" ? polishOpts(p, g) : reviewOpts(p, g[0]) })));
    await patch(p.id, { batch: { id, kind, groups, at: new Date().toISOString() } });
    return "пакет надіслано, зазвичай до години; вкладку можна закрити";
  }
  const r = await pollBatch(J.id);
  if (!r.done) return `пакет в роботі: готово ${(r as any).counts.succeeded || 0} з ${groups.length}`;
  const sum: Usage = { input: 0, output: 0, cache_read: 0, cache_write: 0, searches: 0 }; let bad = 0;
  groups.forEach((g, k) => {
    const x = r.res[`g${k}`]; if (!x?.ok) { bad++; if (x?.error && /credit balance|billing/i.test(x.error)) throw new CreditError(x.error); return; }
    for (const q of ["input", "output", "cache_read", "cache_write"] as const) sum[q] += x.usage[q];
    try { if (kind === "polish") applyPolish(p, g, x.text); else applyReview(p, g[0], x.text); } catch (e) { console.error(e); bad++; }
  });
  // що не вдалося пакетом, доробляється звичайними запитами
  await patch(p.id, { segments: p.segments, batch: bad ? { live: kind } : null, ...(await addCost(p, p.model, sum, `${kind}: пакет ×${groups.length}`, Date.now() - new Date(J.at).getTime(), true)) });
  return null;
}

// ───────────────────────── Доредагування: розуміння → план → твоє затвердження → застосування ─────────────────────────
function stemOf(w: string) { const t = w.trim().toLowerCase(); return t.length > 5 ? t.slice(0, t.length - 2) : t; }
function revisionNeedsSegment(rev: any, seg: any) {
  if ((rev.instructions || "").trim() || rev.footnotes) return true;
  const hay = (curText(seg).join(" ") + " " + seg.src.join(" ")).toLowerCase();
  return (rev.replacements || []).some((r: any) => r.from && hay.includes(stemOf(r.from)));
}
function requestsBlock(rev: any) {
  const repl = (rev.replacements || []).filter((r: any) => r.from && r.to).map((r: any) => `– «${r.from}» → «${r.to}»`).join("\n");
  return `<client_requests>
${repl ? `ЗАМІНИ В УСЬОМУ ТЕКСТІ:\n${repl}\n` : ""}${(rev.instructions || "").trim() ? `ПОБАЖАННЯ:\n${rev.instructions.trim()}\n` : ""}ПРИМІТКИ ПЕРЕКЛАДАЧА: ${rev.footnotes ? "додати потрібні й оновити наявні" : "наявні не змінювати, нових не додавати"}
</client_requests>`;
}
const EDIT_RULES = `• Заміни застосовуються в усіх граматичних формах (відмінки, число, рід, похідні слова) з узгодженням прикметників, займенників, дієслів. Замінюється саме це слово/поняття, а не випадкові збіги частин інших слів. Якщо ліва частина заміни англійська — замінюється те, як перекладено це слово оригіналу.
• Побажання застосовуються лише там, де вони справді стосуються тексту.
• Усе, що не стосується правок, лишається дослівно (це вичитаний текст; частину правок у ньому вніс перекладач-людина).
• Після змін текст має лишатися природною українською, у стилі автора, за нормами паспорта й правопису 2019.`;

// 1) Як модель зрозуміла побажання — показується тобі й редагується
async function stepInterpret(p: any, rev: any) {
  const t0 = Date.now();
  const r = await callClaude({
    model: p.model, effort: effortFor(p, p.effort), maxTokens: 16000, system: translationSystem(p),
    user: `Переклад цього тексту готовий. Ось поточний переклад повністю (фрагменти пронумеровано; [^k] — маркери наявних приміток):

<current_translation>
${(p.segments as any[]).map((s, i) => `### Фрагмент ${i + 1}\n${curText(s).join("\n\n")}${(s.fn || []).length ? `\nПримітки: ${(s.fn || []).map((f: any) => `[^${f.id}] ${f.text}`).join(" | ")}` : ""}`).join("\n\n")}
</current_translation>

Перекладач хоче внести в нього правки:

${requestsBlock(rev)}
${rev.footnotes ? "\nПримітки перекладача тепер дозволені й потрібні, навіть якщо паспорт раніше радив без них обходитися.\n" : ""}
Перш ніж щось змінювати, поясни перекладачеві, як ти розумієш кожне побажання, щоб він міг виправити твоє розуміння. Українською, стисло, маркованим списком:
- для кожної заміни: які форми слова будуть змінені (приклади відмінків), що зміниться в узгодженні (рід/число прикметників і дієслів), чи є місця, де заміна недоречна (інше значення слова) і що ти з ними робитимеш;
- для кожного побажання: що конкретно ти змінюватимеш, де (які персонажі/епізоди/типи речень), а чого НЕ чіпатимеш;
${rev.footnotes ? "- для приміток: які реалії, терміни, алюзії ти плануєш пояснити (перелік) і за яким принципом відбиратимеш;\n" : ""}- якщо щось двозначне — назви своє припущення (не став запитань: перекладач виправить це розуміння сам).
Посилайся на конкретні місця (фрагмент, цитата). Не наводь перекладений текст повністю. Відповідь — лише цей список, без вступу.`,
    onText: (full) => { patch(p.id, { progress: full.slice(-5000) }).catch(() => {}); },
  });
  const revs = p.revisions.map((x: any) => x.n === rev.n ? { ...x, understanding: r.text.trim(), phase: "plan" } : x);
  p.revisions = revs;
  await patch(p.id, { revisions: revs, progress: null, ...(await addCost(p, p.model, r.usage, `rev${rev.n}:understand`, Date.now() - t0)) });
}

// 2) План конкретних правок по фрагменту (нічого не змінюється, доки ти не затвердиш)
function plannedFootnotesSoFar(p: any, i: number) {
  const list = (p.segments as any[]).slice(0, i).flatMap((s) => [
    ...(s.fn || []).map((f: any) => "– " + String(f.text).slice(0, 120)),
    ...((s.plan?.items) || []).filter((it: any) => it.type === "footnote_add").map((it: any) => `– ${it.anchor}: ${String(it.text).slice(0, 120)}`),
  ]);
  return list.length ? `<already_footnoted>\nУ попередніх фрагментах уже є (або заплановані) такі примітки — не повторюй їх:\n${list.slice(-60).join("\n")}\n</already_footnoted>\n\n` : "";
}

async function stepPlan(p: any, i: number, rev: any) {
  const seg = p.segments[i];
  const segs = [...p.segments];
  if (!revisionNeedsSegment(rev, seg)) {
    segs[i] = { ...seg, plan: { rev: rev.n, items: [] } }; p.segments = segs;
    await patch(p.id, { segments: segs });
    return;
  }
  const t0 = Date.now();
  const r = await callClaude({
    model: p.model, effort: effortFor(p, p.effort), maxTokens: 20000, system: translationSystem(p),
    user: `${rev.footnotes ? plannedFootnotesSoFar(p, i) : ""}Переклад готовий; перекладач хоче внести правки. Ти НЕ вносиш їх зараз, а складаєш точний план правок для фрагмента ${i + 1} з ${p.segments.length}. Перекладач перегляне план, виправить і затвердить; потім правки буде застосовано механічно, тому точність цитат критична.

<source>
${numbered(seg.src)}
</source>

<current_translation>
${numbered(curText(seg))}
</current_translation>
${(seg.fn || []).length ? `\n<current_footnotes>\n${JSON.stringify(seg.fn)}\n</current_footnotes>\n` : ""}
${requestsBlock(rev)}

<approved_understanding>
Затверджене перекладачем розуміння побажань (обов'язкове):
${rev.understanding || "(немає)"}
</approved_understanding>

Правила:
${EDIT_RULES}
${rev.footnotes ? `\n${FOOTNOTE_RULES}\n` : ""}
Формат кожної правки (JSON):
• {"p": номер абзацу, "type": "edit", "before": "ТОЧНА цитата з поточного перекладу (символ у символ, мінімальна, але однозначна в межах абзацу; цілі слова)", "after": "чим замінити цю цитату", "reason": "коротко чому"}
${rev.footnotes ? `• {"p": номер абзацу, "type": "footnote_add", "anchor": "ТОЧНЕ слово чи вислів з тексту (після редагувань), після якого стане маркер", "text": "текст примітки", "reason": "чому без примітки не обійтися"}
• {"type": "footnote_edit", "id": номер наявної примітки, "text": "новий текст", "reason": "..."}
• {"type": "footnote_delete", "id": номер наявної примітки, "reason": "..."}\n` : ""}Якщо правка тягне зміну сусідніх слів (узгодження, милозвучність у/в, і/й, з/із/зі — напр. «диван й» → «диван і»), включи ці слова в before/after. Не дроби одну зміну на кілька правок і не об'єднуй далекі місця в одну. Якщо у фрагменті нема чого міняти — порожній масив.

Відповідь РІВНО у форматі:
<plan>
[ ...JSON-масив правок... ]
</plan>`,
    onText: (full) => { patch(p.id, { progress: full.slice(-5000) }).catch(() => {}); },
  });
  const items = parseNotes(between(r.text, "plan"))
    .filter((it: any) => it && ["edit", "footnote_add", "footnote_edit", "footnote_delete"].includes(it.type))
    .map((it: any, k: number) => ({ ...it, k, on: true }));
  segs[i] = { ...seg, plan: { rev: rev.n, items } };
  p.segments = segs;
  await patch(p.id, { segments: segs, progress: null, ...(await addCost(p, p.model, r.usage, `rev${rev.n}:plan${i + 1}`, Date.now() - t0)) });
}

// 3) Застосування затвердженого плану: механічно; що не вдалося — модель вносить рівно ці правки
function applyPlan(seg: any, items: any[]) {
  const paras = [...curText(seg)];
  let fn = [...(seg.fn || [])].map((f: any) => ({ ...f }));
  const failed: any[] = [], done: string[] = [];
  let tmp = 900;
  for (const it of items.filter((x) => x.on !== false && x.type === "edit")) {
    const k = (+it.p || 0) - 1;
    const par = paras[k];
    if (par == null || !it.before) { failed.push(it); continue; }
    const at = par.indexOf(it.before);
    if (at < 0) { failed.push(it); continue; }
    paras[k] = par.slice(0, at) + (it.after ?? "") + par.slice(at + it.before.length);
    done.push(`абз. ${k + 1}: «${it.before}» → «${it.after}»`);
  }
  for (const it of items.filter((x) => x.on !== false && x.type === "footnote_add")) {
    const k = (+it.p || 0) - 1;
    const par = paras[k];
    if (par == null || !it.anchor || !it.text) { failed.push(it); continue; }
    const at = par.indexOf(it.anchor);
    if (at < 0) { failed.push(it); continue; }
    const id = ++tmp, pos = at + it.anchor.length;
    paras[k] = par.slice(0, pos) + `[^${id}]` + par.slice(pos);
    fn.push({ id, text: it.text });
    done.push(`абз. ${k + 1}: примітка до «${it.anchor}»`);
  }
  for (const it of items.filter((x) => x.on !== false && x.type === "footnote_edit")) {
    const f = fn.find((x) => x.id === +it.id);
    if (f && it.text) { f.text = it.text; done.push(`примітка ${it.id}: оновлено текст`); } else failed.push(it);
  }
  for (const it of items.filter((x) => x.on !== false && x.type === "footnote_delete")) {
    if (fn.some((x) => x.id === +it.id)) { fn = fn.filter((x) => x.id !== +it.id); done.push(`примітка ${it.id}: видалено`); } else failed.push(it);
  }
  const fx = fixFootnotes(paras, fn);
  return { paras: fx.paras, fn: fx.fn, failed, done };
}

function describeItem(it: any) {
  if (it.type === "edit") return `абз. ${it.p}: замінити «${it.before}» на «${it.after}»`;
  if (it.type === "footnote_add") return `абз. ${it.p}: додати примітку після «${it.anchor}»: «${it.text}»`;
  if (it.type === "footnote_edit") return `примітку ${it.id} замінити текстом: «${it.text}»`;
  return `видалити примітку ${it.id}`;
}

async function stepApply(p: any, i: number, rev: any) {
  const seg = p.segments[i];
  const n = seg.src.length;
  const segs = [...p.segments];
  const items = (seg.plan?.rev === rev.n ? seg.plan.items : []) || [];
  const active = items.filter((x: any) => x.on !== false);
  if (!active.length) {
    segs[i] = { ...seg, rev: rev.n, plan: null }; p.segments = segs;
    await patch(p.id, { segments: segs });
    return;
  }
  const history = [...(seg.history || []), { rev: rev.n, final: seg.final ?? null, user: seg.user ?? null, fn: seg.fn ?? [], prevRev: seg.rev || 0 }].slice(-10);
  const res = applyPlan(seg, active);
  let paras = res.paras, fn = res.fn, changes = res.done;
  if (res.failed.length) {
    // місця, які не знайшлися дослівно (наприклад, ти змінив текст) — модель вносить рівно ці правки
    const t0 = Date.now();
    const r = await callClaude({
      model: p.model, effort: effortFor(p, p.effort), maxTokens: 20000, system: translationSystem(p),
      user: `Внеси в переклад фрагмента ${i + 1} РІВНО ці затверджені перекладачем правки — і нічого більше. Дослівні цитати могли трохи розійтися з текстом: знайди відповідне місце за змістом.

<current_translation>
${numbered(paras)}
</current_translation>
<current_footnotes>
${JSON.stringify(fn)}
</current_footnotes>

<approved_edits>
${res.failed.map((it) => "– " + describeItem(it)).join("\n")}
</approved_edits>

Маркер примітки — [^k] одразу після слова. Решту тексту лиши дослівно; узгодь граматику лише в місцях правок.
Відповідь РІВНО у форматі:
<final>
[[1]] …
[[${n}]] …
</final>
<footnotes>
[повний JSON-масив приміток фрагмента: {"id": k, "text": "..."}]
</footnotes>`,
    });
    const block = between(r.text, "final");
    const mp = block ? parseParas(block, n) : null;
    if (mp) {
      for (let k = 0; k < n; k++) if (!mp[k]) mp[k] = paras[k];
      const fx = fixFootnotes(mp, parseFootnotes(between(r.text, "footnotes")));
      paras = fx.paras; fn = fx.fn;
      changes = [...changes, ...res.failed.map((it) => describeItem(it) + " (внесено моделлю)")];
    } else changes = [...changes, ...res.failed.map((it) => "НЕ ВНЕСЕНО: " + describeItem(it))];
    Object.assign(p, await addCost(p, p.model, r.usage, `rev${rev.n}:apply${i + 1}`, Date.now() - t0));
  }
  segs[i] = { ...seg, final: paras, user: null, fn, rev: rev.n, changes, history, plan: null };
  p.segments = segs;
  await patch(p.id, { segments: segs, progress: null, cost_usd: p.cost_usd, tokens: p.tokens, log: p.log });
}

function revisionNote(rev: any) {
  const repl = (rev.replacements || []).filter((r: any) => r.from && r.to).map((r: any) => `«${r.from}» → «${r.to}»`).join("; ");
  return `\n\n---\n\n<!-- rev:${rev.n} -->\n## Рішення перекладача (раунд доредагування ${rev.n})\n${repl ? `- Обов'язкові заміни: ${repl}\n` : ""}${(rev.instructions || "").trim() ? `- Побажання: ${rev.instructions.trim()}\n` : ""}${rev.understanding ? `- Затверджене розуміння:\n${rev.understanding.split("\n").map((l: string) => "  " + l).join("\n")}\n` : ""}<!-- /rev:${rev.n} -->`;
}

function nextStep(p: any): { kind: string; i: number; n?: number } | null {
  const parts = p.analysis_parts || [];
  if (!p.book_id) { // у книги паспорт спільний, розділи його не складають
    for (let k = 0; k < ANALYSIS_PARTS.length; k++) if (!parts[k]) return { kind: "analyze", i: k };
    if (!p.analysis) return { kind: "join", i: 0 };
    if (p.pause_after_analysis && !p.approved) return null;
  }
  for (let i = 0; i < p.segments.length; i++) {
    const s = p.segments[i];
    if (s.user && !s.draft) continue;
    if (!s.draft) return { kind: "translate", i };
    if (!s.final && !p._ctx?.book.batch) return { kind: "review", i };
  }
  const bat = p._ctx?.book.batch;
  const rv = p.segments.findIndex((s: any) => s.draft && !s.final);
  if (rv >= 0) return bat && p.batch?.live !== "review" ? { kind: "batch-review", i: 0 } : { kind: "review", i: rv };
  if (p.polish && p.segments.some(needPolish)) return bat && p.batch?.live !== "polish" ? { kind: "batch-polish", i: 0 } : { kind: "polish", i: p.segments.findIndex(needPolish) };
  if (p.stage === "learning") return { kind: "learn", i: 0 };
  const rev = (p.revisions || []).find((r: any) => r.status === "running");
  if (rev) {
    const phase = rev.phase || "interpret";
    if (phase === "interpret") return { kind: "interpret", i: 0, n: rev.n };
    if (phase === "plan") {
      for (let i = 0; i < p.segments.length; i++) if (p.segments[i].plan?.rev !== rev.n) return { kind: "plan", i, n: rev.n };
      return { kind: "planned", i: 0, n: rev.n };
    }
    if (phase === "review") return { kind: "wait_rev", i: 0, n: rev.n };
    for (let i = 0; i < p.segments.length; i++) if ((p.segments[i].rev || 0) < rev.n) return { kind: "apply", i, n: rev.n };
    return { kind: "revdone", i: 0, n: rev.n };
  }
  return { kind: "done", i: 0 };
}
const stepLabel = (s: { kind: string; i: number; n?: number }, p: any) =>
  s.kind === "polish" ? "Читання без оригіналу: чи звучить природно" :
  s.kind === "learn" ? "Вчуся на твоїх правках" :
  s.kind === "batch-review" ? "Редактура розділу" : s.kind === "batch-polish" ? "Читання без оригіналу" :
  s.kind === "interpret" ? `Доредагування (раунд ${s.n}): осмислюю побажання` :
  s.kind === "plan" ? `Доредагування (раунд ${s.n}): план правок, фрагмент ${s.i + 1}/${p.segments.length}` :
  s.kind === "apply" ? `Доредагування (раунд ${s.n}): вношу затверджені правки, фрагмент ${s.i + 1}/${p.segments.length}` :
  s.kind === "analyze" ? `Аналіз тексту: ${ANALYSIS_PARTS[s.i].title}` :
  s.kind === "translate" ? `Переклад фрагмента ${s.i + 1}/${p.segments.length}` :
  s.kind === "review" ? `Редактура фрагмента ${s.i + 1}/${p.segments.length}` : s.kind;

async function kickNext(id: string, kind = "run") {
  try {
    await fetch(SELF_URL, { method: "POST", headers: { "content-type": "application/json", "x-app-key": await appKey() }, body: JSON.stringify({ action: kind === "book" ? "book_tick" : "run", id }) });
  } catch (e) { console.error("chain failed", e); }
}

async function worker(id: string) {
  const { data: p } = await db.from("lt_projects").select("*").eq("id", id).single();
  if (!p || p.status !== "running") { await patch(id, { busy_until: null }); return; }
  if (p.book_id) await loadCtx(p);
  const s = nextStep(p);
  if (!s) { await patch(id, { status: "waiting_approval", busy_until: null, step: null }); return; }
  if (s.kind === "join") { await patch(id, { analysis: p.analysis_parts.join("\n\n---\n\n"), busy_until: null }); return kickNext(id); }
  if (s.kind === "done" && p.book_id && p.stage === "translating") {
    const segs = p.segments.map((x: any) => ({ ...x, ai: x.ai || curText(x) }));
    await saveVersion({ ...p, segments: segs }, "версія ШІ");
    await patch(id, { segments: segs, stage: "proof", status: "done", step: null, progress: null, busy_until: null, cur: {}, batch: null }); return;
  }
  if (s.kind === "done") { await patch(id, { status: "done", step: null, progress: null, busy_until: null, cur: {} }); return; }
  if (s.kind === "planned") {
    const revs = p.revisions.map((r: any) => r.n === s.n ? { ...r, phase: "review" } : r);
    await patch(id, { revisions: revs, status: "waiting_revision", step: null, progress: null, busy_until: null, cur: {} });
    return;
  }
  if (s.kind === "wait_rev") { await patch(id, { status: "waiting_revision", step: null, busy_until: null }); return; }
  if (s.kind === "revdone") {
    const revs = (p.revisions || []).map((r: any) => r.n === s.n ? { ...r, status: "done", done_at: new Date().toISOString() } : r);
    const rev = revs.find((r: any) => r.n === s.n);
    await patch(id, { revisions: revs, analysis: (p.analysis || "") + revisionNote(rev), status: "done", step: null, progress: null, busy_until: null, cur: {} });
    return;
  }

  const key = `${s.kind}:${s.n ?? ""}:${s.i}`;
  const attempts = p.cur?.key === key ? (p.cur.attempts || 0) + 1 : 1;
  if (attempts > 4) {
    await patch(id, { status: "error", error: `Крок «${stepLabel(s, p)}» обривався 4 рази поспіль (ліміт часу або мережа). Спробуй модель Sonnet або нижчий effort і натисни «Продовжити».`, busy_until: null });
    return;
  }
  const isBatch = s.kind.startsWith("batch-");
  p.cur = { key, attempts: isBatch ? 1 : attempts };
  await patch(id, { step: stepLabel(s, p), cur: p.cur, error: null, progress: null });
  // heartbeat: поки крок живий, тримаємо замок; якщо функцію вбито — замок спаде за ≤60 с і watchdog продовжить
  let hbOn = true, hbPending: PromiseLike<unknown> = Promise.resolve();
  const hb = setInterval(() => {
    if (!hbOn) return;
    hbPending = db.from("lt_projects").update({ busy_until: new Date(Date.now() + 60000).toISOString() }).eq("id", id).then(() => {});
  }, 15000);
  const stopHb = async () => { hbOn = false; clearInterval(hb); await hbPending; };
  try {
    if (s.kind === "analyze") await stepAnalyze(p, s.i);
    else if (s.kind === "translate") await stepTranslate(p, s.i);
    else if (s.kind === "interpret") await stepInterpret(p, p.revisions.find((r: any) => r.n === s.n));
    else if (s.kind === "plan") await stepPlan(p, s.i, p.revisions.find((r: any) => r.n === s.n));
    else if (s.kind === "apply") await stepApply(p, s.i, p.revisions.find((r: any) => r.n === s.n));
    else if (s.kind === "polish") await stepPolish(p);
    else if (s.kind === "learn") { await stepLearn(p, addCost, patch); await stopHb(); await patch(id, { status: "done", step: null, busy_until: null, cur: {} }); return; }
    else if (isBatch) {
      const w = await stepBatch(p, s.kind === "batch-polish" ? "polish" : "review");
      if (w) { await stopHb(); await patch(id, { step: `${stepLabel(s, p)}: ${w}`, busy_until: new Date(Date.now() + 50000).toISOString(), cur: {} }); return; } // далі розбудить watchdog
    } else await stepReview(p, s.i);
    await stopHb();
    await patch(id, { busy_until: null, cur: {} });
  } catch (e) {
    await stopHb();
    console.error(e);
    if (e instanceof CreditError) {
      await creditStop(e);
      await patch(id, { status: "no_credit", error: creditMessage(e), progress: null, busy_until: null, cur: {} });
      return;
    }
    const msg = String((e as Error)?.message || e);
    const fatal = /Anthropic 4(00|01|03|04)/.test(msg) || /invalid x-api-key|відмовилася/i.test(msg);
    await patch(id, { busy_until: null, ...(fatal || attempts >= 3 ? { status: "error", error: msg } : { error: msg }) });
    if (fatal || attempts >= 3) return;
  }
  const { data: after } = await db.from("lt_projects").select("status").eq("id", id).single();
  if (after?.status === "running") await kickNext(id);
}

// ───────────────────────── HTTP API ─────────────────────────
const LIST_COLS = "id,title,author,status,step,error,cost_usd,model,created_at,updated_at,segments";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const key = await appKey();
  if (!key || req.headers.get("x-app-key") !== key) return json({ error: "Невірний пароль" }, 401);
  let b: any;
  try { b = await req.json(); } catch { return json({ error: "bad json" }, 400); }

  try {
    const br = await bookAction(b, { startBook, startChapter: startRun });
    if (br) return br;
    switch (b.action) {
      case "book_tick": return json({ started: await startBook(b.id) });

      case "credit": return json(await creditInfo());

      case "credit_set": {
        if (b.clear) { await db.from("lt_config").delete().eq("key", "balance"); return json(await creditInfo()); }
        const v = Number(String(b.usd).replace(",", "."));
        if (!isFinite(v) || v < 0 || v > 100000) return json({ error: "Впиши суму в доларах, наприклад 18.40" }, 400);
        if (b.add) { const c = await creditInfo(); await setBalance(Math.max(0, c.left ?? 0) + v); } else await setBalance(v);
        return json(await creditInfo());
      }

      case "para": {
        // правка одного абзацу просто в тексті
        const { data: p } = await db.from("lt_projects").select("segments,status").eq("id", b.id).single();
        if (!p) return json({ error: "not found" }, 404);
        if (p.status === "running") return json({ error: "Зачекай, поки завершиться поточна робота" }, 409);
        const segs = p.segments, s = segs[b.seg]; if (!s || s.src[b.p] == null) return json({ error: "Немає такого абзацу" }, 400);
        const t = [...curText(s)]; while (t.length < s.src.length) t.push(""); t[b.p] = String(b.text || "").trim();
        segs[b.seg] = { ...s, user: t };
        await patch(b.id, { segments: segs });
        return json({ ok: true });
      }

      case "tick": {
        const sec = Math.min(120, Math.max(0, +b.sec || 0));
        const { data: p } = await db.from("lt_projects").select("proof_sec").eq("id", b.id).single();
        if (p && sec) await db.from("lt_projects").update({ proof_sec: (p.proof_sec || 0) + Math.round(sec) }).eq("id", b.id);
        return json({ ok: true });
      }

      case "versions": {
        const { data } = await db.from("lt_versions").select("id,label,at").eq("project_id", b.id).order("at", { ascending: false });
        return json(data || []);
      }
      case "version_restore": {
        const { data: v } = await db.from("lt_versions").select("*").eq("id", b.version).single();
        const { data: p } = await db.from("lt_projects").select("*").eq("id", v?.project_id).single();
        if (!v || !p) return json({ error: "Версію не знайдено" }, 404);
        if (["running", "waiting_revision"].includes(p.status)) return json({ error: "Спершу заверши поточну роботу" }, 409);
        await saveVersion(p, "перед відкатом");
        await patch(p.id, { segments: v.segments.map((s: any) => ({ ...s, plan: null })) });
        return json({ ok: true });
      }

      case "ping": return json({ ok: true, hasKey: !!ANTHROPIC_KEY, models: Object.keys(PRICES) });

      case "list": {
        const { data, error } = await db.from("lt_projects").select(LIST_COLS).is("book_id", null).order("updated_at", { ascending: false }).limit(100);
        if (error) throw error;
        return json(data.map((r: any) => ({
          ...r, segments: undefined, nseg: r.segments.length,
          ndone: r.segments.filter((s: any) => s.final).length,
          words: r.segments.reduce((a: number, s: any) => a + words(s.src.join(" ")), 0),
        })));
      }

      case "get": {
        const { data, error } = await db.from("lt_projects").select("*").eq("id", b.id).single();
        if (error) throw error;
        return json(data);
      }

      case "create": {
        const src = cleanSource(String(b.source || ""));
        const w = words(src);
        if (w < 20) return json({ error: "Текст закороткий" }, 400);
        if (w > 60000) return json({ error: `Текст завеликий (${w} слів). Максимум для уривка — 60 000 слів. Для більшого тексту створи книгу.` }, 400);
        const model = PRICES[b.model] ? b.model : "claude-opus-5-5";
        const effort = ["low", "medium", "high", "xhigh", "max"].includes(b.effort) ? b.effort : "high";
        const row = {
          title: (b.title || "").trim() || src.slice(0, 40) + "…", author: b.author || null, notes_for_ai: b.notes_for_ai || null,
          source: src, model, effort, pause_after_analysis: b.pause_after_analysis !== false, web_research: b.web_research !== false, footnotes: b.footnotes !== false,
          segments: segment(src), words: w, polish: b.polish !== false, status: b.start === false ? "new" : "running",
        };
        const { data, error } = await db.from("lt_projects").insert(row).select("id").single();
        if (error) throw error;
        if (row.status === "running") await startRun(data.id);
        return json({ id: data.id });
      }

      case "update": {
        const allowed = ["title", "author", "notes_for_ai", "analysis", "approved", "model", "effort", "pause_after_analysis", "web_research", "footnotes"];
        const f: any = {};
        for (const k of allowed) if (k in (b.patch || {})) f[k] = b.patch[k];
        if (b.segment != null) {
          const { data: p } = await db.from("lt_projects").select("segments").eq("id", b.id).single();
          const segs = p!.segments;
          segs[b.segment] = { ...segs[b.segment], user: b.user ?? null, ...(Array.isArray(b.fn) ? { fn: b.fn } : {}) };
          f.segments = segs;
        }
        await patch(b.id, f);
        return json({ ok: true });
      }

      case "run": {
        const { data: p } = await db.from("lt_projects").select("status").eq("id", b.id).single();
        if (!p) return json({ error: "not found" }, 404);
        if (b.resume || p.status !== "running") {
          if (p.status === "done" && !b.resume) return json({ ok: true, status: "done" });
          await patch(b.id, { status: "running", error: null });
        }
        return json({ started: await startRun(b.id) });
      }

      case "approve": {
        await patch(b.id, { approved: true, status: "running", ...(b.analysis != null ? { analysis: b.analysis } : {}) });
        return json({ started: await startRun(b.id) });
      }

      case "stop": {
        await patch(b.id, { status: "paused" });
        return json({ ok: true });
      }

      case "redo": {
        const { data: p } = await db.from("lt_projects").select("*").eq("id", b.id).single();
        if (!p) return json({ error: "not found" }, 404);
        const f: any = { status: "running", error: null, cur: {} };
        await saveVersion(p, "перед повторним перекладом");
        if (p.book_id) { if (b.what === "analysis") return json({ error: "Паспорт книги змінюється на сторінці книги" }, 400); f.stage = "translating"; f.batch = null; f.lessons = null; }
        if (b.what === "analysis") { f.analysis_parts = []; f.analysis = null; f.approved = false; f.segments = p.segments.map((s: any) => ({ src: s.src })); }
        else if (b.what === "translation") { f.segments = p.segments.map((s: any) => ({ src: s.src })); }
        else if (b.what === "segment") { const segs = [...p.segments]; segs[b.index] = { src: segs[b.index].src }; f.segments = segs; }
        else if (b.what === "review") { const segs = [...p.segments]; segs[b.index] = { ...segs[b.index], final: null, user: null, notes: [], pol: false, ai: null }; f.segments = segs; }
        await patch(b.id, f);
        return json({ started: await startRun(b.id) });
      }

      case "revise": {
        const { data: p } = await db.from("lt_projects").select("status,segments,revisions").eq("id", b.id).single();
        if (!p) return json({ error: "not found" }, 404);
        if (p.status === "running") return json({ error: "Зачекай, поки завершиться поточна робота" }, 409);
        if (p.segments.some((s: any) => !s.final && !s.user)) return json({ error: "Доредагування доступне після завершення перекладу й редактури" }, 409);
        const replacements = (Array.isArray(b.replacements) ? b.replacements : [])
          .map((r: any) => ({ from: String(r.from || "").trim(), to: String(r.to || "").trim() })).filter((r: any) => r.from && r.to).slice(0, 50);
        const instructions = String(b.instructions || "").trim().slice(0, 4000);
        const footnotes = !!b.footnotes;
        if (!replacements.length && !instructions && !footnotes) return json({ error: "Вкажи заміни, побажання або увімкни примітки" }, 400);
        const n = Math.max(0, ...(p.revisions || []).map((r: any) => r.n || 0)) + 1;
        if ((p.revisions || []).some((r: any) => r.status === "running")) return json({ error: "Є незавершений раунд — затверди або скасуй його" }, 409);
        const revisions = [...(p.revisions || []), { n, at: new Date().toISOString(), replacements, instructions, footnotes, status: "running", phase: "interpret" }];
        await patch(b.id, { revisions, status: "running", error: null, cur: {} });
        return json({ n, started: await startRun(b.id) });
      }

      case "revision_save": // зберегти твої правки розуміння/плану, нічого не запускаючи
      case "revision_approve":
      case "revision_replan": {
        const { data: p } = await db.from("lt_projects").select("status,segments,revisions").eq("id", b.id).single();
        if (!p) return json({ error: "not found" }, 404);
        const rev = (p.revisions || []).find((r: any) => r.status === "running");
        if (!rev) return json({ error: "Немає активного раунду" }, 400);
        if (p.status === "running") return json({ error: "Зачекай, план ще складається" }, 409);
        const segs = [...p.segments];
        if (b.items && typeof b.items === "object") {
          for (const [k, list] of Object.entries(b.items)) {
            const i = +k; if (!segs[i] || !Array.isArray(list)) continue;
            segs[i] = { ...segs[i], plan: { rev: rev.n, items: (list as any[]).slice(0, 300) } };
          }
        }
        let r2: any = { ...rev };
        if (typeof b.understanding === "string") r2.understanding = b.understanding.slice(0, 20000);
        if (typeof b.extra === "string" && b.extra.trim()) r2.instructions = ((r2.instructions || "") + "\nУточнення: " + b.extra.trim()).trim();
        let status = "waiting_revision";
        if (b.action === "revision_approve") { r2.phase = "apply"; status = "running"; }
        if (b.action === "revision_replan") {
          r2.phase = b.reinterpret ? "interpret" : "plan"; status = "running";
          for (let i = 0; i < segs.length; i++) segs[i] = { ...segs[i], plan: null };
        }
        const revisions = p.revisions.map((r: any) => r.n === rev.n ? r2 : r);
        await patch(b.id, { segments: segs, revisions, status, error: null, cur: {} });
        return json({ ok: true, started: status === "running" ? await startRun(b.id) : false });
      }

      case "revision_cancel": {
        const { data: p } = await db.from("lt_projects").select("status,segments,revisions").eq("id", b.id).single();
        if (!p) return json({ error: "not found" }, 404);
        const rev = (p.revisions || []).find((r: any) => r.status === "running");
        if (!rev) return json({ error: "Немає активного раунду" }, 400);
        if (rev.phase === "apply") return json({ error: "Правки вже вносяться — дочекайся і відкоти раунд" }, 409);
        const segs = p.segments.map((s: any) => ({ ...s, plan: null }));
        const revisions = p.revisions.map((r: any) => r.n === rev.n ? { ...r, status: "cancelled" } : r);
        await patch(b.id, { segments: segs, revisions, status: "done", step: null, progress: null, error: null });
        return json({ ok: true });
      }

      case "undo_revision": {
        const { data: p } = await db.from("lt_projects").select("*").eq("id", b.id).single();
        if (!p) return json({ error: "not found" }, 404);
        if (p.status === "running") return json({ error: "Спершу зупини роботу" }, 409);
        if ((p.revisions || []).some((r: any) => r.status === "running")) return json({ error: "Спершу затверди або скасуй поточний раунд" }, 409);
        const last = [...(p.revisions || [])].reverse().find((r: any) => r.status === "done");
        if (!last) return json({ error: "Немає раундів для відкату" }, 400);
        const segs = p.segments.map((s: any) => {
          const h = [...(s.history || [])];
          if (h.length && h[h.length - 1].rev === last.n) {
            const e = h.pop();
            return { ...s, final: e.final, user: e.user, fn: e.fn, rev: e.prevRev, changes: [], history: h };
          }
          return (s.rev || 0) >= last.n ? { ...s, rev: Math.max(0, last.n - 1), changes: [] } : s;
        });
        const revisions = p.revisions.map((r: any) => r.n === last.n ? { ...r, status: "undone" } : r);
        const analysis = (p.analysis || "").replace(new RegExp(`\\n*---\\n*<!-- rev:${last.n} -->[\\s\\S]*?<!-- /rev:${last.n} -->`), "");
        await patch(b.id, { segments: segs, revisions, analysis, status: "done", error: null });
        return json({ ok: true, undone: last.n });
      }

      case "delete": {
        await db.from("lt_projects").delete().eq("id", b.id);
        return json({ ok: true });
      }

      case "watchdog": {
        // викликається pg_cron щохвилини: підхоплює обірвані кроки
        const { data } = await db.from("lt_projects").select("id,busy_until").eq("status", "running");
        let n = 0;
        for (const r of data || []) {
          if (!r.busy_until || new Date(r.busy_until).getTime() < Date.now()) { if (await startRun(r.id)) n++; }
        }
        const { data: bs } = await db.from("lt_books").select("id,busy_until").eq("status", "running");
        for (const r of bs || []) if (!r.busy_until || new Date(r.busy_until).getTime() < Date.now()) { if (await startBook(r.id)) n++; }
        return json({ restarted: n });
      }

      default: return json({ error: "unknown action" }, 400);
    }
  } catch (e) {
    console.error(e);
    return json({ error: String((e as any)?.message || e) }, 500);
  }
});

async function startRun(id: string): Promise<boolean> {
  const { data: ok } = await db.rpc("lt_claim", { p_id: id, p_seconds: STEP_LOCK_SECONDS });
  if (!ok) return false;
  // @ts-ignore EdgeRuntime існує в Supabase
  EdgeRuntime.waitUntil(worker(id).catch(async (e) => {
    console.error("worker", e);
    await patch(id, { busy_until: null, error: String(e?.message || e) }).catch(() => {});
  }));
  return true;
}

async function startBook(id: string): Promise<boolean> {
  const { data: ok } = await db.rpc("lt_claim_book", { p_id: id, p_seconds: STEP_LOCK_SECONDS });
  if (!ok) return false;
  // @ts-ignore EdgeRuntime існує в Supabase
  EdgeRuntime.waitUntil(bookWorker(id, kickNext, startRun).catch(async (e) => {
    console.error("book worker", e);
    await patchBook(id, { busy_until: null, error: String(e?.message || e) }).catch(() => {});
  }));
  return true;
}
