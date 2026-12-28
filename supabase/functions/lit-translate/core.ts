// Літературний перекладач EN→UK: аналіз усього тексту → переклад → редактура.
// Supabase Edge Function. Секрет: ANTHROPIC_API_KEY. Пароль застосунку — lt_config.app_key (або секрет LT_APP_KEY).
// Кожен виклик action=run робить ОДИН крок пайплайна у фоні й сам запускає наступний,
// тож увесь переклад іде на сервері, навіть якщо вкладку закрито. pg_cron підхоплює обірвані кроки.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

export const SB_URL = Deno.env.get("SUPABASE_URL")!;
export const db = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
export const ANTHROPIC_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
// пароль застосунку: секрет LT_APP_KEY або рядок app_key у таблиці lt_config
let APP_KEY = Deno.env.get("LT_APP_KEY") ?? "";
export async function appKey() {
  if (!APP_KEY) {
    const { data } = await db.from("lt_config").select("value").eq("key", "app_key").single();
    APP_KEY = data?.value ?? "";
  }
  return APP_KEY;
}
export const SELF_URL = `${SB_URL}/functions/v1/lit-translate`;
export const STEP_LOCK_SECONDS = 60; // продовжується heartbeat-ом під час кроку

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-app-key, authorization, apikey",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
export const json = (d: unknown, status = 200) =>
  new Response(JSON.stringify(d), { status, headers: { ...CORS, "content-type": "application/json; charset=utf-8" } });

// USD за 1M токенів
export const PRICES: Record<string, { in: number; out: number; cr: number; cw: number }> = {
  "claude-opus-5-6": { in: 4, out: 20, cr: 0.2, cw: 5 },
  "claude-opus-5-5": { in: 4, out: 20, cr: 0.2, cw: 5 },
  "claude-sonnet-5-6": { in: 2, out: 10, cr: 0.1, cw: 2.5 },
  "claude-sonnet-5-5": { in: 2, out: 10, cr: 0.1, cw: 2.5 },
  "claude-fable-5-2": { in: 8, out: 40, cr: 0.2, cw: 10 },
  "claude-fable-5-1": { in: 10, out: 50, cr: 0.25, cw: 12.5 },
};
export const WEB_SEARCH_USD = 0.01;

// ───────────────────────── Текст: очищення й сегментація ─────────────────────────
export function cleanSource(raw: string): string {
  let t = raw.replace(/\r\n?/g, "\n").replace(/ /g, " ").replace(/\t/g, " ");
  const s = t.search(/\*\*\*\s*START OF (THE|THIS) PROJECT GUTENBERG[^\n]*\n/i);
  if (s >= 0) t = t.slice(t.indexOf("\n", s) + 1);
  const e = t.search(/\*\*\*\s*END OF (THE|THIS) PROJECT GUTENBERG/i);
  if (e >= 0) t = t.slice(0, e);
  // перенос слова наприкінці рядка: якщо десь у тексті є форма з дефісом — дефіс справжній
  const low = t.toLowerCase();
  t = t.replace(/(\w+)-\n(\w+)/g, (_m, x, y) => low.includes(`${x}-${y} `.toLowerCase()) ? `${x}-${y}` : x + y);
  const hasBlank = /\n[ ]*\n/.test(t);
  let paras: string[];
  if (hasBlank) paras = t.split(/\n[ ]*\n+/).map((p) => p.replace(/\s*\n\s*/g, " "));
  else paras = t.split("\n");
  paras = paras.map((p) => p.replace(/[ ]{2,}/g, " ").trim()).filter((p) => p && !/^\d{1,4}$/.test(p));
  return joinBroken(paras).join("\n\n");
}
// речення, розірване межею сторінки або колонки: абзац обривається без кінцевого знака, а наступний починається з малої літери
export function joinBroken(paras: string[]): string[] {
  const out: string[] = [];
  for (const p of paras) {
    const prev = out[out.length - 1];
    if (prev && prev.length > 40 && !/[.!?…:;—–"”’')\]*]$/.test(prev) && /^[a-z(,;]/.test(p)) out[out.length - 1] = prev + " " + p;
    else out.push(p);
  }
  return out;
}
export const words = (s: string) => (s.match(/\S+/g) || []).length;

export function segment(text: string, target = 700): { src: string[] }[] {
  const paras: string[] = [];
  for (const p of text.split(/\n\n+/)) {
    if (words(p) <= 900) { paras.push(p); continue; }
    // дуже довгий абзац ділимо по реченнях
    const sents = p.match(/[^.!?…]+[.!?…]+["'”’»)]*\s*|[^.!?…]+$/g) || [p];
    let cur = "";
    for (const s of sents) {
      if (cur && words(cur) + words(s) > 600) { paras.push(cur.trim()); cur = ""; }
      cur += s;
    }
    if (cur.trim()) paras.push(cur.trim());
  }
  const segs: { src: string[] }[] = [];
  let cur: string[] = [], n = 0;
  for (const p of paras) {
    const w = words(p);
    if (cur.length && n + w > target) { segs.push({ src: cur }); cur = []; n = 0; }
    cur.push(p); n += w;
  }
  if (cur.length) segs.push({ src: cur });
  return segs;
}

// ───────────────────────── Промпти ─────────────────────────
export const TRANSLATOR_CORE = `Ти — майстер художнього перекладу з англійської на українську рівня найкращих українських перекладачів (Микола Лукаш, Ростислав Доценко, Олександр Терех, Віктор Морозов). Твій переклад має читатися як оригінальна українська проза, написана цим самим автором українською, — з тим самим голосом, ритмом, настроєм, іронією й образністю. Ти перекладаєш думку, образ, тон і ефект на читача, а не слова.

ОБОВ'ЯЗКОВІ НОРМИ УКРАЇНСЬКОЇ МОВИ (Український правопис 2019 року, сучасна літературна норма):
• Діалоги: кожна репліка з нового абзацу, починається з тире «— ». Слова автора після репліки: «— Ходімо, — сказав він.»; перед реплікою: «Він сказав: — Ходімо.» Англійські лапки в діалогах не зберігаються. Цитати й назви — лапки «ялинки», вкладені — „лапки“.
• Власні імена: передавай фонетично за правописом 2019 і усталеною традицією (h → г: Генрі, Гаррі; g → ґ лише якщо так затверджено в паспорті; th → т; w → в/у за традицією). Строго дотримуйся форм із перекладацького паспорта тексту — це затверджений глосарій.
• Тире — довге (—), дефіс лише в складних словах; три крапки — «…».
• Звертання в кличному відмінку, коли це природно (пане Джонсе, місіс Сміт — незмінні іменники не відмінюються).

АНТИКАЛЬКОВІ ПРАВИЛА (порушення = помилка):
• «бути», а не «являтися/являється»; «протягом», а не «на протязі»; «брати участь», а не «приймати участь»; «вживати заходів», а не «приймати міри»; «збігатися», а не «співпадати»; «наступний», а не «слідуючий»; «щодо», а не «на рахунок»; «правильно», а не «вірно» (якщо не про вірність); «брати до уваги», а не «приймати до уваги»; «у разі», а не «в випадку»; «завдяки» лише про позитивне.
• Не зловживай пасивом і безособовими формами на -но/-то, де українською природніший актив.
• Віддієслівні іменники («здійснення», «проведення») заміняй дієсловами.
• Не перекладай присвійні займенники механічно (he put his hand in his pocket → він сунув руку в кишеню).
• Порядок слів — український: нове (рема) ближче до кінця, без англійської жорсткої схеми підмет–присудок–додаток.
• Не нагромаджуй «який/яка/яке»: використовуй дієприслівникові звороти, окремі речення, сурядність.
• Ремарки said/asked/replied передавай природно й різноманітно, але без надмірних прикрас; там, де українською ремарка зайва, — опускай.
• Артиклі передавай лише коли вони несуть зміст («якийсь», «той самий»).
• Не русифікуй і не суржикуй. Мовні особливості персонажів (просторіччя, жаргон, діалект) передавай засобами української: розмовною лексикою, синтаксисом, фразеологією, а не штучним «суржиком» чи русизмами, — хіба що паспорт прямо вимагає інакше.
• Епохальні одиниці (фунт, миля, ярд, шилінг, долар, цент) не конвертуй.

• Апостроф — ’ (не '). Якщо цитата чи промова в лапках тягнеться на кілька абзаців, українською лапка « ставиться лише на самому початку, а » — наприкінці; англійська традиція відкривати лапки в кожному абзаці не зберігається.

ЛОГІКА СЦЕНИ Й РЕГІСТР:
• Перш ніж перекладати, уяви сцену: хто діє, хто на кого дивиться, хто де стоїть чи сидить, кому що належить, до кого відносяться «його/її/цей». Переклад не має створювати двозначностей чи суперечностей, яких немає в оригіналі.
• Кожен фрагмент говорить своєю мовою (побутовою, ліричною, офіційною, науковою, релігійною тощо). Відтвори саме той регістр, який описано в паспорті та картці розділу, тими зворотами, якими так справді говорять чи пишуть українською.
• Словесні переклички (однокореневі слова, повтори, протиставлення, повторювані формули), на яких тримається думка чи жарт, мають бути відчутні й українською.

ВІРНІСТЬ:
• Нічого не пропускай і не додавай від себе. Не пояснюй реалії у тексті вставками, якщо паспорт не каже інакше; сумнівні рішення фіксуються окремо, не в тексті.
• Зберігай абзацну структуру: стільки ж абзаців, у тому ж порядку.
• Метафори, порівняння, ідіоми, гру слів, алюзії перекладай за стратегіями з паспорта: збереження образу, якщо він зрозумілий і живий українською; заміна українським образом із тим самим ефектом; перефразування; компенсація в сусідньому місці. Не перетворюй живі образи на канцелярську прозу.
• Маркери авторських приміток виду [1], [2] залишай на тому самому місці.
• Іронію, гумор, пафос, ритм речень і довжину періодів відтворюй так, як описано в паспорті ідіостилю.`;

export const ANALYSIS_PARTS = [
  {
    key: "style",
    title: "Частина 1. Текст, автор, ідіостиль і настрій",
    task: `Склади ПЕРШУ частину «Перекладацького паспорта тексту» українською мовою. Розділи (markdown, заголовки ##):

## 1. Загальна характеристика
Автор, рік/епоха написання (якщо відомо), жанр і піджанр, обсяг, тип оповідача (1-ша/3-тя особа, всезнаючий/обмежений, ненадійний), фокалізація, час і місце дії, адресат (для кого писав автор).

## 2. Сюжет, теми, підтекст
Стислий зміст (5–8 речень), головні теми, ідея, підтекст, фінал і його ефект (наприклад, несподівана розв'язка), що читач має відчути.

## 3. Настрій і тональність
Домінантний настрій і як він змінюється по ходу тексту (по епізодах). Співвідношення гумору, іронії, сентиментальності, драматизму.

## 4. Ідіостиль автора (найважливіше — з цитатами-доказами з оригіналу)
- Синтаксис: середня довжина речень, періоди, підрядність, вставні конструкції, паралелізми, ритм, інверсії.
- Лексика: регістр (книжний/розмовний), латинізми, архаїзми, жаргон, «високий стиль» в іронічній функції, неологізми, перифрази.
- Як автор передає думки й почуття: прямий коментар оповідача, невласне пряма мова, деталь-символ, недомовленість, звертання до читача.
- Механізми гумору та іронії (зіткнення регістрів, гіпербола, літота, бурлеск, ерудовані алюзії тощо).
- Образність загалом: які типи метафор і порівнянь переважають, звідки беруться образи.
- Діалоги: як побудовані, чим відрізняються від авторської мови.

## 5. Відтворення ідіостилю українською
Для кожної ключової риси з розділу 4 — як саме відтворити її українською (конкретні мовні засоби, приклади можливих рішень). Українські стилістичні орієнтири (з яким регістром української прози співвідноситься текст).

Пиши конкретно, без води; кожне твердження про стиль підкріплюй короткою цитатою з оригіналу. Обсяг: 900–1400 слів.`,
  },
  {
    key: "realia",
    title: "Частина 2. Персонажі, імена, реалії та історичний контекст",
    task: `Склади ДРУГУ частину «Перекладацького паспорта тексту» українською мовою. Перша частина паспорта наведена нижче — не повторюй її. Розділи (markdown, заголовки ##):

## 6. Персонажі та їхнє мовлення
Для кожного персонажа з репліками: хто він (соціальний статус, вік, походження), особливості мовлення (регістр, сленг, діалект, помилки, улюблені звороти, мовний портрет) і як це передати українською (конкретні засоби), форма звертання між персонажами (ти/ви).

## 7. Імена та власні назви (затверджуваний глосарій)
Таблиця: | Оригінал | Українською | Пояснення (правопис 2019 / усталена традиція / промовисте ім'я — як обіграти) |. Включи всіх персонажів, топоніми, назви закладів, газет, брендів, вулиць. Якщо існує усталений український варіант (наприклад, О. Генрі, Нью-Йорк, Бродвей) — використовуй його.

## 8. Реалії та історико-культурний контекст
Для кожної реалії (побут, гроші й ціни, одяг, їжа, транспорт, установи, професії, спорт, ігри, мода, політичні й історичні події, соціальні типи, мовні реалії епохи): | Оригінал | Що це насправді (факти: епоха, місце, значення, вартість) | Рекомендований переклад | Стратегія (транскрипція, калька, описовий переклад, генералізація, конкретизація, функціональний відповідник, опущення) |. Перевір факти${"{{WEB}}"}. Окремо поясни, що сучасний читач може не зрозуміти і як це компенсувати без приміток (а примітки — лише якщо без них зміст втрачається).

## 9. Термінологія
Спеціальна лексика (морська, спортивна, юридична, медична, картярська тощо) з точними українськими відповідниками.

Обсяг: 700–1400 слів. Будь точним у фактах; якщо не впевнений — так і напиши.`,
  },
  {
    key: "imagery",
    title: "Частина 3. Образність, ідіоми, алюзії та стратегія перекладу",
    task: `Склади ТРЕТЮ, завершальну частину «Перекладацького паспорта тексту» українською мовою. Попередні частини наведені нижче — не повторюй їх. Розділи (markdown, заголовки ##):

## 10. Метафори, порівняння, ідіоми, гра слів, алюзії
Таблиця для кожного значущого випадку (до 40 найважливіших; вибирай найскладніші для перекладу): | № | Оригінал (цитата) | Тип (метафора/порівняння/ідіома/гра слів/алюзія/фразеологізм/епітет) | Значення і функція в тексті | Стратегія (збереження образу / заміна українським образом / перефразування / компенсація) | Варіант перекладу |. Для алюзій (Біблія, Шекспір, античність, тогочасна культура) — вкажи джерело і чи є усталений український відповідник.

## 11. Стратегія перекладу цього тексту
10–15 конкретних обов'язкових правил саме для цього тексту (наприклад: «довгі іронічно-високопарні періоди оповідача зберігати, не дробити»; «просторіччя Джима передавати розмовною лексикою, але без суржику»; «сленгові слівця 1900-х — нейтрально-розмовними відповідниками, не сучасним сленгом»).

## 12. Пастки перекладу
Хибні друзі перекладача, двозначності, місця, де легко спотворити сенс, застарілі значення слів (що слово означало в епоху автора), граматичні пастки. Для кожної — правильне рішення.

Обсяг: 900–1500 слів.`,
  },
];

export const ANALYST_SYSTEM = `Ти — літературознавець-германіст і провідний перекладознавець, який готує перекладацький передпроєктний аналіз художнього тексту (англійська → українська). Ти уважно читаєш УВЕСЬ текст від початку до кінця, перш ніж робити висновки. Твій аналіз буде єдиною опорою для перекладача, тому він має бути точним, конкретним, з цитатами з оригіналу, без загальних фраз. Відповідай лише українською (цитати з оригіналу — англійською).`;

export function sourceBlock(p: any) {
  const meta = [p.title && `Назва: ${p.title}`, p.author && `Автор: ${p.author}`, p.notes_for_ai && `Примітки замовника: ${p.notes_for_ai}`]
    .filter(Boolean).join("\n");
  return `${meta}\n\n<original_text>\n${p.source}\n</original_text>`;
}

// ───────────────────────── Anthropic (streaming) ─────────────────────────
export type Usage = { input: number; output: number; cache_read: number; cache_write: number; searches: number };

export type Opts = { model: string; effort: string; system: any[]; user: string; maxTokens: number; webSearch?: boolean; onText?: (full: string) => void };
export function buildBody(o: Opts) {
  const body: any = {
    model: o.model, max_tokens: o.maxTokens, thinking: { type: "adaptive" }, output_config: { effort: o.effort },
    system: o.system, messages: [{ role: "user", content: o.user }],
  };
  if (o.webSearch) body.tools = [{ type: "web_search_20250305", name: "web_search", max_uses: 6 }];
  return body;
}
// ── брак коштів: окремий стан, а не «помилка» ──
export class CreditError extends Error { limit = false; constructor(m: string) { super(m); this.limit = /usage limit|spend limit/i.test(m) && !/credit balance/i.test(m); } }
export const isCreditError = (s: string) => /credit balance|purchase credits|billing_error|insufficient (credit|fund)|reached your specified (API )?usage limit|spend limit/i.test(s);
export const creditMessage = (e: CreditError) => e.limit
  ? "Досягнуто ліміту витрат, який ти сам виставив у Claude Console. Підніми ліміт (Settings → Limits) і натисни «Продовжити» — робота піде з цього самого місця."
  : "Бракує коштів на рахунку Anthropic. Поповни баланс і натисни «Продовжити» — робота піде з цього самого місця, нічого не втрачено.";

// ── пакетна обробка (−50%) ──
const AH = () => ({ "x-api-key": ANTHROPIC_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" });
export async function submitBatch(reqs: { id: string; opts: Opts }[]): Promise<string> {
  const r = await fetch("https://api.anthropic.com/v1/messages/batches", { method: "POST", headers: AH(), body: JSON.stringify({ requests: reqs.map((q) => ({ custom_id: q.id, params: buildBody(q.opts) })) }) });
  const t = await r.text();
  if (!r.ok) { if (isCreditError(t)) throw new CreditError(t); throw new Error(`Anthropic ${r.status}: ${t.slice(0, 500)}`); }
  return JSON.parse(t).id;
}
export type BatchRes = { ok: boolean; text: string; usage: Usage; error?: string };
export async function pollBatch(id: string): Promise<{ done: false; counts: any } | { done: true; res: Record<string, BatchRes> }> {
  const r = await fetch(`https://api.anthropic.com/v1/messages/batches/${id}`, { headers: AH() });
  if (!r.ok) throw new Error(`Anthropic batch ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const b = await r.json();
  if (b.processing_status !== "ended") return { done: false, counts: b.request_counts || {} };
  const res: Record<string, BatchRes> = {};
  const rr = await fetch(b.results_url, { headers: AH() });
  if (!rr.ok) throw new Error(`Anthropic batch results ${rr.status}`);
  for (const line of (await rr.text()).split("\n")) {
    if (!line.trim()) continue;
    const o = JSON.parse(line), m = o.result?.message, u = m?.usage || {};
    const okk = o.result?.type === "succeeded" && m?.stop_reason !== "refusal";
    res[o.custom_id] = {
      ok: okk, text: (m?.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join(""),
      usage: { input: u.input_tokens || 0, output: u.output_tokens || 0, cache_read: u.cache_read_input_tokens || 0, cache_write: u.cache_creation_input_tokens || 0, searches: 0 },
      error: okk ? undefined : JSON.stringify(o.result?.error || o.result?.type || "").slice(0, 300),
    };
  }
  return { done: true, res };
}

export async function callClaude(opts: {
  model: string; effort: string; system: any[]; user: string; maxTokens: number; webSearch?: boolean;
  onText?: (full: string) => void;
}): Promise<{ text: string; usage: Usage; stop: string }> {
  const body: any = { ...buildBody(opts), stream: true };

  let res: Response | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": ANTHROPIC_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) break;
    const errText = await res.text();
    if ([429, 500, 502, 503, 529].includes(res.status) && attempt < 3) {
      await new Promise((r) => setTimeout(r, [4000, 12000, 25000][attempt]));
      continue;
    }
    if (isCreditError(errText)) throw new CreditError(errText);
    throw new Error(`Anthropic ${res.status}: ${errText.slice(0, 500)}`);
  }
  const usage: Usage = { input: 0, output: 0, cache_read: 0, cache_write: 0, searches: 0 };
  let text = "", stop = "", buf = "", lastEmit = 0;
  const reader = res!.body!.pipeThrough(new TextDecoderStream()).getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
      const line = chunk.split("\n").find((l) => l.startsWith("data:"));
      if (!line) continue;
      let ev: any; try { ev = JSON.parse(line.slice(5)); } catch { continue; }
      if (ev.type === "message_start") {
        const u = ev.message?.usage || {};
        usage.input = u.input_tokens || 0; usage.cache_read = u.cache_read_input_tokens || 0;
        usage.cache_write = u.cache_creation_input_tokens || 0;
      } else if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta") {
        text += ev.delta.text;
        if (opts.onText && Date.now() - lastEmit > 2500) { lastEmit = Date.now(); opts.onText(text); }
      } else if (ev.type === "content_block_start" && ev.content_block?.type === "server_tool_use") {
        usage.searches++;
      } else if (ev.type === "message_delta") {
        if (ev.usage?.output_tokens) usage.output = ev.usage.output_tokens;
        if (ev.usage?.input_tokens) usage.input = ev.usage.input_tokens;
        if (ev.usage?.cache_read_input_tokens != null) usage.cache_read = ev.usage.cache_read_input_tokens;
        if (ev.usage?.cache_creation_input_tokens != null) usage.cache_write = ev.usage.cache_creation_input_tokens;
        if (ev.delta?.stop_reason) stop = ev.delta.stop_reason;
      } else if (ev.type === "error") {
        const et = JSON.stringify(ev.error);
        if (isCreditError(et)) throw new CreditError(et);
        throw new Error(`Anthropic stream error: ${et.slice(0, 400)}`);
      }
    }
  }
  if (stop === "refusal") throw new Error("Модель відмовилася обробляти цей фрагмент (спрацював фільтр безпеки). Спробуй іншу модель або переклади його вручну.");
  return { text, usage, stop };
}

export function costOf(model: string, u: Usage) {
  const p = PRICES[model] || PRICES["claude-opus-5-5"];
  return (u.input * p.in + u.output * p.out + u.cache_read * p.cr + u.cache_write * p.cw) / 1e6 + u.searches * WEB_SEARCH_USD;
}

// ───────────────────────── Розбір відповідей ─────────────────────────
export function between(s: string, tag: string): string | null {
  const a = s.indexOf(`<${tag}>`), b = s.lastIndexOf(`</${tag}>`);
  if (a < 0) return null;
  return s.slice(a + tag.length + 2, b > a ? b : undefined).trim();
}
export function parseParas(block: string, n: number): string[] | null {
  const out: string[] = Array(n).fill("");
  const re = /\[\[(\d+)\]\]\s*([\s\S]*?)(?=\n?\s*\[\[\d+\]\]|$)/g;
  let m, found = 0;
  while ((m = re.exec(block))) {
    const k = +m[1] - 1;
    if (k >= 0 && k < n) { out[k] = (out[k] ? out[k] + "\n" : "") + m[2].trim(); found++; }
  }
  if (!found) return null;
  return out;
}
export function parseNotes(s: string | null): any[] {
  if (!s) return [];
  const t = s.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  try { const v = JSON.parse(t); return Array.isArray(v) ? v : []; } catch { /* */ }
  const a = t.indexOf("["), b = t.lastIndexOf("]");
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch { /* */ } }
  return [];
}
export const numbered = (arr: string[]) => arr.map((p, i) => `[[${i + 1}]] ${p}`).join("\n\n");

// ───────────────────────── Кроки пайплайна ─────────────────────────
export async function patch(id: string, fields: Record<string, unknown>) {
  const { error } = await db.from("lt_projects").update({ ...fields, updated_at: new Date().toISOString() }).eq("id", id);
  if (error) throw new Error("DB: " + error.message);
}
export async function addCost(p: any, model: string, u: Usage, label: string, ms: number, half = false) {
  const c = costOf(model, u) * (half ? 0.5 : 1);
  await db.from("lt_ledger").insert({ ref: p.id, step: label, model, usd: +c.toFixed(5) });
  const t = p.tokens || {};
  const tokens = {
    input: (t.input || 0) + u.input, output: (t.output || 0) + u.output,
    cache_read: (t.cache_read || 0) + u.cache_read, cache_write: (t.cache_write || 0) + u.cache_write,
    searches: (t.searches || 0) + u.searches,
  };
  const log = [...(p.log || []), { at: new Date().toISOString(), step: label, model, half: half || undefined, usd: +c.toFixed(4), sec: Math.round(ms / 1000), ...u }].slice(-300);
  p.cost_usd = +(Number(p.cost_usd || 0) + c).toFixed(4); p.tokens = tokens; p.log = log;
  return { cost_usd: p.cost_usd, tokens, log };
}

export function effortFor(p: any, base: string) {
  // після двох обірваних спроб того самого кроку — знижуємо effort, щоб вкластися в ліміт часу
  const a = p.cur?.attempts || 0;
  if (a >= 3) return "low";
  if (a >= 2) return base === "max" || base === "xhigh" || base === "high" ? "medium" : "low";
  return base;
}


// ───────────────────────── Рахунок Anthropic: розрахунковий залишок ─────────────────────────
// Anthropic не віддає баланс через API, тому рахуємо від суми, яку вписав користувач: сума − витрати цього перекладача й планера.
export async function creditInfo(): Promise<{ left: number | null; at: string | null; spent: number }> {
  const { data } = await db.from("lt_config").select("value").eq("key", "balance").maybeSingle();
  let b: any = null; try { b = JSON.parse(data?.value || "null"); } catch { /* */ }
  if (!b || b.usd == null) return { left: null, at: null, spent: 0 };
  const { data: s } = await db.rpc("lt_spent_since", { p_at: b.at });
  const spent = Number(s || 0);
  return { left: +(Number(b.usd) - spent).toFixed(2), at: b.at, spent: +spent.toFixed(2) };
}
export async function setBalance(usd: number) {
  await db.from("lt_config").upsert({ key: "balance", value: JSON.stringify({ usd: +usd.toFixed(2), at: new Date().toISOString() }) }, { onConflict: "key" });
}
// $ на 1000 слів оригіналу за цінами Opus; калібровано на розділі XI «Erewhon» (28.12.2026) з поправкою на редактуру правками
export const RATE = { translate: 0.2, review: 0.19, polish: 0.07, learn: 0.02 };
export function chapterEstimate(w: number, model: string, batch: boolean) {
  const k = (PRICES[model] || PRICES["claude-opus-5-5"]).out / 20;
  return (w / 1000) * k * (RATE.translate + (RATE.review + RATE.polish) * (batch ? 0.5 : 1) + RATE.learn);
}

// ───────────────────────── Перевірки й типографіка кодом (без токенів) ─────────────────────────
const CYR = "А-Яа-яЇїІіЄєҐґ";
export function typo(t: string): string {
  let s = String(t || "")
    .replace(new RegExp(`([${CYR}])['`+"\\u0060"+`ʼ‘’´](?=[${CYR}])`, "g"), "$1’")
    .replace(/\.\.\./g, "…")
    .replace(/(^|\n)[-–] ?(?=\S)/g, "$1— ")
    .replace(/([^\d\s]) [-–] (?=\S)/g, "$1 — ");
  if (new RegExp(`[${CYR}]`).test(s)) {
    s = s.replace(/(^|[\s(«„—])"(?=\S)/g, "$1«").replace(/"/g, "»");
    if (!s.includes("„")) s = s.replace(/“/g, "«").replace(/”/g, "»");
  }
  return s.replace(/[ ]{2,}/g, " ").trim();
}
// багатоабзацна цитата: в оригіналі “ відкривається в кожному абзаці, українською — лише в першому
export function fixRunningQuotes(src: string[], uk: string[]): string[] {
  const cnt = (s: string, c: string) => s.split(c).length - 1;
  const out = [...uk];
  for (let i = 1; i < src.length; i++) {
    const open = cnt(src[i - 1], "“") > cnt(src[i - 1], "”");
    if (open && /^“/.test(src[i]) && /^«/.test(out[i] || "") && !/»[.!?…,;]*$/.test(out[i - 1] || "")) out[i] = out[i].replace(/^«\s*/, "");
  }
  return out;
}
const stem1 = (w: string) => { const t = w.toLowerCase().replace(/[’']/g, "’"); return t.length > 6 ? t.slice(0, -3) : t.length > 4 ? t.slice(0, -2) : t.length > 3 ? t.slice(0, -1) : t; };
export function hasUk(text: string, uk: string): boolean {
  const hay = text.toLowerCase().replace(/[']/g, "’");
  const ws = (uk.match(/[\p{L}’'-]+/gu) || []).filter((w) => w.length > 2);
  return !ws.length || ws.every((w) => hay.includes(stem1(w)));
}
export function termRe(src: string, type = "term") {
  const e = src.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+").replace(/['’]/g, "['’]");
  return new RegExp(`(?<![A-Za-z])${e}(?:['’]s|s|es)?(?![A-Za-z])`, ["name", "place"].includes(type) ? "g" : "gi");
}
export const chosenUk = (t: any): string[] => (t.chosen || []).map((c: any) => c.uk).filter(Boolean);
export function qa(src: string[], uk: string[], terms: any[] = []): { p: number; kind: string; text: string }[] {
  const out: { p: number; kind: string; text: string }[] = [];
  const all = uk.join(" ");
  src.forEach((s, k) => {
    const u = stripFn(uk[k] || ""), p = k + 1;
    if (!u.trim()) { out.push({ p, kind: "пропуск", text: "абзац не перекладено" }); return; }
    if (s.length > 200) { const r = u.length / s.length; if (r < 0.6) out.push({ p, kind: "обсяг", text: `переклад підозріло короткий (${Math.round(r * 100)}% від оригіналу): перевір, чи нічого не випало` }); else if (r > 1.6) out.push({ p, kind: "обсяг", text: `переклад підозріло довгий (${Math.round(r * 100)}% від оригіналу)` }); }
    const digits = u.replace(/(\d)[\s.,\u00a0](?=\d)/g, "$1");
    for (const n of s.replace(/\[\d+\]/g, "").match(/\d[\d,.]*\d|\d/g) || []) if (!digits.includes(n.replace(/[.,]/g, ""))) out.push({ p, kind: "число", text: `в оригіналі ${n}, у перекладі цифрами немає` });
    for (const m of s.match(/(?<!\[)\[\d+\]/g) || []) if (!u.includes(m)) out.push({ p, kind: "примітка", text: `загублено маркер авторської примітки ${m}` });
    const ru = u.match(/[\p{L}]*[ыэъё][\p{L}]*/giu); if (ru) out.push({ p, kind: "мова", text: `російські літери: ${[...new Set(ru)].slice(0, 3).join(", ")}` });
    const dbl = u.match(new RegExp(`(?<![${CYR}’])([${CYR}’]{3,}) \\1(?![${CYR}’])`, "i")); if (dbl) out.push({ p, kind: "повтор", text: `подвоєне слово «${dbl[1]}»` });
    for (const t of terms) {
      const c = chosenUk(t); if (!c.length) continue;
      if (termRe(t.src, t.type).test(s) && !c.some((x) => hasUk(u, x)) && !c.some((x) => hasUk(all, x))) out.push({ p, kind: "глосарій", text: `«${t.src}» затверджено як «${c.join(" / ")}», а в перекладі цього немає` });
    }
  });
  return out;
}
export const stripFn = (t: string) => t.replace(/\[\^\d+\]/g, "");
export const curText = (s: any): string[] => s.user || s.final || s.draft || [];
export async function saveVersion(p: any, label: string) {
  if (!(p.segments || []).some((s: any) => s.final || s.user)) return;
  await db.from("lt_versions").insert({ project_id: p.id, label, segments: p.segments });
  const { data } = await db.from("lt_versions").select("id").eq("project_id", p.id).order("at", { ascending: false }).limit(60);
  const old = (data || []).slice(15).map((x: any) => x.id);
  if (old.length) await db.from("lt_versions").delete().in("id", old);
}
