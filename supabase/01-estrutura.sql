-- =====================================================================
-- Cronômetro de Fala · estrutura do banco no Supabase
-- Cole este script inteiro no SQL Editor do projeto e clique em "Run".
-- Pode ser executado mais de uma vez sem perder dados.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Dados da ferramenta (consultores, reuniões, configurações)
--    Só organizadores com login leem e alteram.
-- ---------------------------------------------------------------------
create table if not exists public.docs (
  col        text        not null,
  id         text        not null,
  data       jsonb       not null,
  updated_at timestamptz not null default now(),
  primary key (col, id)
);
alter table public.docs enable row level security;

drop policy if exists "organizadores leem docs"     on public.docs;
drop policy if exists "organizadores gravam docs"   on public.docs;
create policy "organizadores leem docs"   on public.docs for select to authenticated using (true);
create policy "organizadores gravam docs" on public.docs for all    to authenticated using (true) with check (true);

-- ---------------------------------------------------------------------
-- 2. Sala da fila de fala: o que os participantes podem ver
--    (título, nomes e cores, quem fala, ordem da fila).
--    Só organizadores gravam. Participantes leem pela função room_state.
-- ---------------------------------------------------------------------
create table if not exists public.rooms (
  code         text        primary key,
  mid          text,
  title        text        not null default '',
  participants jsonb       not null default '[]'::jsonb,
  speaker      text,
  queue        jsonb       not null default '[]'::jsonb,
  updated_at   timestamptz not null default now()
);
alter table public.rooms enable row level security;

drop policy if exists "organizadores gerenciam salas" on public.rooms;
create policy "organizadores gerenciam salas" on public.rooms for all to authenticated using (true) with check (true);

-- ---------------------------------------------------------------------
-- 3. Mãos levantadas: uma linha por aparelho de participante.
--    Participantes gravam só pela função set_hand.
-- ---------------------------------------------------------------------
create table if not exists public.hands (
  room       text        not null references public.rooms(code) on delete cascade,
  client_id  uuid        not null,
  pid        text,
  mid        text,
  raised     boolean     not null default false,
  raised_at  timestamptz,
  updated_at timestamptz not null default now(),
  primary key (room, client_id)
);
alter table public.hands enable row level security;

drop policy if exists "organizadores gerenciam maos" on public.hands;
create policy "organizadores gerenciam maos" on public.hands for all to authenticated using (true) with check (true);

-- Participantes sem login não acessam nenhuma tabela diretamente.
revoke all on public.docs, public.rooms, public.hands from anon;
grant select, insert, update, delete on public.docs, public.rooms, public.hands to authenticated;

-- ---------------------------------------------------------------------
-- 4. Funções usadas pela página da fila (sem login)
-- ---------------------------------------------------------------------

-- Estado público da sala, pelo código.
create or replace function public.room_state(p_code text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'code', r.code, 'mid', r.mid, 'title', r.title,
    'participants', r.participants, 'speaker', r.speaker,
    'queue', r.queue, 'updated_at', r.updated_at)
  from public.rooms r
  where r.code = upper(trim(p_code));
$$;

-- Situação da mão deste aparelho.
create or replace function public.my_hand(p_code text, p_client uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object('pid', h.pid, 'mid', h.mid, 'raised', h.raised, 'raised_at', h.raised_at)
  from public.hands h
  where h.room = upper(trim(p_code)) and h.client_id = p_client;
$$;

-- Escolher o nome e levantar ou baixar a mão.
create or replace function public.set_hand(p_code text, p_client uuid, p_pid text, p_raised boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.rooms%rowtype;
  v_raised boolean := coalesce(p_raised, false) and p_pid is not null;
begin
  select * into r from public.rooms where code = upper(trim(p_code));
  if not found then
    raise exception 'sala_inexistente' using errcode = 'P0001';
  end if;
  if r.mid is null then
    raise exception 'sem_reuniao' using errcode = 'P0001';
  end if;
  if p_pid is not null and not exists (
    select 1 from jsonb_array_elements(r.participants) e where e->>'id' = p_pid
  ) then
    raise exception 'participante_invalido' using errcode = 'P0001';
  end if;
  if (select count(*) from public.hands where room = r.code) >= 300
     and not exists (select 1 from public.hands where room = r.code and client_id = p_client) then
    raise exception 'sala_cheia' using errcode = 'P0001';
  end if;

  insert into public.hands as h (room, client_id, pid, mid, raised, raised_at, updated_at)
  values (r.code, p_client, p_pid, r.mid, v_raised, case when v_raised then now() end, now())
  on conflict (room, client_id) do update set
    pid        = excluded.pid,
    mid        = excluded.mid,
    raised     = excluded.raised,
    raised_at  = case
                   when excluded.raised and h.raised and h.pid is not distinct from excluded.pid
                        and h.mid is not distinct from excluded.mid then h.raised_at
                   else excluded.raised_at
                 end,
    updated_at = now();

  return public.my_hand(r.code, p_client);
end;
$$;

revoke all on function public.room_state(text)                    from public;
revoke all on function public.my_hand(text, uuid)                  from public;
revoke all on function public.set_hand(text, uuid, text, boolean)  from public;
grant execute on function public.room_state(text)                   to anon, authenticated;
grant execute on function public.my_hand(text, uuid)                 to anon, authenticated;
grant execute on function public.set_hand(text, uuid, text, boolean) to anon, authenticated;

-- ---------------------------------------------------------------------
-- 5. Atualização em tempo real para a tela do organizador
-- ---------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'docs') then
    alter publication supabase_realtime add table public.docs;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'hands') then
    alter publication supabase_realtime add table public.hands;
  end if;
end $$;

-- Pronto. A mensagem "Success. No rows returned" indica que deu certo.
