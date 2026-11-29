// Для Claude: зміна з чату → SQL для Supabase (nestor-planner).
// Використання: node tools/zmina-row.mjs shift.json [--cash]
//   shift.json — об'єкт зміни у форматі «Зміни» (date, start, end, breaks, odoStart, odoEnd,
//   consumption, fuelType, station, fuelPrice, aggs[{name,earn,tips,bonus,cash,km,min,trips}], expenses, note).
//   --cash — також записати готівку як дохід «Уклон» у «Готівку» (як галочка в редакторі).
// Налаштування (резерв ТО, податок) читаються з params у самому SQL не можна — передай через env:
//   RESERVE=1.5 TAX=0 node tools/zmina-row.mjs shift.json --cash
import fs from 'fs';
import { toRow, uid } from '../web/src/lib/zmina.js';

const [file, flag] = process.argv.slice(2);
const s = JSON.parse(fs.readFileSync(file, 'utf8'));
s.id ||= uid();
const S = { reserve: +(process.env.RESERVE ?? 1.5), tax: +(process.env.TAX ?? 0) };
const r = toRow(s, S);
const q = (v) => (v == null ? 'null' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const cols = ['zmina_id', 'day', 'start_time', 'end_time', 'hours', 'km', 'empty_km', 'gross', 'net_fuel', 'fuel_cost', 'net', 'cash', 'rides', 'notes'];
const U = "(select user_id from params limit 1)";
const withCash = flag === '--cash' && r.cash > 0;
// tx вставляється першою: CTE в одному запиті не бачать рядків одна одної, тож tx_id ставимо одразу при вставці зміни
let sql = 'with ';
if (withCash) {
  sql += `tx as (insert into transactions (user_id,account_id,category_id,amount,occurred_at,description,source)
  select ${U},(select id from accounts where kind='cash' limit 1),(select id from categories where name='Уклон' limit 1),${r.cash},'${r.day}T21:00:00+02:00','Зміна Уклон (готівка)','ai' returning id),
acc as (update accounts set balance=balance+${r.cash} where kind='cash'),
`;
}
sql += `ins as (insert into uklon_shifts (user_id,${cols.join(',')},tx_id,detail) values (${U},${cols.map((c) => q(r[c])).join(',')},${withCash ? '(select id from tx)' : 'null'},${q(JSON.stringify(r.detail))}::jsonb) returning id)`;
sql += `\nselect (select id from ins) as shift_id;`;
if (s.fuelPrice) sql += `\ninsert into uklon_fuel_prices (user_id,station,fuel,day,price) values (${U},${q(s.station)},${q(s.fuelType)},'${r.day}',${+String(s.fuelPrice).replace(',', '.')}) on conflict (user_id,station,fuel,day) do update set price=excluded.price;`;
console.log(sql);
console.error(`net_fuel=${r.net_fuel} real=${r.net} hours=${r.hours} cash=${r.cash}`);
