-- =====================================================================
-- ひとつぎ新システム 修正SQL 14: 勤怠・作業（タイムカード／マイページ／
--   作業スケジュール／タブレット）
-- 作成: 2026-12-26（全画面点検結果_20261226夜.md グループ4への対応・未実行）
--
-- 内容:
--   1. staff_timecard_clock(): レジ用権限でも任意職員の打刻ができないよう、
--      職員本人の4桁PINをサーバー側で照合してから条件付きで打刻するRPC。
--      PIN照合は Supabase Auth のパスワード（'hitotsugi-' || PIN）に対して
--      行うため、マイページでPIN変更しても追随する。
--      失敗回数を記録し、5回失敗で15分ロックする（総当たり対策）。
--      ログイン中の職員本人の打刻はPINなしで可（p_pin = null）。
--   2. get_my_paid_leave_profile(): 本人の入職日・週勤務日数だけを返すRPC
--      （「スタッフ」表は管理者のみ参照のため、マイページの有給残日数計算用）。
--   3. work_schedule_master: 作業マスタ・熟練度・時間枠設定の共有保存先
--      （従来は端末内localStorageのみで端末ごとに内容が違っていた）。
--   4. 「作業スケジュール」の一意制約を date 単独から (store_id, date) へ。
--      2店舗目で同じ日のスケジュールが衝突しないようにする。
--      ※画面コードは onConflict を使わず条件付き更新＋insert に変更済み。
--   5. スタッフ出欠・シフトの (対象者, 日付) 一意インデックス。
--      同時打刻・同時保存での重複行を防ぐ。重複がある場合はその章だけ
--      例外で止まる（自動削除はしない）。
--      ※出欠・日報の一意インデックスは修正SQL_13で作成済みのため不要
--        （本SQLでは作らない。重複作成を避けるため修正SQL_13に一本化）。
--
-- 前提:
--   * 店舗分離RLS設計SQL・権限分離RLS設計SQL・修正SQL_01〜04 実行済み
--     （staff_profiles / staff_stores / stores / my_role() /
--       is_staff_or_admin() / can_access_store() があること）。
--   * staff_profiles.legacy_staff_id に旧スタッフIDが入っていること。
--   * 職員Authアカウントのメールは staff-<旧スタッフID>@hitotsugi.local、
--     パスワードは 'hitotsugi-' || 4桁PIN であること（auth-guard.js の方式）。
--   * pgcrypto（crypt関数）が使えること。Supabaseでは通常 extensions
--     スキーマに入っている。
--
-- 実行順序: 画面コードの公開と同時か、公開より先に実行すること。
--   特に 1 を実行するまでは、レジ用画面からの職員打刻はエラーになる
--   （本人確認なしで打刻できる旧方式には戻さない設計のため）。
-- 実行はアツシ承認後・業務時間外。実行前にバックアップと件数照合を行う。
-- =====================================================================

-- ---------------------------------------------------------------------
-- 実行前確認（読み取りのみ。本ファイルでは実行しない）
-- (0-1) 重複チェック（1件でもあれば 5章は止まる。
--       出欠・日報は修正SQL_13で作成済みのため不要で、本SQLの対象外）
-- select '出欠' as tbl, "userId", "date", count(*) from public."出欠"
--   group by "userId", "date" having count(*) > 1;
-- select '日報' as tbl, "userId", "date", count(*) from public."日報"
--   group by "userId", "date" having count(*) > 1;
-- select 'スタッフ出欠' as tbl, "staffId", "date", count(*) from public."スタッフ出欠"
--   group by "staffId", "date" having count(*) > 1;
-- select 'シフト' as tbl, "staffId", "date", count(*) from public."シフト"
--   group by "staffId", "date" having count(*) > 1;
-- (0-2) 作業スケジュールの店舗未設定・日付重複
-- select count(*) as null_store_rows from public."作業スケジュール" where store_id is null;
-- select store_id, "date", count(*) from public."作業スケジュール"
--   group by store_id, "date" having count(*) > 1;
-- (0-3) 職員プロフィールとAuthアカウントの対応（legacy_staff_id が空の職員がいないか）
-- select count(*) as staff_without_legacy_id from public.staff_profiles
--   where role in ('staff','store_admin','hq') and is_active
--     and coalesce(legacy_staff_id,'') = '';
-- ---------------------------------------------------------------------

begin;

-- ---------------------------------------------------------------------
-- 0. 前提チェック
-- ---------------------------------------------------------------------
do $$
begin
  if to_regclass('public.staff_profiles') is null
     or to_regclass('public.staff_stores') is null
     or to_regclass('public.stores') is null then
    raise exception 'staff_profiles / staff_stores / stores がありません。店舗分離RLS設計SQLを先に実行してください';
  end if;
  if to_regprocedure('public.my_role()') is null
     or to_regprocedure('public.is_staff_or_admin()') is null
     or to_regprocedure('public.can_access_store(uuid)') is null then
    raise exception '判定関数が不足しています。店舗分離・権限分離RLS設計SQLを先に実行してください';
  end if;
  if to_regclass('public."スタッフ出欠"') is null
     or to_regclass('public."シフト"') is null
     or to_regclass('public."作業スケジュール"') is null
     or to_regclass('public."スタッフ"') is null then
    raise exception '勤怠・作業系テーブルが不足しています';
  end if;
  if not exists (select 1 from information_schema.columns
                 where table_schema='public' and table_name='staff_profiles'
                   and column_name='legacy_staff_id') then
    raise exception 'staff_profiles.legacy_staff_id がありません';
  end if;
  if exists (select 1 from unnest(array['スタッフ出欠','作業スケジュール']) as t(tbl)
             where not exists (select 1 from information_schema.columns
                               where table_schema='public' and table_name=t.tbl
                                 and column_name='store_id')) then
    raise exception 'スタッフ出欠 / 作業スケジュール に store_id 列がありません。店舗分離RLS設計SQLを先に実行してください';
  end if;
end $$;

create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------
-- 1. 職員打刻RPC（本人PIN照合＋条件付き打刻）
--    戻り値: jsonb {ok:true, time:'HH:MM', shift:'...', date:'YYYY-MM-DD'}
--            失敗時 {ok:false, error:'...'}（例外にしないのは、PIN失敗回数の
--            記録をトランザクションごと巻き戻さないため）
-- ---------------------------------------------------------------------
create table if not exists public.staff_pin_attempts (
  staff_id     text primary key,
  fail_count   integer not null default 0,
  locked_until timestamptz,
  updated_at   timestamptz not null default now()
);
alter table public.staff_pin_attempts enable row level security;
-- ポリシーは作らない（security definer 関数経由でのみ読み書きする）
revoke all on public.staff_pin_attempts from public, anon, authenticated;

create or replace function public.staff_timecard_clock(
  p_staff_id text,
  p_pin text,
  p_action text
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_caller_role text := public.my_role();
  v_caller_legacy text;
  v_target record;
  v_auth record;
  v_attempt record;
  v_today text := to_char((now() at time zone 'Asia/Tokyo')::date, 'YYYY-MM-DD');
  v_now text := to_char((now() at time zone 'Asia/Tokyo'), 'HH24:MI');
  v_existing record;
  v_shift text;
  v_store_id uuid;
  v_rows integer;
begin
  if auth.uid() is null or v_caller_role is null
     or v_caller_role not in ('register','staff','store_admin','hq') then
    return jsonb_build_object('ok', false, 'error', 'ログイン状態を確認できません');
  end if;
  if p_action not in ('in','out') then
    return jsonb_build_object('ok', false, 'error', '打刻の種類が正しくありません');
  end if;
  if coalesce(trim(p_staff_id), '') = '' then
    return jsonb_build_object('ok', false, 'error', '職員が指定されていません');
  end if;

  select legacy_staff_id into v_caller_legacy
    from public.staff_profiles where id = auth.uid() and is_active;

  -- 対象職員のプロフィール（有効な職員・管理者のみ）
  select sp.id, sp.legacy_staff_id, sp.role
    into v_target
    from public.staff_profiles sp
   where sp.legacy_staff_id = p_staff_id
     and sp.is_active
     and sp.role in ('staff','store_admin','hq')
   limit 1;
  if not found then
    return jsonb_build_object('ok', false, 'error', '対象の職員が見つかりません');
  end if;

  -- 本人確認: ログイン中の本人ならPIN不要、それ以外は本人のPIN必須
  if not (v_caller_role in ('staff','store_admin','hq')
          and v_caller_legacy is not null
          and v_caller_legacy = p_staff_id) then
    if p_pin is null or p_pin !~ '^\d{4}$' then
      return jsonb_build_object('ok', false, 'error', '自分の4桁PINを入れてください');
    end if;

    select * into v_attempt from public.staff_pin_attempts
     where staff_id = p_staff_id for update;
    if found and v_attempt.locked_until is not null and v_attempt.locked_until > now() then
      return jsonb_build_object('ok', false, 'error', 'PINの入力を一時停止しています。しばらく待ってからやり直してください');
    end if;

    select u.encrypted_password, u.banned_until, u.deleted_at
      into v_auth
      from auth.users u
     where u.id = v_target.id;
    if not found
       or v_auth.deleted_at is not null
       or (v_auth.banned_until is not null and v_auth.banned_until > now())
       or v_auth.encrypted_password is null
       or extensions.crypt('hitotsugi-' || p_pin, v_auth.encrypted_password) <> v_auth.encrypted_password then
      insert into public.staff_pin_attempts (staff_id, fail_count, locked_until, updated_at)
      values (p_staff_id, 1, null, now())
      on conflict (staff_id) do update
        set fail_count = case when public.staff_pin_attempts.fail_count + 1 >= 5 then 0
                              else public.staff_pin_attempts.fail_count + 1 end,
            locked_until = case when public.staff_pin_attempts.fail_count + 1 >= 5
                                then now() + interval '15 minutes' else null end,
            updated_at = now();
      return jsonb_build_object('ok', false, 'error', 'PINが違います');
    end if;

    delete from public.staff_pin_attempts where staff_id = p_staff_id;
  end if;

  -- 同じ職員の同時打刻を直列化する
  perform pg_advisory_xact_lock(hashtext('staff_clock:' || p_staff_id || ':' || v_today));

  select * into v_existing
    from public."スタッフ出欠"
   where "staffId" = p_staff_id and "date" = v_today
   limit 2;
  if (select count(*) from public."スタッフ出欠"
       where "staffId" = p_staff_id and "date" = v_today) > 1 then
    return jsonb_build_object('ok', false, 'error', '本日の勤怠記録が重複しています。管理者に確認してください');
  end if;

  select ss.store_id into v_store_id
    from public.staff_stores ss where ss.staff_id = v_target.id limit 1;

  if p_action = 'in' then
    if found and coalesce(v_existing."startTime", '') <> '' then
      return jsonb_build_object('ok', false, 'error',
        'すでに出勤打刻されています（' || v_existing."startTime" || '）');
    end if;
    v_shift := nullif(v_existing.shift, '');
    if v_shift is null then
      select nullif(pattern, '') into v_shift
        from public."シフト"
       where "staffId" = p_staff_id and "date" = v_today
       limit 1;
      if v_shift is null or v_shift = '休' then
        v_shift := '日勤';
      end if;
    end if;
    if found then
      update public."スタッフ出欠"
         set "startTime" = v_now, shift = v_shift
       where id = v_existing.id and coalesce("startTime", '') = '';
      get diagnostics v_rows = row_count;
      if v_rows = 0 then
        return jsonb_build_object('ok', false, 'error', 'すでに打刻されているか、記録が更新されました');
      end if;
    else
      insert into public."スタッフ出欠" (id, "staffId", "date", "startTime", "endTime", shift, store_id)
      values ('sa' || replace(gen_random_uuid()::text, '-', ''),
              p_staff_id, v_today, v_now, null, v_shift, v_store_id);
    end if;
    return jsonb_build_object('ok', true, 'time', v_now, 'shift', v_shift, 'date', v_today);
  else
    if not found or coalesce(v_existing."startTime", '') = '' then
      return jsonb_build_object('ok', false, 'error', '出勤記録がありません。管理者に確認してください');
    end if;
    if coalesce(v_existing."endTime", '') <> '' then
      return jsonb_build_object('ok', false, 'error',
        'すでに退勤打刻されています（' || v_existing."endTime" || '）');
    end if;
    if v_now < v_existing."startTime" then
      return jsonb_build_object('ok', false, 'error', '退勤時刻が出勤時刻より前です。管理者に確認してください');
    end if;
    update public."スタッフ出欠"
       set "endTime" = v_now
     where id = v_existing.id and coalesce("endTime", '') = '';
    get diagnostics v_rows = row_count;
    if v_rows = 0 then
      return jsonb_build_object('ok', false, 'error', 'すでに打刻されているか、記録が更新されました');
    end if;
    return jsonb_build_object('ok', true, 'time', v_now, 'shift', coalesce(v_existing.shift, ''), 'date', v_today);
  end if;
exception
  when unique_violation then
    return jsonb_build_object('ok', false, 'error', 'すでに打刻されています。画面を更新してください');
end;
$$;

comment on function public.staff_timecard_clock(text, text, text) is
  '修正SQL14: 職員打刻。本人PIN照合（5回失敗で15分ロック）＋条件付き更新。レジ用権限での任意職員打刻を防ぐ。';

revoke all on function public.staff_timecard_clock(text, text, text) from public, anon;
grant execute on function public.staff_timecard_clock(text, text, text) to authenticated;

-- ---------------------------------------------------------------------
-- 2. 本人の有給プロフィール（入職日・週勤務日数のみ）
-- ---------------------------------------------------------------------
create or replace function public.get_my_paid_leave_profile()
returns table ("startDate" text, "weeklyDays" text)
language sql
stable
security definer
set search_path = public
as $$
  select s."startDate", s."weeklyDays"
    from public.staff_profiles sp
    join public."スタッフ" s on s.id = sp.legacy_staff_id
   where sp.id = auth.uid()
     and sp.is_active
     and sp.role in ('staff','store_admin','hq')
   limit 1;
$$;

comment on function public.get_my_paid_leave_profile() is
  '修正SQL14: 本人の入職日・週勤務日数のみ返す（マイページ有給残日数計算用）。';

revoke all on function public.get_my_paid_leave_profile() from public, anon;
grant execute on function public.get_my_paid_leave_profile() to authenticated;

-- ---------------------------------------------------------------------
-- 3. 作業マスタ共有保存テーブル
-- ---------------------------------------------------------------------
create table if not exists public.work_schedule_master (
  store_id    uuid primary key references public.stores(id) on delete restrict,
  tasks       jsonb not null default '[]'::jsonb,
  proficiency jsonb not null default '{}'::jsonb,
  cfg         jsonb not null default '{}'::jsonb,
  updated_by  uuid references public.staff_profiles(id) on delete restrict,
  updated_at  timestamptz not null default now()
);
alter table public.work_schedule_master enable row level security;

do $$
begin
  if not exists (select 1 from pg_policies
                 where schemaname='public' and tablename='work_schedule_master'
                   and policyname='wsm_select') then
    create policy wsm_select on public.work_schedule_master
      for select to authenticated
      using (public.is_staff_or_admin() and public.can_access_store(store_id));
  end if;
  if not exists (select 1 from pg_policies
                 where schemaname='public' and tablename='work_schedule_master'
                   and policyname='wsm_insert') then
    create policy wsm_insert on public.work_schedule_master
      for insert to authenticated
      with check (public.is_staff_or_admin() and public.can_access_store(store_id));
  end if;
  if not exists (select 1 from pg_policies
                 where schemaname='public' and tablename='work_schedule_master'
                   and policyname='wsm_update') then
    create policy wsm_update on public.work_schedule_master
      for update to authenticated
      using (public.is_staff_or_admin() and public.can_access_store(store_id))
      with check (public.is_staff_or_admin() and public.can_access_store(store_id));
  end if;
end $$;

revoke all on public.work_schedule_master from public, anon;
grant select, insert, update on public.work_schedule_master to authenticated;

commit;

-- ---------------------------------------------------------------------
-- 4. 作業スケジュールの一意制約を (store_id, date) へ（別トランザクション）
-- ---------------------------------------------------------------------
begin;

do $$
declare
  n_dup bigint;
  store1 uuid;
begin
  select id into store1 from public.stores where code = 'store1';
  if store1 is null then
    raise exception 'stores に store1 がありません';
  end if;
  update public."作業スケジュール" set store_id = store1 where store_id is null;

  select count(*) into n_dup
    from (select store_id, "date" from public."作業スケジュール"
           where "date" is not null
           group by store_id, "date" having count(*) > 1) s;
  if n_dup > 0 then
    raise exception '作業スケジュールに店舗＋日付の重複が % 件あります。残す行を決めて解消してから再実行してください（自動削除はしません）', n_dup;
  end if;
end $$;

drop index if exists public.fix03_work_schedule_date_uidx;
create unique index if not exists fix14_work_schedule_store_date_uidx
  on public."作業スケジュール" (store_id, "date");

commit;

-- ---------------------------------------------------------------------
-- 5. (対象者, 日付) 一意インデックス（別トランザクション）
--    出欠・日報は修正SQL_13で作成済みのため不要（ここでは作らない）。
--    重複があると例外で止まる。その場合は 0-1 のクエリで重複を確認し、
--    業務判断で解消してからこの章だけ再実行する。
-- ---------------------------------------------------------------------
begin;

do $$
declare
  spec record;
  n_dup bigint;
begin
  for spec in
    select * from (values
      ('スタッフ出欠', 'staffId'),
      ('シフト', 'staffId')
    ) as t(tbl, col)
  loop
    if to_regclass('public.' || quote_ident(spec.tbl)) is null then
      raise notice '% テーブルが無いためスキップします', spec.tbl;
      continue;
    end if;
    execute format(
      'select count(*) from (select 1 from public.%I where %I is not null and "date" is not null group by %I, "date" having count(*) > 1) s',
      spec.tbl, spec.col, spec.col)
      into n_dup;
    if n_dup > 0 then
      raise exception '% に (%, date) の重複が % 件あります。解消してから再実行してください（自動削除はしません）',
        spec.tbl, spec.col, n_dup;
    end if;
  end loop;
end $$;

-- 出欠・日報の一意インデックスは修正SQL_13で作成済みのため不要（ここでは作らない）
create unique index if not exists fix14_staff_attendance_staff_date_uidx
  on public."スタッフ出欠" ("staffId", "date");
create unique index if not exists fix14_shift_staff_date_uidx
  on public."シフト" ("staffId", "date");

commit;

-- =====================================================================
-- 実行後の確認（読み取りのみ。本ファイルでは実行しない）
-- =====================================================================
-- (1) 関数・テーブルの存在と実行権限
-- select p.proname, p.proacl from pg_proc p
-- join pg_namespace n on n.oid = p.pronamespace
-- where n.nspname='public'
--   and p.proname in ('staff_timecard_clock','get_my_paid_leave_profile');
-- select tablename, policyname from pg_policies
-- where schemaname='public' and tablename='work_schedule_master';
-- select indexname, indexdef from pg_indexes
-- where schemaname='public' and indexname like 'fix14_%';
--
-- (2) 実地確認:
--     * レジ用でログインし、タイムカードのスタッフ打刻でPINなし・誤PINでは
--       打刻できず、本人のPINでのみ打刻できること。
--     * 誤PINを5回入れると15分ロックされること（実職員で試す場合は注意）。
--     * 職員本人でログインした場合は自分の打刻にPINが要らないこと。
--     * 作業スケジュールで作業種別を変更し、別端末・再読み込みで同じ内容に
--       なること。クリアした日が再読み込みで復活しないこと。
--     * マイページで有給残日数が表示され、管理者の有給承認で残日数が減ること。
--
-- =====================================================================
-- 切り戻し（承認後に単独実行）
-- ※ 戻すと職員打刻は画面側がRPCを呼ぶため打刻できなくなる。
--   切り戻す場合は画面コードも合わせて戻すこと。
-- =====================================================================
-- begin;
-- drop function if exists public.staff_timecard_clock(text, text, text);
-- drop function if exists public.get_my_paid_leave_profile();
-- drop table if exists public.staff_pin_attempts;
-- drop table if exists public.work_schedule_master;
-- drop index if exists public.fix14_work_schedule_store_date_uidx;
-- create unique index if not exists fix03_work_schedule_date_uidx
--   on public."作業スケジュール" ("date");
-- ※出欠・日報は修正SQL_13が正。次2行は旧版の修正SQL_14を実行した場合の後始末用。
-- drop index if exists public.fix14_attendance_user_date_uidx;
-- drop index if exists public.fix14_daily_user_date_uidx;
-- drop index if exists public.fix14_staff_attendance_staff_date_uidx;
-- drop index if exists public.fix14_shift_staff_date_uidx;
-- commit;
