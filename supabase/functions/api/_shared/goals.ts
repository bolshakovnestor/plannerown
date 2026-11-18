// План накопичень по цілях: скільки треба відкладати щомісяця і як розкласти конкретний дохід.
// Уся арифметика тут, Claude лише читає результат.

export type GoalRow = {
  id: string; name: string; target_amount: number; currency: string; saved_amount: number;
  deadline: string | null; priority: number; is_active: boolean;
};
export type Move = { goal_id: string; amount_uah: number; day: string };

export function rateOf(cur: string, p: any) {
  if (cur === "USD") return Number(p.usd_rate) || 42;
  if (cur === "EUR") return Number(p.eur_rate) || 48.5;
  return 1;
}

const r0 = (x: number) => Math.round(x);

export function goalPlan(goals: GoalRow[], p: any, moves: Move[], today: string) {
  const month = today.slice(0, 7);
  const t = new Date(today + "T12:00:00");
  const rows = goals.filter((g) => g.is_active).sort((a, b) => a.priority - b.priority).map((g) => {
    const rate = rateOf(g.currency, p);
    const target = Number(g.target_amount) * rate;
    const saved = Number(g.saved_amount) * rate;
    const remain = Math.max(0, target - saved);
    const dl = g.deadline ? new Date(g.deadline + "T12:00:00") : null;
    const days = dl ? Math.max(1, (dl.getTime() - t.getTime()) / 864e5) : 365;
    const months = Math.max(0.5, days / 30.44);
    const thisMonth = moves.filter((m) => m.goal_id === g.id && m.day.startsWith(month)).reduce((s, m) => s + Number(m.amount_uah), 0);
    // норма на місяць рахується від залишку на початок місяця, щоб внески цього місяця не «зсували» план
    const perMonth = Math.min(remain + thisMonth, (remain + thisMonth) / months);
    const dueMonth = Math.max(0, Math.min(remain, perMonth - thisMonth));
    return {
      id: g.id, name: g.name, currency: g.currency, rate, deadline: g.deadline,
      target: r0(target), saved: r0(saved), remain: r0(remain), pct: target ? Math.min(100, Math.round(saved / target * 100)) : 0,
      months: Math.round(months * 10) / 10, perMonth: r0(perMonth), perWeek: r0(perMonth / 4.35), thisMonth: r0(thisMonth), dueMonth: r0(dueMonth),
    };
  });
  const needMonth = rows.reduce((s, r) => s + r.perMonth, 0);
  return { rows, needMonth: r0(needMonth) };
}

/** Як розкласти дохід X: частка save_share іде на цілі, пропорційно до недобору цього місяця. */
export function allocate(plan: ReturnType<typeof goalPlan>, income: number, share: number) {
  const pool = Math.max(0, income * share);
  const due = plan.rows.filter((r) => r.dueMonth > 0);
  const totalDue = due.reduce((s, r) => s + r.dueMonth, 0);
  if (!pool || !totalDue) return { pool: r0(pool), parts: [] as { id: string; name: string; uah: number }[], rest: r0(pool) };
  const use = Math.min(pool, totalDue);
  const parts = due.map((r) => ({ id: r.id, name: r.name, uah: Math.round(use * r.dueMonth / totalDue / 10) * 10 })).filter((x) => x.uah > 0);
  return { pool: r0(pool), parts, rest: r0(pool - parts.reduce((s, x) => s + x.uah, 0)) };
}

const f = (n: number) => Math.round(n).toLocaleString("uk-UA").replace(/,/g, " ");

export function planText(plan: ReturnType<typeof goalPlan>, freeMonth?: number) {
  const L = plan.rows.map((r) =>
    `• ${r.name}: ${f(r.saved)} / ${f(r.target)} ₴ (${r.pct}%) · до ${r.deadline || "—"} · треба ${f(r.perMonth)} ₴/міс (≈${f(r.perWeek)}/тиж) · цього місяця відкладено ${f(r.thisMonth)}, лишилось ${f(r.dueMonth)}`);
  L.push(`Разом на цілі: ${f(plan.needMonth)} ₴/міс.`);
  if (freeMonth !== undefined) {
    const gap = plan.needMonth - freeMonth;
    L.push(gap > 0
      ? `⚠️ Прогноз вільних грошей ≈ ${f(freeMonth)} ₴/міс — бракує ${f(gap)} ₴/міс. Варіанти: більше змін Уклону, зрізати бюджет, зсунути дедлайн або зменшити ціль.`
      : `✓ Прогноз вільних грошей ≈ ${f(freeMonth)} ₴/міс — план реальний, запас ${f(-gap)} ₴/міс.`);
  }
  return L.join("\n");
}
