// Режим «Книга»: читання по розділах → паспорт усієї книги → глосарій на затвердження → розділи один за одним
// (переклад, редактура, читання без оригіналу, вичитка людиною, пам'ять правок) → фінальна звірка.
import {
  db, json, callClaude, submitBatch, pollBatch, costOf, between, parseNotes, words, segment, cleanSource, typo, hasUk, termRe, chosenUk,
  PRICES, TRANSLATOR_CORE, ANALYST_SYSTEM, CreditError, creditMessage, creditInfo, chapterEstimate, saveVersion, curText, stripFn, Opts, Usage,
} from "./core.ts";

const now = () => new Date().toISOString();
export async function patchBook(id: string, f: Record<string, unknown>) {
  const { error } = await db.from("lt_books").update({ ...f, updated_at: now() }).eq("id", id);
  if (error) throw new Error("DB: " + error.message);
}
async function bookCost(b: any, u: Usage, label: string, ms: number, half = false) {
  const c = costOf(b.model, u) * (half ? 0.5 : 1);
  await db.from("lt_ledger").insert({ ref: b.id, step: label, model: b.model, usd: +c.toFixed(5) });
  b.cost_usd = +(Number(b.cost_usd || 0) + c).toFixed(4);
  b.log = [...(b.log || []), { at: now(), step: label, model: b.model, half: half || undefined, usd: +c.toFixed(4), sec: Math.round(ms / 1000), ...u }].slice(-300);
  return { cost_usd: b.cost_usd, log: b.log };
}
const CH_LIGHT = "id,ord,title,words,heads,stage,status,step,error,cost_usd,brief,card,proof_sec,segments,busy_until";
export async function chaptersOf(bookId: string, cols = CH_LIGHT): Promise<any[]> {
  const { data, error } = await db.from("lt_projects").select(cols).eq("book_id", bookId).order("ord", { ascending: true });
  if (error) throw new Error("DB: " + error.message);
  return data as any[];
}
export async function termsOf(bookId: string): Promise<any[]> {
  const { data, error } = await db.from("lt_terms").select("*").eq("book_id", bookId).order("ord", { ascending: true }).limit(1000);
  if (error) throw new Error("DB: " + error.message);
  return data as any[];
}
async function rulesOf(bookId: string): Promise<any[]> {
  const { data } = await db.from("lt_rules").select("*").eq("book_id", bookId).order("created_at", { ascending: true }).limit(300);
  return (data || []) as any[];
}

// ───────── контекст розділу для перекладача й редактора ─────────
export function termLine(t: any) {
  const c = (t.chosen || []).filter((x: any) => x.uk);
  const uk = c.length > 1 ? c.map((x: any) => `${x.uk}${x.when ? ` (коли: ${x.when})` : ""}`).join(" | ") : `${c[0]?.uk || ""}${c[0]?.when ? ` (${c[0].when})` : ""}`;
  return `- ${t.src} → ${uk}${t.gram ? `; ${t.gram}` : ""}${t.comment ? `; примітка перекладача: ${t.comment}` : ""}`;
}
export function rulesBlock(rules: any[]) {
  const on = rules.filter((r) => r.active).slice(-80);
  return on.length ? `\n\n<translator_rules>\nПРАВИЛА З ПРАВОК ПЕРЕКЛАДАЧА (він вичитав попередні розділи; ці рішення обов'язкові й мають перевагу над паспортом):\n${on.map((r) => `- ${r.text}${r.before && r.after ? ` Приклад: було «${r.before}» → стало «${r.after}».` : ""}`).join("\n")}\n</translator_rules>` : "";
}
export async function loadCtx(p: any) {
  const [{ data: book, error }, terms, rules, chs] = await Promise.all([
    db.from("lt_books").select("*").eq("id", p.book_id).single(), termsOf(p.book_id), rulesOf(p.book_id), chaptersOf(p.book_id, "id,ord,title,brief"),
  ]);
  if (error) throw new Error("DB: " + error.message);
  p.model = book.model; p.effort = book.effort; p.footnotes = book.footnotes;
  const here = terms.filter((t) => chosenUk(t).length && termRe(t.src, t.type).test(p.source));
  p._ctx = { book, terms: here, rules, chs };
}
export function chapterSystem(p: any) {
  const { book, terms, rules, chs } = p._ctx;
  return [
    { type: "text", text: TRANSLATOR_CORE },
    {
      type: "text", cache_control: { type: "ephemeral" },
      text: `Книга: ${book.title}${book.author ? ` — ${book.author}` : ""}${book.notes_for_ai ? `\nПобажання перекладача: ${book.notes_for_ai}` : ""}

<translation_passport>
Затверджений перекладацький паспорт УСІЄЇ книги. Обов'язковий до виконання.

${book.passport}
</translation_passport>

<book_outline>
${chs.map((c: any) => `${c.ord + 1}. ${c.title}: ${c.brief || ""}`).join("\n")}
</book_outline>${rulesBlock(rules)}`,
    },
    {
      type: "text", cache_control: { type: "ephemeral" },
      text: `ЗАРАЗ ПЕРЕКЛАДАЄТЬСЯ РОЗДІЛ ${p.ord + 1}: ${p.title}

<chapter_passport>
${p.card || ""}
</chapter_passport>

<glossary>
Затверджений перекладачем глосарій (лише те, що трапляється в цьому розділі). Має перевагу над паспортом і над будь-якою іншою думкою. Якщо варіантів кілька, обирай за вказаною умовою.
${terms.map(termLine).join("\n") || "(термінів із глосарія в розділі немає)"}
</glossary>${p.analysis ? `\n\n${p.analysis}` : ""}

<original_text>
${p.source}
</original_text>`,
    },
  ];
}

// ───────── 1. Читання розділу ─────────
const bookMeta = (b: any) => [`Назва: ${b.title}`, b.author && `Автор: ${b.author}`, b.notes_for_ai && `Побажання перекладача: ${b.notes_for_ai}`].filter(Boolean).join("\n");
function readOpts(b: any, ch: any, briefs: string): Opts {
  return {
    model: b.model, effort: "medium", maxTokens: 20000,
    system: [{ type: "text", text: ANALYST_SYSTEM }],
    user: `${bookMeta(b)}
${briefs ? `\n<previous_chapters>\n${briefs}\n</previous_chapters>\n` : ""}
<chapter n="${ch.ord + 1}" title="${ch.title}">
${ch.source}
</chapter>

Прочитай розділ повністю й підготуй для перекладача картку саме цього розділу. Спирайся лише на текст: нічого не домислюй. Відповідь РІВНО у форматі:
<brief>2–3 речення: що відбувається в розділі (для змісту книги)</brief>
<card>
## Сцени
Для кожної сцени: де й коли, хто присутній, хто що робить і з ким, хто в якій ролі та положенні (щоб перекладач не переплутав, хто діє, хто на кого вказує «він/його», хто де перебуває).
## Регістр і тон
Якою мовою написано розділ і його частини (розповідна, побутова, лірична, офіційна, наукова, релігійна, пародійна тощо); як має звучати українською; де тон змінюється; чи є іронія і на чому вона тримається.
## Мовлення персонажів
Хто як говорить; звертання ти/ви; що зберегти.
## Образи, гра слів, словесні переклички
Цитата → що важливо відтворити (повтори, однокореневі слова, протиставлення, формули, що можуть повертатися далі в книзі).
## Пастки
Місця, які легко зрозуміти хибно; застарілі значення; хибні друзі перекладача: цитата → правильний сенс.
</card>
<terms>
[JSON-масив того, що має бути перекладено однаково в усій книзі: {"src":"точно як у тексті, у словниковій формі, без артикля","type":"name|place|title|realia|term|motif|wordplay|multi","quote":"коротка цитата з розділу","why":"чому це питання для глосарія"}]
</terms>
До terms бери: усі імена й топоніми, посади й титули, установи, вигадані слова, реалії, терміни, повторювані формули, промовисті назви, важливі багатозначні слова (type "multi"). Звичайних слів не бери. Зазвичай 5–25 позицій. Картка — 300–700 слів, конкретно, з цитатами.`,
  };
}
async function finishRead(b: any, ch: any, text: string, u: Usage, ms: number, half = false) {
  const card = between(text, "card"), brief = between(text, "brief");
  if (!card || !brief) throw new Error(`Не вдалося розібрати картку розділу ${ch.ord + 1}`);
  const cands = parseNotes(between(text, "terms")).filter((t: any) => t?.src).slice(0, 60);
  await db.from("lt_projects").update({ card, brief, cands, updated_at: now() }).eq("id", ch.id);
  await patchBook(b.id, { progress: null, ...(await bookCost(b, u, `читання: розділ ${ch.ord + 1}`, ms, half)) });
}

// ───────── 2. Кандидати в глосарій: зведення кодом ─────────
const normTerm = (s: string) => s.trim().replace(/^(the|a|an)\s+/i, "").replace(/['’]s$/, "").replace(/\s+/g, " ");
function contexts(chs: any[], re: RegExp, max = 3): string[] {
  const out: string[] = [];
  for (const c of chs) {
    for (const s of c.source.replace(/\n+/g, " ").match(/[^.!?]+[.!?]+["”’]*/g) || []) {
      re.lastIndex = 0;
      if (re.test(s)) { out.push(`(розд. ${c.ord + 1}) ${s.trim().slice(0, 260)}`); break; }
    }
    if (out.length >= max) break;
  }
  return out;
}
export function mergeCandidates(chs: any[]) {
  const map = new Map<string, any>();
  for (const c of chs) for (const t of c.cands || []) {
    const src = normTerm(String(t.src)); if (src.length < 2 || src.length > 70) continue;
    const k = src.toLowerCase();
    const e = map.get(k) || { src, type: t.type || "term", quote: t.quote || "", why: t.why || "", ment: 0 };
    e.ment++; if (/^[A-Z]/.test(src) && /^[a-z]/.test(e.src)) e.src = e.src; map.set(k, e);
  }
  const all = [...map.values()].map((e) => {
    const re = termRe(e.src, e.type); const chapters: number[] = []; let count = 0;
    for (const c of chs) { const n = (c.source.match(re) || []).length; if (n) { chapters.push(c.ord + 1); count += n; } }
    return { ...e, count, chapters };
  }).filter((e) => e.count > 0);
  const strong = (e: any) => ["name", "place", "title", "wordplay", "multi", "motif"].includes(e.type);
  return all.filter((e) => strong(e) || e.count > 1 || e.ment > 1 || e.type === "realia")
    .sort((a, b) => (+strong(b) - +strong(a)) || b.count - a.count).slice(0, 260)
    .sort((a, b) => a.chapters[0] - b.chapters[0] || b.count - a.count);
}

// ───────── 3. Паспорт усієї книги ─────────
export const PASS_PARTS = [
  { key: "style", title: "Частина 1. Твір, автор, ідіостиль", task: `## 1. Загальна характеристика
Автор, рік, жанр, тип оповідача, фокалізація, час і місце дії, адресат.
## 2. Сюжет, композиція, теми, підтекст
Стислий зміст усієї книги, як вона побудована, що читач має зрозуміти й відчути.
## 3. Тональність і її зміни
За частинами книги, з номерами розділів.
## 4. Ідіостиль автора (найважливіше, з цитатами)
Синтаксис і ритм; лексика й регістри (якими різними мовами говорить книга і де саме); як передає думки; механізми іронії та гумору; образність; діалоги.
## 5. Як відтворити цей стиль українською
Для кожної риси з розділу 4 — конкретні мовні засоби. З яким регістром української прози співвідноситься текст. Що робити, щоб сучасний український читач сприймав текст легко, але чув автора.
Обсяг: 1200–1800 слів.` },
  { key: "people", title: "Частина 2. Персонажі, стосунки, реалії", task: `## 6. Персонажі
Для кожного, хто діє або говорить: хто це, стать, вік, статус, характер, як говорить, як це передати українською, у яких розділах.
## 7. Звертання
Таблиця: хто до кого | ти/ви | форма звертання (кличний відмінок) | з якого розділу змінюється.
## 8. Світ книги, реалії та історичний контекст
Що сучасний читач не зрозуміє; факти епохи; як це передавати (в тексті, приміткою, відповідником){{WEB}}.
Імена й терміни називай мовою оригіналу: їхні переклади затверджуються окремо в глосарії, сюди їх не вписуй.
Обсяг: 800–1500 слів.` },
  { key: "imagery", title: "Частина 3. Образність, мотиви, словесні переклички", task: `## 9. Наскрізні мотиви й повторювані формули
Усе, що повертається в книзі (слова, вислови, образи, протиставлення): цитати, номери розділів, чому повтор важливий. Перекладач мусить передати їх однаково.
## 10. Гра слів і промовисті назви
Як вона влаштована (анаграми, перевертні, натяки) і який принцип відтворення обрати для всієї книги; альтернативи з плюсами й мінусами.
## 11. Метафори, порівняння, алюзії, цитати
Найважливіші й найскладніші: цитата | розділ | значення й функція | стратегія. Для алюзій — джерело.
Обсяг: 1000–1800 слів.` },
  { key: "strategy", title: "Частина 4. Стратегія та пастки", task: `## 12. Обов'язкові правила перекладу цієї книги
12–20 конкретних правил саме для неї.
## 13. Пастки
Хибні друзі, застарілі значення, двозначності, місця, де легко зіпсувати жарт або логіку сцени: цитата | розділ | правильне рішення.
## 14. Примітки перекладача
Що справді потребує виноски, а що ні.
Обсяг: 800–1400 слів.` },
];
const bookTok = (chs: any[]) => chs.reduce((a, c) => a + words(c.source), 0) * 1.4;
function wholeBookBlock(b: any, chs: any[]) {
  const full = bookTok(chs) < 600000;
  return { type: "text", cache_control: { type: "ephemeral" }, text: `${bookMeta(b)}\n\n<book>\n${chs.map((c) => `<chapter n="${c.ord + 1}" title="${c.title}">\n${full ? c.source : `${c.brief}\n${c.card}`}\n</chapter>`).join("\n\n")}\n</book>` };
}
// цитати в паспорті звіряються з книгою кодом
export function checkQuotes(md: string, chs: any[]): string[] {
  const n = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const hay = n(chs.map((c) => c.source).join(" "));
  const bad: string[] = [];
  for (const m of md.matchAll(/[“"«]([A-Za-z][^”"»\n]{14,300})[”"»]/g)) {
    if (/[А-Яа-яіїєґ]/.test(m[1])) continue;
    const parts = m[1].split(/…|\.\.\.|\[[^\]]*\]/).map(n).filter((x: string) => x.split(" ").length >= 4);
    if (parts.length && !parts.every((x: string) => hay.includes(x))) bad.push(m[1].slice(0, 160));
  }
  return [...new Set(bad)].slice(0, 30);
}
async function stepPass(b: any, chs: any[], k: number) {
  const part = PASS_PARTS[k], t0 = Date.now(), prev = (b.passport_parts || []).slice(0, k).join("\n\n");
  const web = k === 1 && b.web_research;
  const r = await callClaude({
    model: b.model, effort: b.effort, maxTokens: 24000, webSearch: web,
    system: [{ type: "text", text: ANALYST_SYSTEM }, wholeBookBlock(b, chs)],
    user: `${prev ? `<passport_so_far>\n${prev}\n</passport_so_far>\n\n` : ""}Ти маєш перед собою всю книгу. Склади ${part.title.replace(".", ":")} «Перекладацького паспорта книги» українською (markdown). Паспорт має точно відповідати самому твору: кожне твердження про текст підкріплюй дослівною короткою цитатою в лапках “…” з номером розділу; чого в тексті немає, того не пиши. Не повторюй попередніх частин.

${part.task.replace("{{WEB}}", web ? " (факти звір у вебпошуку)" : "")}

Почни одразу із заголовка «# ${part.title}».`,
    onText: (f) => { patchBook(b.id, { progress: f.slice(-4000) }).catch(() => {}); },
  });
  const parts = [...(b.passport_parts || [])]; parts[k] = r.text.trim();
  const f: any = { passport_parts: parts, progress: null, ...(await bookCost(b, r.usage, `паспорт: ${part.key}`, Date.now() - t0)) };
  if (k === PASS_PARTS.length - 1) { f.passport = parts.join("\n\n---\n\n"); f.passport_checks = checkQuotes(f.passport, chs); }
  await patchBook(b.id, f);
}

// ───────── 4. Варіанти перекладу для глосарія ─────────
const TERM_BATCH = 18;
async function stepTerms(b: any, chs: any[], terms: any[]) {
  const t0 = Date.now();
  const todo = terms.filter((t) => !(t.variants || []).length).slice(0, TERM_BATCH);
  const done = terms.filter((t) => (t.variants || []).length);
  const r = await callClaude({
    model: b.model, effort: "medium", maxTokens: 20000,
    system: [{ type: "text", text: `${ANALYST_SYSTEM}\n\nТи готуєш глосарій книги у вигляді тесту: перекладач-людина обиратиме варіант або впише свій. Правопис 2019 року.` },
      { type: "text", text: `${bookMeta(b)}\n\n<passport>\n${b.passport}\n</passport>`, cache_control: { type: "ephemeral" } }],
    user: `${done.length ? `Уже запропоновано для інших позицій (тримайся того самого принципу):\n${done.slice(-120).map((t) => `${t.src} → ${chosenUk(t).join(" / ") || t.variants[t.rec || 0]?.uk}`).join("\n")}\n\n` : ""}Позиції:
${todo.map((t, i) => `${i + 1}. ${t.src} [${t.type}; згадок: ${t.count}; розділи: ${(t.chapters || []).slice(0, 8).join(", ")}] ${t.why || ""}\n${contexts(chs, termRe(t.src, t.type)).map((c) => "   " + c).join("\n")}`).join("\n")}

Для кожної позиції дай справді різні варіанти перекладу, а не косметичні відмінності:
- спірне (промовисті й вигадані імена, гра слів, реалії, посади, повторювані формули) — 3–4 варіанти з різними стратегіями;
- звичайне ім'я чи топонім з усталеною формою — 1–2 варіанти і "sure": true;
- багатозначне слово, яке в різних місцях треба перекладати по-різному, — "multi": true і в кожному варіанті "when": коли саме він доречний.
Відповідь РІВНО у форматі:
<glossary>
[{"n": номер позиції, "variants": [{"uk": "варіант", "note": "стратегія та ефект, до 12 слів", "when": "лише для multi: умова"}], "rec": індекс найкращого з 0, "why": "одне речення, чому саме він", "gram": "рід, число, як відмінюється (коротко)", "multi": true|false, "sure": true|false}]
</glossary>`,
    onText: (f) => { patchBook(b.id, { progress: f.slice(-3000) }).catch(() => {}); },
  });
  const arr = parseNotes(between(r.text, "glossary"));
  let got = 0;
  for (const it of arr) {
    const t = todo[(+it.n || 0) - 1]; const vs = (it.variants || []).filter((v: any) => v?.uk).slice(0, 5).map((v: any) => ({ uk: typo(String(v.uk)), note: v.note || "", when: v.when || "" }));
    if (!t || !vs.length) continue;
    got++;
    await db.from("lt_terms").update({ variants: vs, rec: Math.min(vs.length - 1, Math.max(0, +it.rec || 0)), advice: it.why || "", gram: it.gram || "", multi: !!it.multi, sure: !!it.sure && !it.multi }).eq("id", t.id);
  }
  if (!got) throw new Error("Не вдалося розібрати варіанти глосарія");
  await patchBook(b.id, { progress: null, ...(await bookCost(b, r.usage, "глосарій: варіанти", Date.now() - t0)) });
}

// ───────── 5. Паспорт під затверджений глосарій ─────────
async function stepSync(b: any, terms: any[]) {
  const t0 = Date.now();
  const ch = terms.filter((t) => { const c = chosenUk(t); const rec = t.variants?.[t.rec || 0]?.uk; return t.origin === "user" || c.length > 1 || c[0] !== rec; });
  const f: any = { sync_pending: false };
  if (ch.length) {
    const r = await callClaude({
      model: b.model, effort: "medium", maxTokens: 12000, system: [{ type: "text", text: ANALYST_SYSTEM }],
      user: `<passport>\n${b.passport}\n</passport>\n\nПерекладач затвердив глосарій і обрав не те, що радив аналіз:\n${ch.map(termLine).join("\n")}\n\nУзгодь паспорт із цим вибором. Змінюй лише рішення щодо перекладу (рекомендовані варіанти, принцип передачі імен, правила стратегії), яким новий вибір суперечить. Опис самого твору, цитати й характеристики не чіпай. Якщо суперечностей немає — порожній масив.
<edits>
[{"before":"точна цитата з паспорта, символ у символ","after":"новий текст"}]
</edits>` });
    let pass = b.passport; const done: any[] = [];
    for (const e of parseNotes(between(r.text, "edits"))) if (e?.before && pass.includes(e.before)) { pass = pass.replace(e.before, () => e.after ?? ""); done.push(e); }
    f.passport = pass; f.sync_log = done; f.passport_prev = b.passport;
    Object.assign(f, await bookCost(b, r.usage, "паспорт під глосарій", Date.now() - t0));
  }
  await patchBook(b.id, f);
}

// ───────── 6. Навчання на правках розділу ─────────
export function chapterDiff(p: any) {
  const out: any[] = [];
  (p.segments || []).forEach((s: any, i: number) => (s.ai || []).forEach((a: string, k: number) => {
    const u = curText(s)[k] || "";
    if (stripFn(a).trim() !== stripFn(u).trim()) out.push({ src: s.src[k], ai: stripFn(a), user: stripFn(u) });
  }));
  return out;
}
export async function stepLearn(p: any, addCost: any, patch: any) {
  const t0 = Date.now(), d = chapterDiff(p).slice(0, 80);
  const { rules, terms } = p._ctx;
  const r = await callClaude({
    model: p.model, effort: "medium", maxTokens: 12000,
    system: [{ type: "text", text: "Ти — редактор, який учиться на правках досвідченого перекладача художньої літератури (EN→UK). Твоє завдання — зрозуміти, що саме його не влаштувало, і сформулювати це так, щоб наступні розділи одразу перекладалися правильно. Не узагальнюй надміру: одна правка ще не правило, якщо з неї не видно принципу." }],
    user: `Правки перекладача в розділі ${p.ord + 1}:
${d.map((x, i) => `#${i + 1}\nОригінал: ${x.src}\nБуло (ШІ): ${x.ai}\nСтало (перекладач): ${x.user}`).join("\n\n")}

Чинний глосарій розділу:\n${terms.map(termLine).join("\n") || "—"}
Чинні правила:\n${rules.filter((x: any) => x.active).map((x: any) => "- " + x.text).join("\n") || "—"}

Поділи правки на три види:
- "term": слово чи ім'я надалі треба перекладати інакше → {"kind":"term","src":"англійською, словникова форма","uk":"новий переклад","why":"..."}
- "rule": принцип стилю, синтаксису чи лексики, який варто застосовувати далі → {"kind":"rule","text":"правило одним наказовим реченням, конкретне й перевірне","before":"короткий фрагмент було","after":"короткий фрагмент стало","why":"з чого видно, що це принцип"}
- "once": разова правка цього місця → {"kind":"once","text":"що змінено, коротко"}
Не дублюй чинних правил і глосарія. Об'єднуй однакові. Не більше 12 правил.
<lessons>
[JSON-масив]
</lessons>`,
  });
  const lessons = parseNotes(between(r.text, "lessons")).filter((x: any) => ["term", "rule", "once"].includes(x?.kind)).map((x: any, k: number) => ({ ...x, k, on: x.kind !== "once" }));
  await patch(p.id, { lessons, stage: "lessons", progress: null, ...(await addCost(p, p.model, r.usage, "пам'ять правок", Date.now() - t0)) });
}

// ───────── 7. Фінальна звірка всієї книги ─────────
export function finalChunks(chs: any[]) {
  const out: string[][] = []; let cur: string[] = [], n = 0;
  for (const c of chs) { if (cur.length && n + c.words > 20000) { out.push(cur); cur = []; n = 0; } cur.push(c.id); n += c.words; }
  if (cur.length) out.push(cur);
  return out;
}
const flat = (c: any) => (c.segments || []).flatMap((s: any) => curText(s));
async function stepFinal(b: any, chs: any[], terms: any[], k: number) {
  const t0 = Date.now(), fin = b.final, part = fin.chunks[k];
  const cs = chs.filter((c) => part.ids.includes(c.id));
  const facts = fin.chunks.slice(0, k).map((x: any) => x.facts).filter(Boolean).join("\n");
  const r = await callClaude({
    model: b.model, effort: "medium", maxTokens: 20000,
    system: [{ type: "text", text: "Ти — випусковий редактор українського видавництва. Перед друком ти звіряєш увесь переклад книги на внутрішню узгодженість і мовну чистоту. Текст уже вичитав перекладач: не переписуй стиль, лови лише справжні помилки." }],
    user: `Книга: ${b.title}\n\n<glossary>\n${terms.filter((t) => chosenUk(t).length).map(termLine).join("\n")}\n</glossary>
${facts ? `\n<facts_from_previous_chapters>\n${facts}\n</facts_from_previous_chapters>\n` : ""}
<translation>
${cs.map((c) => `<chapter n="${c.ord + 1}">\n${flat(c).map((t: string, i: number) => `[${i + 1}] ${stripFn(t)}`).join("\n")}\n</chapter>`).join("\n\n")}
</translation>

Знайди: різні форми того самого імені чи терміна; перескоки ти/ви; рід і відмінювання імен; повторювану формулу, передану по-різному; суперечності між розділами; граматичні помилки, одруки, русизми. Відповідь РІВНО у форматі:
<issues>
[{"ch": номер розділу, "p": номер абзацу, "type": "ім'я|термін|ти/ви|формула|логіка|мова", "before": "точна цитата з перекладу", "after": "виправлення", "why": "коротко"}]
</issues>
<facts>
До 40 рядків: як у цій частині названо персонажів і поняття, хто з ким на ти/ви, які формули повторюються (для звірки з наступними розділами).
</facts>`,
    onText: (f) => { patchBook(b.id, { progress: f.slice(-3000) }).catch(() => {}); },
  });
  const byOrd = new Map(chs.map((c) => [c.ord + 1, c]));
  const issues = parseNotes(between(r.text, "issues")).filter((x: any) => x?.before && x.after != null && byOrd.has(+x.ch) && flat(byOrd.get(+x.ch)).some((t: string) => t.includes(x.before))).map((x: any) => ({ ...x, on: true }));
  const chunks = fin.chunks.map((x: any, i: number) => i === k ? { ...x, issues, facts: between(r.text, "facts") || "" } : x);
  await patchBook(b.id, { final: { ...fin, chunks, status: k === chunks.length - 1 ? "review" : "running" }, progress: null, ...(await bookCost(b, r.usage, `звірка: частина ${k + 1}`, Date.now() - t0)) });
}

// ───────── рушій книги ─────────
function nextBook(b: any, chs: any[], terms: any[]): { kind: string; i: number; label: string } | null {
  const un = chs.findIndex((c) => !c.card);
  if (un >= 0) return b.batch && !b.batch_off ? { kind: "readbatch", i: 0, label: "Читаю всі розділи пакетом (дешевше, але довше)" } : { kind: "read", i: un, label: `Читаю розділ ${un + 1} з ${chs.length}` };
  if (!b.terms_ready) return { kind: "merge", i: 0, label: "Зводжу кандидатів у глосарій" };
  const parts = b.passport_parts || [];
  for (let k = 0; k < PASS_PARTS.length; k++) if (!parts[k]) return { kind: "pass", i: k, label: `Паспорт книги: ${PASS_PARTS[k].title}` };
  const left = terms.filter((t) => !(t.variants || []).length).length;
  if (left) return { kind: "terms", i: left, label: `Глосарій: добираю варіанти, лишилось ${left} з ${terms.length}` };
  if (!b.approved) return null;
  if (b.sync_pending) return { kind: "sync", i: 0, label: "Узгоджую паспорт із твоїм глосарієм" };
  if (b.final?.status === "running") { const k = b.final.chunks.findIndex((c: any) => !c.issues); if (k >= 0) return { kind: "final", i: k, label: `Фінальна звірка: частина ${k + 1} з ${b.final.chunks.length}` }; }
  return null;
}
export async function bookWorker(id: string, kick: (id: string, kind: string) => Promise<void>, startChapter: (chId: string) => Promise<unknown>) {
  const { data: b } = await db.from("lt_books").select("*").eq("id", id).single();
  if (!b || b.status !== "running") { await patchBook(id, { busy_until: null }); return; }
  const chs = await chaptersOf(id, "id,ord,title,words,source,brief,card,cands,segments,stage");
  const terms = await termsOf(id);
  const s = nextBook(b, chs, terms);
  if (!s) {
    const st = !b.approved ? "review" : "active";
    await patchBook(id, { status: st, step: null, progress: null, busy_until: null, cur: {} });
    if (st === "active" && !b.final && chs[0]?.stage === "locked") await openNext(b, startChapter);
    return;
  }
  const key = `${s.kind}:${s.i}`, attempts = b.cur?.key === key && s.kind !== "readbatch" ? (b.cur.attempts || 0) + 1 : 1;
  if (attempts > 4) { await patchBook(id, { status: "error", error: `Крок «${s.label}» обривався 4 рази поспіль. Спробуй нижчий effort або іншу модель і натисни «Продовжити».`, busy_until: null }); return; }
  await patchBook(id, { step: s.label, cur: { key, attempts }, error: null });
  let on = true, pend: PromiseLike<unknown> = Promise.resolve();
  const hb = setInterval(() => { if (on) pend = db.from("lt_books").update({ busy_until: new Date(Date.now() + 60000).toISOString() }).eq("id", id).then(() => {}); }, 15000);
  const stop = async () => { on = false; clearInterval(hb); await pend; };
  const wait = async (step: string) => { await stop(); await patchBook(id, { step, busy_until: new Date(Date.now() + 50000).toISOString() }); };
  try {
    if (s.kind === "read") {
      const t0 = Date.now(), ch = chs[s.i];
      const r = await callClaude({ ...readOpts(b, ch, chs.slice(0, s.i).map((c) => `${c.ord + 1}. ${c.title}: ${c.brief}`).join("\n")), onText: (f) => { patchBook(id, { progress: f.slice(-3000) }).catch(() => {}); } });
      await finishRead(b, ch, r.text, r.usage, Date.now() - t0);
    } else if (s.kind === "readbatch") {
      const todo = chs.filter((c) => !c.card);
      if (!b.batch_job) {
        const bid = await submitBatch(todo.map((c) => ({ id: `c${c.ord}`, opts: readOpts(b, c, "") })));
        await patchBook(id, { batch_job: { id: bid, at: now() } });
        return await wait("Пакет надіслано: читаю всі розділи. Зазвичай до години, вкладку можна закрити");
      }
      const r = await pollBatch(b.batch_job.id);
      if (!r.done) return await wait(`Пакет читання в роботі: готово ${(r as any).counts.succeeded || 0} з ${todo.length}`);
      let good = 0, err = "";
      for (const c of todo) { const x = r.res[`c${c.ord}`]; if (x?.ok) { try { await finishRead(b, c, x.text, x.usage, 0, true); good++; } catch (e) { err = String(e); } } else err = x?.error || "немає результату"; }
      // що не вдалося пакетом — дочитуємо звичайними запитами
      await patchBook(id, { batch_job: null, ...(good < todo.length ? { batch_off: true } : {}) });
      if (!good && err) console.error("read batch:", err);
    } else if (s.kind === "merge") {
      const rows = mergeCandidates(chs).map((t, i) => ({ book_id: id, ord: i, src: t.src, type: t.type, count: t.count, chapters: t.chapters, quote: t.quote, why: t.why, origin: "ai" }));
      await db.from("lt_terms").delete().eq("book_id", id).eq("origin", "ai");
      if (rows.length) { const { error } = await db.from("lt_terms").insert(rows); if (error) throw new Error("DB: " + error.message); }
      await patchBook(id, { terms_ready: true });
    } else if (s.kind === "pass") await stepPass(b, chs, s.i);
    else if (s.kind === "terms") await stepTerms(b, chs, terms);
    else if (s.kind === "sync") await stepSync(b, terms);
    else if (s.kind === "final") await stepFinal(b, chs, terms, s.i);
    await stop();
    await patchBook(id, { busy_until: null, cur: {} });
  } catch (e) {
    await stop();
    console.error(e);
    if (e instanceof CreditError) { await creditStop(e); await patchBook(id, { status: "no_credit", error: creditMessage(e), progress: null, busy_until: null, cur: {} }); return; }
    const msg = String((e as Error)?.message || e), fatal = /Anthropic 4(00|01|03|04)|відмовилася/.test(msg);
    await patchBook(id, { busy_until: null, ...(fatal || attempts >= 3 ? { status: "error", error: msg } : { error: msg }) });
    if (fatal || attempts >= 3) return;
  }
  const { data: a } = await db.from("lt_books").select("status").eq("id", id).single();
  if (a?.status === "running") await kick(id, "book");
}
export async function creditStop(e: CreditError) {
  const { data } = await db.from("lt_config").select("value").eq("key", "balance").maybeSingle();
  if (data && !e.limit) await db.from("lt_config").upsert({ key: "balance", value: JSON.stringify({ usd: 0, at: now() }) }, { onConflict: "key" });
}

// відкрити наступний розділ; якщо за розрахунком грошей чи бюджету не вистачає — не стартуємо, а пояснюємо
export async function budgetProblem(b: any, w: number): Promise<string | null> {
  const est = chapterEstimate(w, b.model, b.batch);
  if (b.budget_usd) {
    const { data } = await db.from("lt_projects").select("cost_usd").eq("book_id", b.id);
    const spent = Number(b.cost_usd || 0) + (data || []).reduce((a: number, x: any) => a + Number(x.cost_usd || 0), 0);
    if (spent + est > Number(b.budget_usd)) return `Ліміт книги $${Number(b.budget_usd).toFixed(2)}: витрачено $${spent.toFixed(2)}, наступний розділ коштуватиме ≈$${est.toFixed(2)}. Підніми ліміт у налаштуваннях книги і натисни «Продовжити».`;
  }
  const c = await creditInfo();
  if (c.left != null && c.left < est) return `Бракує коштів: за розрахунком на рахунку ≈$${Math.max(0, c.left).toFixed(2)}, а розділ коштуватиме ≈$${est.toFixed(2)}. Поповни баланс Anthropic і натисни «Продовжити».`;
  return null;
}
export async function openNext(b: any, startChapter: (id: string) => Promise<unknown>, force = false): Promise<any> {
  const chs = await chaptersOf(b.id, "id,ord,words,stage,status");
  if (chs.some((c) => ["translating", "proof", "learning", "lessons"].includes(c.stage))) return { ok: true };
  const c = chs.find((x) => x.stage === "locked");
  if (!c) return { ok: true, finished: true };
  if (!force) { const pr = await budgetProblem(b, c.words); if (pr) { await patchBook(b.id, { status: "no_credit", error: pr, step: null }); return { ok: true, blocked: pr }; } }
  await patchBook(b.id, { status: "active", error: null });
  await db.from("lt_projects").update({ stage: "translating", status: "running", error: null, updated_at: now() }).eq("id", c.id);
  await startChapter(c.id);
  return { ok: true, started: c.id };
}

// ───────── HTTP-дії книги ─────────
type Hooks = { startBook: (id: string) => Promise<boolean>; startChapter: (id: string) => Promise<unknown> };
const STAGES_DONE = ["proof", "learning", "lessons", "approved"];
async function affected(bookId: string, t: any) {
  const chs = await chaptersOf(bookId, "id,ord,title,stage,source,status");
  return chs.filter((c) => STAGES_DONE.includes(c.stage) && termRe(t.src, t.type).test(c.source)).map((c) => ({ id: c.id, ord: c.ord, title: c.title }));
}
export async function bookAction(b: any, h: Hooks): Promise<Response | null> {
  const getBook = async () => { const { data } = await db.from("lt_books").select("*").eq("id", b.id).single(); return data; };
  switch (b.action) {
    case "book_create": {
      const model = PRICES[b.model] ? b.model : "claude-opus-5-5";
      const effort = ["low", "medium", "high", "xhigh", "max"].includes(b.effort) ? b.effort : "high";
      const chs = (Array.isArray(b.chapters) ? b.chapters : []).map((c: any) => {
        const heads = (c.heads || []).map((x: any) => String(x).replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 4);
        return { title: String(c.title || heads.join(". ") || "Без назви").slice(0, 160), heads, body: cleanSource(String(c.text || "")) };
      }).filter((c: any) => c.body);
      if (!chs.length) return json({ error: "Немає розділів" }, 400);
      if (chs.length > 200) return json({ error: "Забагато розділів (максимум 200). Об'єднай дрібні." }, 400);
      const total = chs.reduce((a: number, c: any) => a + words(c.body), 0);
      if (total > 400000) return json({ error: `Книга завелика: ${total} слів, максимум 400 000.` }, 400);
      const { data, error } = await db.from("lt_books").insert({
        title: String(b.title || "").trim() || "Книга", author: b.author || null, notes_for_ai: b.notes_for_ai || null, model, effort,
        footnotes: b.footnotes !== false, web_research: b.web_research !== false, batch: !!b.batch, auto_next: b.auto_next !== false,
        budget_usd: +b.budget_usd > 0 ? +b.budget_usd : null, words: total, status: "running",
      }).select("id").single();
      if (error) throw error;
      const rows = chs.map((c: any, i: number) => {
        const src = [...c.heads, c.body].join("\n\n");
        return { book_id: data.id, ord: i, title: c.title, author: b.author || null, source: src, heads: c.heads.length, words: words(src), segments: segment(src), stage: "locked", status: "new", polish: true, pause_after_analysis: false, model, effort, footnotes: b.footnotes !== false };
      });
      for (let i = 0; i < rows.length; i += 20) { const { error: e } = await db.from("lt_projects").insert(rows.slice(i, i + 20)); if (e) { await db.from("lt_books").delete().eq("id", data.id); throw e; } }
      await h.startBook(data.id);
      return json({ id: data.id });
    }
    case "book_list": {
      const { data, error } = await db.from("lt_books").select("id,title,author,status,step,error,cost_usd,words,updated_at").order("updated_at", { ascending: false }).limit(50);
      if (error) throw error;
      const { data: ch } = await db.from("lt_projects").select("book_id,stage,status,cost_usd").not("book_id", "is", null);
      return json(data.map((x: any) => {
        const c = (ch || []).filter((y: any) => y.book_id === x.id);
        return { ...x, nch: c.length, ndone: c.filter((y: any) => y.stage === "approved").length, running: x.status === "running" || c.some((y: any) => y.status === "running"), nocredit: x.status === "no_credit" || c.some((y: any) => y.status === "no_credit"), cost_usd: Number(x.cost_usd || 0) + c.reduce((a: number, y: any) => a + Number(y.cost_usd || 0), 0) };
      }));
    }
    case "book_get": {
      const bk = await getBook(); if (!bk) return json({ error: "Книгу не знайдено" }, 404);
      const [chs, terms, rules, credit] = await Promise.all([chaptersOf(b.id), termsOf(b.id), rulesOf(b.id), creditInfo()]);
      return json({
        ...bk, terms, rules, credit,
        chapters: chs.map((c) => { const { segments, ...r } = c; const n = segments.length; return { ...r, nseg: n, ndraft: segments.filter((s: any) => s.draft).length, nfinal: segments.filter((s: any) => s.final || s.user).length, npol: segments.filter((s: any) => s.pol).length, est: +chapterEstimate(c.words, bk.model, bk.batch).toFixed(2) }; }),
      });
    }
    case "book_update": {
      const f: any = {};
      for (const k of ["title", "author", "notes_for_ai", "passport", "effort", "footnotes", "batch", "auto_next", "budget_usd", "fee_uah"]) if (k in (b.patch || {})) f[k] = b.patch[k];
      if (b.patch?.model && PRICES[b.patch.model]) f.model = b.patch.model;
      await patchBook(b.id, f);
      return json({ ok: true });
    }
    case "book_run": {
      const bk = await getBook(); if (!bk) return json({ error: "Книгу не знайдено" }, 404);
      if (bk.status === "active" || (bk.status === "no_credit" && bk.approved && !bk.sync_pending && bk.final?.status !== "running")) return json(await openNext(bk, h.startChapter, !!b.force));
      await patchBook(b.id, { status: "running", error: null, cur: {} });
      return json({ started: await h.startBook(b.id) });
    }
    case "book_stop": await patchBook(b.id, { status: "paused" }); return json({ ok: true });
    case "book_delete": {
      await db.from("lt_projects").delete().eq("book_id", b.id);
      await db.from("lt_books").delete().eq("id", b.id);
      return json({ ok: true });
    }
    case "term_save": {
      const f: any = {};
      for (const k of ["chosen", "multi", "comment", "gram", "status", "type"]) if (k in (b.patch || {})) f[k] = b.patch[k];
      if (f.chosen) f.chosen = f.chosen.filter((x: any) => x?.uk?.trim()).map((x: any) => ({ uk: typo(x.uk), when: String(x.when || "").trim() }));
      const { data: old } = await db.from("lt_terms").select("*").eq("id", b.term).single();
      if (!old) return json({ error: "Термін не знайдено" }, 404);
      const nx = { ...old, ...f };
      if ("chosen" in f || "multi" in f) f.status = nx.chosen?.length ? "ok" : "open";
      await db.from("lt_terms").update(f).eq("id", b.term);
      const bk = await getBook(); let aff: any[] = [];
      const o = chosenUk(old), n = chosenUk(nx);
      if (bk?.approved && o.length && n.length && o.join("|") !== n.join("|")) aff = await affected(b.id, old);
      return json({ ok: true, affected: aff, from: o[0] || null, to: n[0] || null });
    }
    case "term_bulk": {
      const terms = await termsOf(b.id); let n = 0;
      for (const t of terms) if (t.status !== "ok" && t.variants?.length && (b.all || t.sure)) {
        const v = t.multi ? t.variants : [t.variants[t.rec || 0]];
        await db.from("lt_terms").update({ chosen: v.map((x: any) => ({ uk: x.uk, when: x.when || "" })), status: "ok" }).eq("id", t.id); n++;
      }
      return json({ ok: true, n });
    }
    case "term_add": {
      const src = normTerm(String(b.src || "")); const uk = typo(String(b.uk || ""));
      if (!src || !uk) return json({ error: "Впиши і оригінал, і переклад" }, 400);
      const chs = await chaptersOf(b.id, "id,ord,source"); const re = termRe(src, "term");
      const chapters: number[] = []; let count = 0;
      for (const c of chs) { const m = (c.source.match(re) || []).length; if (m) { chapters.push(c.ord + 1); count += m; } }
      if (!count) return json({ error: `«${src}» у книзі не трапляється. Перевір написання.` }, 400);
      const { data: ex } = await db.from("lt_terms").select("id").eq("book_id", b.id).ilike("src", src.replace(/[%_]/g, "\\$&")).maybeSingle();
      if (ex) return json({ error: "Такий термін уже є в глосарії" }, 400);
      await db.from("lt_terms").insert({ book_id: b.id, ord: 900, src, type: b.type || "term", count, chapters, quote: contexts(chs, re, 1)[0] || "", variants: [{ uk, note: "твій варіант", when: "" }], chosen: [{ uk, when: "" }], comment: b.comment || null, status: "ok", origin: "user" });
      return json({ ok: true });
    }
    case "term_delete": await db.from("lt_terms").delete().eq("id", b.term); return json({ ok: true });
    case "glossary_approve": {
      const bk = await getBook(); const terms = await termsOf(b.id);
      const open = terms.filter((t) => t.status !== "ok" || !chosenUk(t).length);
      if (open.length) return json({ error: `Ще не вирішено: ${open.length}. Перше: «${open[0].src}».` }, 409);
      const amb = terms.find((t) => (t.chosen || []).length > 1 && t.chosen.some((c: any) => !c.when));
      if (amb) return json({ error: `«${amb.src}»: обрано кілька варіантів, але не вказано, коли який доречний.` }, 409);
      if (!bk?.passport) return json({ error: "Паспорт ще не готовий" }, 409);
      await patchBook(b.id, { approved: true, sync_pending: true, status: "running", error: null, cur: {} });
      return json({ started: await h.startBook(b.id) });
    }
    case "chapter_approve": {
      const { data: p } = await db.from("lt_projects").select("*").eq("id", b.chapter).single();
      if (!p) return json({ error: "Розділ не знайдено" }, 404);
      if (p.stage !== "proof" || p.status !== "done") return json({ error: "Розділ ще не готовий до затвердження" }, 409);
      if (!chapterDiff(p).length) { await db.from("lt_projects").update({ lessons: [], updated_at: now() }).eq("id", p.id); return json(await closeChapter(p, h)); }
      await db.from("lt_projects").update({ stage: "learning", status: "running", error: null, cur: {}, updated_at: now() }).eq("id", p.id);
      await h.startChapter(p.id);
      return json({ ok: true, learning: true });
    }
    case "chapter_reopen": {
      await db.from("lt_projects").update({ stage: "proof", updated_at: now() }).eq("id", b.chapter).eq("stage", "approved"); return json({ ok: true });
    }
    case "lessons_save": {
      const { data: p } = await db.from("lt_projects").select("*").eq("id", b.chapter).single();
      if (!p || p.stage !== "lessons") return json({ error: "Немає що підтверджувати" }, 409);
      const items = (b.items || []).filter((x: any) => x.on);
      const terms = await termsOf(p.book_id); const retro: any[] = [];
      for (const x of items) {
        if (x.kind === "term" && x.src && x.uk) {
          const uk = typo(x.uk), t = terms.find((y) => y.src.toLowerCase() === normTerm(x.src).toLowerCase());
          if (t) {
            const from = chosenUk(t)[0];
            await db.from("lt_terms").update({ chosen: [{ uk, when: "" }], multi: false, status: "ok" }).eq("id", t.id);
            if (from && from !== uk) { const a = (await affected(p.book_id, t)).filter((c) => c.id !== p.id); if (a.length) retro.push({ src: t.src, from, to: uk, chapters: a }); }
          } else {
            const chs = await chaptersOf(p.book_id, "id,ord,source"); const re = termRe(normTerm(x.src)); const chapters: number[] = []; let count = 0;
            for (const c of chs) { const m = (c.source.match(re) || []).length; if (m) { chapters.push(c.ord + 1); count += m; } }
            await db.from("lt_terms").insert({ book_id: p.book_id, ord: 900, src: normTerm(x.src), type: "term", count, chapters, quote: "", variants: [{ uk, note: "з твоїх правок", when: "" }], chosen: [{ uk, when: "" }], comment: x.why || null, status: "ok", origin: "edit" });
          }
        } else if (x.kind === "rule" && x.text) await db.from("lt_rules").insert({ book_id: p.book_id, chapter: p.ord + 1, text: x.text, before: x.before || null, after: x.after || null, active: true });
      }
      await db.from("lt_projects").update({ lessons: b.items || [] }).eq("id", p.id);
      return json({ ...(await closeChapter(p, h)), retro });
    }
    case "glossary_audit": {
      // де в готових розділах переклад розходиться з чинним глосарієм (кодом, без токенів)
      const chs = await chaptersOf(b.id, "id,ord,title,stage,status,segments"), terms = (await termsOf(b.id)).filter((t) => chosenUk(t).length);
      const out: any[] = [];
      for (const c of chs) if (["proof", "approved"].includes(c.stage)) {
        const src = c.segments.flatMap((s: any) => s.src).join("\n"), uk = flat(c).join("\n");
        for (const t of terms) if (termRe(t.src, t.type).test(src) && !chosenUk(t).some((x) => hasUk(uk, x))) out.push({ id: c.id, ord: c.ord, title: c.title, src: t.src, uk: chosenUk(t)[0] });
      }
      return json(out);
    }
    case "rule_save": {
      if (b.rule) { const f: any = {}; for (const k of ["text", "before", "after", "active"]) if (k in (b.patch || {})) f[k] = b.patch[k]; await db.from("lt_rules").update(f).eq("id", b.rule); }
      else if (String(b.text || "").trim()) await db.from("lt_rules").insert({ book_id: b.id, chapter: null, text: String(b.text).trim(), active: true });
      return json({ ok: true });
    }
    case "rule_delete": await db.from("lt_rules").delete().eq("id", b.rule); return json({ ok: true });
    case "final_start": {
      const chs = await chaptersOf(b.id, "id,ord,words,stage");
      if (chs.some((c) => c.stage !== "approved")) return json({ error: "Фінальна звірка доступна, коли затверджено всі розділи" }, 409);
      await patchBook(b.id, { final: { status: "running", at: now(), chunks: finalChunks(chs).map((ids) => ({ ids, issues: null, facts: "" })) }, status: "running", error: null, cur: {} });
      return json({ started: await h.startBook(b.id) });
    }
    case "final_apply": {
      const bk = await getBook(); const chs = await chaptersOf(b.id, "*"); let n = 0; const miss: any[] = [];
      for (const c of chs) {
        const its = (b.items || []).filter((x: any) => x.on && +x.ch === c.ord + 1); if (!its.length) continue;
        await saveVersion(c, "до фінальної звірки");
        const segs = c.segments.map((s: any) => ({ ...s }));
        for (const x of its) {
          let hit = false;
          for (const s of segs) { const t = [...curText(s)]; const k = t.findIndex((q) => q.includes(x.before)); if (k >= 0) { t[k] = t[k].replace(x.before, () => x.after); s.user = t; hit = true; n++; break; } }
          if (!hit) miss.push(x);
        }
        await db.from("lt_projects").update({ segments: segs, updated_at: now() }).eq("id", c.id);
      }
      await patchBook(b.id, { final: { ...bk.final, status: "done", applied: n } });
      return json({ ok: true, n, missed: miss.length });
    }
    case "book_export": {
      const chs = await chaptersOf(b.id, "id,ord,title,heads,stage,segments");
      return json(chs.map((c) => ({ ord: c.ord, title: c.title, heads: c.heads, stage: c.stage, segments: c.segments.map((s: any) => ({ src: s.src, final: curText(s).length ? curText(s) : null, fn: s.fn || [] })) })));
    }
  }
  return null;
}
async function closeChapter(p: any, h: Hooks) {
  await saveVersion(p, "затверджено тобою");
  await db.from("lt_projects").update({ stage: "approved", status: "done", updated_at: now() }).eq("id", p.id);
  const { data: bk } = await db.from("lt_books").select("*").eq("id", p.book_id).single();
  return bk?.auto_next ? await openNext(bk, h.startChapter) : { ok: true };
}
