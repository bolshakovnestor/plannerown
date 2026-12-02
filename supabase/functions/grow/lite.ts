// Легкі спільні помічники для функції «grow» (без важких залежностей основного api).
import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2.45.4";

export const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
export const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

export const admin = () =>
  createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

export async function userFromReq(db: SupabaseClient, req: Request) {
  const token = (req.headers.get("Authorization") || "").replace("Bearer ", "");
  if (!token) return null;
  const { data } = await db.auth.getUser(token);
  return data.user;
}

export async function cfg(db: SupabaseClient, key: string) {
  const { data } = await db.from("app_config").select("value").eq("key", key).maybeSingle();
  return data?.value as string | undefined;
}

export const TZ = "Europe/Kyiv";
export function localNow() {
  const s = new Date().toLocaleString("sv-SE", { timeZone: TZ });
  return { date: s.slice(0, 10), time: s.slice(11, 16), dow: new Date(s.replace(" ", "T")).getDay(), iso: s };
}
export function logicalDay() {
  const now = localNow();
  if (now.time < "05:00") {
    const d = new Date(now.date + "T12:00:00"); d.setDate(d.getDate() - 1);
    return d.toISOString().slice(0, 10);
  }
  return now.date;
}

export const MODEL_FAST = "claude-haiku-5-5";
export const MODEL_DEEP = "claude-sonnet-5-5";
const PRICES: Record<string, [number, number]> = { "claude-haiku-5-5": [0.1, 0.5], "claude-sonnet-5-5": [2, 10] };

export async function monthSpendUSD(db: SupabaseClient, uid: string) {
  const start = localNow().date.slice(0, 7) + "-01";
  const { data } = await db.from("ai_usage").select("cost_usd").eq("user_id", uid).gte("created_at", start);
  return (data || []).reduce((s, r) => s + Number(r.cost_usd), 0);
}

export async function claude(db: SupabaseClient, uid: string, body: Record<string, unknown>) {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) throw new Error("Немає ANTHROPIC_API_KEY у секретах Supabase");
  if (!body.thinking) body.thinking = String(body.model).includes("haiku") ? { type: "disabled" } : { type: "between_tools" };
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const out = await res.json();
  if (!res.ok) throw new Error(`Claude API: ${out?.error?.message || res.status}`);
  const [pi, po] = PRICES[body.model as string] || [2, 10];
  const u = out.usage || {};
  const inTok = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) * 1.25 + (u.cache_read_input_tokens || 0) * 0.1;
  await db.from("ai_usage").insert({
    user_id: uid, model: body.model, input_tokens: u.input_tokens || 0, output_tokens: u.output_tokens || 0,
    cost_usd: (inTok * pi + (u.output_tokens || 0) * po) / 1e6,
  });
  return out;
}

// ---------- Telegram ----------
export async function tg(method: string, body: Record<string, unknown>) {
  const t = Deno.env.get("PLANNER_BOT_TOKEN");
  if (!t) return null;
  const r = await fetch(`https://api.telegram.org/bot${t}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) console.log("tg error", method, JSON.stringify(j).slice(0, 300));
  return j;
}
export type Btn = { text: string; callback_data: string };
export const kb = (rows: Btn[][]) => ({ inline_keyboard: rows });
export const b = (text: string, data: string): Btn => ({ text, callback_data: data.slice(0, 64) });
export const esc = (s: string) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const mdToHtml = (s: string) => esc(s)
  .replace(/^#{1,3} (.+)$/gm, "<b>$1</b>")
  .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
  .replace(/(^|\s)\*(\S.+?)\*(?=\s|$)/g, "$1<i>$2</i>")
  .replace(/^[-*] /gm, "• ");
export async function send(chat: number, text: string, extra: Record<string, unknown> = {}) {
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
