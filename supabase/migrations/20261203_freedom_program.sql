-- Програма вільної людини: щоденні бали, треки навчання, уроки Claude, PHQ-9, китайські картки, тижневі огляди
create table if not exists public.fp_days (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  day date not null,
  sleep_ok boolean, move boolean, program boolean, fun_ok boolean,
  bed_time text, note text,
  updated_at timestamptz not null default now(),
  primary key (user_id, day)
);

create table if not exists public.fp_items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  track text not null,            -- core | quant | nego | product | chinese
  kind text not null default 'book', -- book | course | exam | practice
  title text not null, author text, url text, notes text,
  phase int not null default 1,
  status text not null default 'todo' check (status in ('todo','doing','done')),
  progress int not null default 0 check (progress between 0 and 100),
  sort int not null default 0,
  done_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.fp_lessons (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  track text not null, topic text,
  content text, exercise text, user_answer text, feedback text,
  status text not null default 'new' check (status in ('new','answered','checked')),
  created_at timestamptz not null default now()
);

create table if not exists public.fp_checks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  kind text not null default 'phq9',
  score int not null,
  taken_on date not null default current_date,
  note text,
  created_at timestamptz not null default now()
);

create table if not exists public.fp_cards (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  front text not null, pinyin text, back text not null, tag text,
  box int not null default 0,
  due date not null default current_date,
  created_at timestamptz not null default now()
);

create table if not exists public.fp_weekly (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  week_start date not null,
  score int, text text,
  created_at timestamptz not null default now(),
  unique (user_id, week_start)
);

do $$ declare t text; begin
  foreach t in array array['fp_days','fp_items','fp_lessons','fp_checks','fp_cards','fp_weekly'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists own_rows on public.%I', t);
    execute format('create policy own_rows on public.%I for all using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id)', t);
  end loop;
end $$;

create index if not exists fp_items_user_track on public.fp_items (user_id, track, sort);
create index if not exists fp_lessons_user on public.fp_lessons (user_id, created_at desc);
create index if not exists fp_cards_due on public.fp_cards (user_id, due);

alter table public.params
  add column if not exists fp_start date default '2026-12-04',
  add column if not exists fp_checkin_time text default '23:50',
  add column if not exists last_fp_prompt date,
  add column if not exists last_fp_sleep date,
  add column if not exists last_fp_weekly date;

-- Щоденник опрацювання книжок/курсів (чат із Claude) + конспект
create table if not exists public.fp_study (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  item_id uuid not null references public.fp_items on delete cascade,
  role text not null check (role in ('user','assistant')),
  content text not null,
  day date not null default current_date,
  created_at timestamptz not null default now()
);
alter table public.fp_study enable row level security;
drop policy if exists own_rows on public.fp_study;
create policy own_rows on public.fp_study for all using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create index if not exists fp_study_item on public.fp_study (item_id, created_at);
alter table public.fp_items add column if not exists summary text, add column if not exists summary_at timestamptz;

-- Прогрес аудіокниги в хвилинах
alter table public.fp_items add column if not exists total_min int, add column if not exists done_min int not null default 0;
