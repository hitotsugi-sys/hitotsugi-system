-- =====================================================================
-- ひとつぎ新システム 修正SQL 12: 売上・レジ（冪等化・締め重複防止・権限）
-- 作成: 2026-12-26（売上管理点検結果・全画面点検結果への対応・未実行）
--
-- 前提:
--   * 店舗分離RLS設計SQL・権限分離RLS設計SQL・修正SQL_01/03 実行済み。
--     public.is_admin() / is_staff_or_admin() / can_access_store(uuid) があること。
--   * 画面側は先に配布済みの前提:
--       - レジ会計は client_order_id（UUID）を会計確定時に固定し、
--         order_code='ID:<uuid>'、client_order_id、line_index を送る。
--         本SQL未実行の間は列なしで送るフォールバックが入っている。
--       - 明細編集・無効化、積立金／小口現金の削除、アーカイブ、CSV出力は
--         画面側でも管理者のみ。本SQLはDB側でも同じに締める。
--   * 実行前にバックアップと件数照合を行う。業務時間外に実行する。
--
-- 内容:
--   1. order_items に client_order_id / line_index を追加し、
--      (client_order_id, line_index) 一意制約で再送・複数タブの二重計上を防ぐ。
--      既存行は order_code から client_order_id を補完する
--      （'ID:<uuid>' 形式のみ。旧形式は NULL のまま＝一意制約の対象外）。
--   2. daily_summary の同日・同店舗・繰越行以外の一意制約
--      （締めの同時実行・二重登録防止。繰越行は対象外。
--        繰越メモ判定は画面側と同一: 新形式「前年繰越（YYYY年末残高）」と
--        旧形式「前年繰越」のみ等を拾い、通常の備考に「繰越」が混ざるだけでは繰越にしない）。
--   3. savings / petty_cash / daily_summary の日付が text 型の場合、
--      スラッシュ形式を YYYY-MM-DD へ正規化する（date 型なら何もしない）。
--   4. store_id 列が無い売上系テーブルへ追加（あれば何もしない）。
--      自動付与トリガーは修正SQL_01 の関数があれば付け直す。
--   5. 危険操作の RESTRICTIVE ポリシー:
--        order_items の UPDATE/DELETE は管理者のみ
--        savings / petty_cash / daily_summary の DELETE は管理者のみ
--      （既存の permissive／店舗分離ポリシーは変更しない。AND で締まる）
--   6. display_state に device_id を追加し、(store_id, device_id) の
--      一意制約（客側表示を店舗・端末ごとに分ける土台）。
--      画面は ?display=<id> で行を分ける。2台目以降の行は運用時に追加する。
--   7. order_items の qty>0 チェック（NOT VALID で追加し、既存行を壊さない）。
--   8. payment_method 列と未締め日RPC unclosed_sales_dates()（末尾）。
--
-- 注意:
--   * 2 の一意制約は、既に同日複数行（繰越行除く）があると作成に失敗する。
--     その場合は末尾の確認クエリで重複を洗い出し、承認のうえ解消してから再実行。
--   * 1 の補完で同一 client_order_id・同一 line_index の既存重複がある場合も
--     一意制約作成に失敗する（＝既に二重計上している可能性）。同様に確認する。
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 0. 前提チェック
-- ---------------------------------------------------------------------
do $$
begin
  if to_regclass('public.order_items') is null
     or to_regclass('public.daily_summary') is null then
    raise exception 'order_items / daily_summary がありません';
  end if;
  if to_regprocedure('public.is_admin()') is null then
    raise exception 'public.is_admin() がありません。権限分離RLS設計SQLを先に実行してください';
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 1. order_items 冪等化列＋一意制約
-- ---------------------------------------------------------------------
alter table public.order_items
  add column if not exists client_order_id text,
  add column if not exists line_index integer;

-- 既存行の補完: order_code='ID:<uuid>' の分だけ
update public.order_items
   set client_order_id = substring(order_code from 4)
 where client_order_id is null
   and order_code like 'ID:%'
   and length(order_code) > 10;

-- line_index 補完: 同一会計内で id 順に 0,1,2...
with numbered as (
  select id,
         row_number() over (partition by client_order_id order by id) - 1 as rn
    from public.order_items
   where client_order_id is not null
)
update public.order_items o
   set line_index = n.rn
  from numbered n
 where o.id = n.id
   and o.line_index is null;

create unique index if not exists order_items_client_line_uidx
  on public.order_items (client_order_id, line_index)
  where client_order_id is not null and line_index is not null;

create index if not exists order_items_order_code_idx
  on public.order_items (order_code);

comment on column public.order_items.client_order_id is
  '会計確定時に採番する冪等キー（修正SQL_12）。再送・複数タブでも同じID';
comment on column public.order_items.line_index is
  '会計内の行番号（修正SQL_12）。client_order_id と組で一意';

-- qty チェック（既存行は検証しない）
do $$
begin
  if not exists (select 1 from pg_constraint
                  where conname = 'order_items_qty_positive'
                    and conrelid = 'public.order_items'::regclass) then
    alter table public.order_items
      add constraint order_items_qty_positive check (qty > 0) not valid;
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 2. store_id 列の補完（売上系）＋自動付与トリガー
-- ---------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['order_items','daily_summary','savings','petty_cash','display_state']
  loop
    if to_regclass('public.' || quote_ident(t)) is null then
      raise notice 'skip store_id (not exists): %', t;
      continue;
    end if;
    execute format('alter table public.%I add column if not exists store_id uuid', t);
    if to_regprocedure('public.fill_store_id_from_membership()') is not null then
      execute format('drop trigger if exists trg_fill_store_id on public.%I', t);
      execute format(
        'create trigger trg_fill_store_id before insert on public.%I '
        'for each row execute function public.fill_store_id_from_membership()', t);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- 3. daily_summary 同日・同店舗・繰越行以外の一意制約
--    date 列が date 型でも text 型でも効くよう text 化して比較する。
--    store_id が NULL の行同士も重複として扱う（ゼロUUIDに寄せる）。
-- ---------------------------------------------------------------------
create unique index if not exists daily_summary_date_store_uidx
  on public.daily_summary (
    (coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid)),
    (replace(date::text, '/', '-'))
  )
  where coalesce(memo, '') !~ '^\s*(前年|前月)?繰越(金|残高)?\s*(（[^）]*）|\([^)]*\))?\s*$';

-- 繰越行は店舗・日付ごとに1行だけ
-- （旧形式メモ「前年繰越」は年ごとに同じ文面になるため、memoではなく日付で一意にする）
create unique index if not exists daily_summary_carry_uidx
  on public.daily_summary (
    (coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid)),
    (replace(date::text, '/', '-'))
  )
  where coalesce(memo, '') ~ '^\s*(前年|前月)?繰越(金|残高)?\s*(（[^）]*）|\([^)]*\))?\s*$';

-- ---------------------------------------------------------------------
-- 4. 日付形式の正規化（text 型の場合のみ。date 型は自動で正規形）
-- ---------------------------------------------------------------------
do $$
declare
  t text;
  col_type text;
begin
  foreach t in array array['daily_summary','savings','petty_cash']
  loop
    if to_regclass('public.' || quote_ident(t)) is null then
      continue;
    end if;
    select data_type into col_type
      from information_schema.columns
     where table_schema = 'public' and table_name = t and column_name = 'date';
    if col_type in ('text', 'character varying') then
      execute format(
        'update public.%I set date = to_char(to_date(date, ''YYYY/MM/DD''), ''YYYY-MM-DD'') '
        'where date ~ ''^[0-9]{4}/[0-9]{1,2}/[0-9]{1,2}$''', t);
      raise notice 'date normalized (slash -> dash): %', t;
    else
      raise notice 'skip date normalize (% is %): %', 'date', col_type, t;
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- 5. 危険操作の管理者限定（RESTRICTIVE。既存ポリシーに AND で重なる）
-- ---------------------------------------------------------------------
do $$
declare
  spec record;
begin
  for spec in
    select * from (values
      ('order_items',   'update', 'admin_only_update_fix12'),
      ('order_items',   'delete', 'admin_only_delete_fix12'),
      ('savings',       'delete', 'admin_only_delete_fix12'),
      ('petty_cash',    'delete', 'admin_only_delete_fix12'),
      ('daily_summary', 'delete', 'admin_only_delete_fix12')
    ) as v(tbl, cmd, pol)
  loop
    if to_regclass('public.' || quote_ident(spec.tbl)) is null then
      raise notice 'skip policy (not exists): %', spec.tbl;
      continue;
    end if;
    execute format('alter table public.%I enable row level security', spec.tbl);
    if not exists (select 1 from pg_policies
                    where schemaname = 'public'
                      and tablename = spec.tbl
                      and policyname = spec.pol) then
      if spec.cmd = 'update' then
        execute format(
          'create policy %I on public.%I as restrictive for update to authenticated '
          'using (public.is_admin()) with check (public.is_admin())',
          spec.pol, spec.tbl);
      else
        execute format(
          'create policy %I on public.%I as restrictive for delete to authenticated '
          'using (public.is_admin())',
          spec.pol, spec.tbl);
      end if;
      raise notice 'policy created: %.%', spec.tbl, spec.pol;
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- 6. display_state の端末分離の土台
-- ---------------------------------------------------------------------
do $$
begin
  if to_regclass('public.display_state') is not null then
    alter table public.display_state
      add column if not exists device_id text;
    create unique index if not exists display_state_store_device_uidx
      on public.display_state (store_id, device_id)
      where store_id is not null and device_id is not null;
    comment on column public.display_state.device_id is
      '客側表示の端末識別（修正SQL_12）。画面は ?display=<id> で行を分ける';
  end if;
end $$;

commit;

-- =====================================================================
-- 実行前の確認（読み取りのみ。重複があると一意制約作成に失敗する）
-- =====================================================================
-- (1) 日計の同日・同店舗重複（繰越行除く）
-- select coalesce(store_id::text, '(null)') as store_id,
--        replace(date::text, '/', '-') as d, count(*) as rows
--   from public.daily_summary
--  where coalesce(memo, '') !~ '^\s*(前年|前月)?繰越(金|残高)?\s*(（[^）]*）|\([^)]*\))?\s*$'
--  group by 1, 2 having count(*) > 1 order by 2;
--
-- (2) 繰越行の一覧（旧形式含む。売上に混ざっていないか・重複していないか）
-- select id, date, sales_total, diff, memo, store_id
--   from public.daily_summary
--  where coalesce(memo, '') ~ '^\s*(前年|前月)?繰越(金|残高)?\s*(（[^）]*）|\([^)]*\))?\s*$'
--  order by date;
--
-- (3) スラッシュ形式の日付が残っているか（text 型の場合）
-- select 'savings' as tbl, count(*) from public.savings where date::text like '%/%'
-- union all
-- select 'petty_cash', count(*) from public.petty_cash where date::text like '%/%'
-- union all
-- select 'daily_summary', count(*) from public.daily_summary where date::text like '%/%';
--
-- (4) store_id が空の売上系行
-- select 'order_items' as tbl, count(*) from public.order_items where store_id is null
-- union all
-- select 'daily_summary', count(*) from public.daily_summary where store_id is null
-- union all
-- select 'savings', count(*) from public.savings where store_id is null
-- union all
-- select 'petty_cash', count(*) from public.petty_cash where store_id is null;
--
-- (5) 客側表示の行（2台目・2店舗目は id を増やして追加し、
--     スキャナー／客側表示の両方に ?display=<id> を付ける）
-- select id, store_id, device_id, thanks, updated_at from public.display_state order by id;

-- ---------------------------------------------------------------------
-- 付記（画面側の追加対応に合わせた列・RPC。本ファイルの commit 後に
-- 別トランザクションで実行される形でも、単独実行でも壊れないよう
-- if not exists / create or replace で書く）
-- ---------------------------------------------------------------------
begin;

alter table public.order_items
  add column if not exists payment_method text;

comment on column public.order_items.payment_method is
  '支払い方法（現金／現金＋ポイント等）（修正SQL_12）';

-- 未締め日一覧（明細はあるが日計が無い日。繰越行（旧形式含む）は締めとみなさない）
create or replace function public.unclosed_sales_dates()
returns table (sales_date date)
language sql
stable
security invoker
set search_path = public
as $$
  select distinct substring(replace(o.ts::text, '/', '-') from 1 for 10)::date
    from public.order_items o
   where coalesce(trim(o.status), '') <> '無効'
     and substring(replace(o.ts::text, '/', '-') from 1 for 10)
         ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
     and not exists (
       select 1 from public.daily_summary d
        where replace(d.date::text, '/', '-')
              = substring(replace(o.ts::text, '/', '-') from 1 for 10)
          and coalesce(d.memo, '') !~ '^\s*(前年|前月)?繰越(金|残高)?\s*(（[^）]*）|\([^)]*\))?\s*$'
          and (d.store_id is not distinct from o.store_id
               or d.store_id is null or o.store_id is null)
     )
   order by 1
$$;

revoke all on function public.unclosed_sales_dates() from public;
revoke all on function public.unclosed_sales_dates() from anon;
grant execute on function public.unclosed_sales_dates() to authenticated;

commit;
