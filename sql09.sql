-- =====================================================================
-- ひとつぎ新システム 修正SQL 09: 研修アカデミーの権限寄せ
-- 作成: 2026-12-26（研修アカデミー点検結果 高5 への対応・未実行）
--
-- 問題:
--   コース編集・議事録・他人の受講完了登録は画面上管理者だけだが、
--   DB側は職員一般全員に同じ書き込みを許していた。
--   （研修4キーは staff_record、受講記録テーブルに「自分の行だけ」
--     制限なし、全職員の受講記録・議事録が職員一般にも全件取得可能）
--
-- 対策:
--   1. 研修管理者の判定関数 is_training_admin(store_id) を作る。
--      本部・店舗管理者（can_admin_store）に加え、役職が
--      「管理者」「サービス管理責任者」の在籍職員も研修管理者とする
--      （画面側 refreshTrainingAdminAuth と同じ判定）。
--   2. 設定キー分類を変更する（設定キー分類表.md も合わせて更新すること）。
--        porte_training_courses / porte_training_auto_month:
--          新分類 training_admin（職員一般は読みのみ、書き込みは研修管理者）
--        porte_training_records / porte_committee_minutes:
--          admin（管理者のみ）。主保存は専用テーブルで、旧JSONは
--          読み取りフォールバックとしても使わなくなったため閉じる。
--   3. テーブル別に RESTRICTIVE ポリシー training_gate_* を重ねる。
--        研修受講記録: 参照・登録・更新・削除とも
--                      「自分の行（staffId = 自分のスタッフID）」または研修管理者。
--                      職員一般が自分の受講記録を保存できることは維持する。
--                      管理者の手動登録（代理入力）も研修管理者として可能。
--        委員会議事録: 参照は職員一般以上（共有閲覧）、
--                      登録・更新・削除は研修管理者のみ。
--        研修:         参照は職員一般以上、登録・更新・削除は研修管理者のみ。
--                      （コース・議事録の同期行。職員一般の受講提出では
--                        研修行を書き換えず、報告だけを同期する画面側対応済み。
--                        研修行は管理者が研修アカデミーを開いたときに同期される）
--        研修報告:     参照・登録・更新・削除とも自分の行または研修管理者。
--   4. 削除ポリシーの差し替え:
--      店舗分離SQLの store_isolation_delete は can_admin_store のみのため、
--      役職で研修管理者になっている職員（role=staff）が議事録削除や
--      重複受講記録の削除伝播をできない。上記4テーブルに限り
--      store_isolation_delete を外し、training_gate_delete に置き換える。
--      店舗分離（can_access_store）は training_gate 側でも維持する。
--      権限分離SQLの role_gate_*（職員一般以上）はそのまま AND で効く。
--
-- 前提:
--   * 店舗分離RLS設計SQL・権限分離RLS設計SQL・修正SQL_01・02 実行済み
--     （can_access_store / can_admin_store / is_staff_or_admin /
--       setting_key_class / can_read_setting / can_write_setting があること）。
--   * staff_profiles.legacy_staff_id にスタッフ表の id が入っていること。
--     空の職員は「自分の行」判定が login_name へ落ちるため、
--     スタッフ表 id と一致しないと自分の受講記録を保存できない。
--     実行前に末尾の確認クエリ(0)で空の人がいないか見ること。
--   * 受講記録・研修報告の staffId が空の旧行は、職員一般では
--     参照・更新できず研修管理者だけが扱える（必要なら事前に埋める）。
--   * 画面側（研修アカデミー修正版）を先に公開してから実行すること。
--     旧画面のまま実行すると、職員一般の端末からコースJSONを
--     静かに保存する経路や全件upsertが権限で失敗し、保存エラーが増える。
--
-- 実行はアツシ承認後・業務時間外。実行前にバックアップと件数照合を行う。
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 0. 前提チェック（無ければ止める）
-- ---------------------------------------------------------------------
do $$
begin
  if to_regclass('public."設定"') is null
     or to_regclass('public."研修受講記録"') is null
     or to_regclass('public."委員会議事録"') is null
     or to_regclass('public."研修"') is null
     or to_regclass('public."研修報告"') is null
     or to_regclass('public."スタッフ"') is null
     or to_regclass('public.staff_profiles') is null then
    raise exception '研修関連テーブルが不足しています';
  end if;
  if to_regprocedure('public.can_access_store(uuid)') is null
     or to_regprocedure('public.can_admin_store(uuid)') is null
     or to_regprocedure('public.is_staff_or_admin()') is null
     or to_regprocedure('public.setting_key_class(text, text)') is null
     or to_regprocedure('public.can_read_setting(text, text, uuid)') is null
     or to_regprocedure('public.can_write_setting(text, text, uuid)') is null then
    raise exception '判定関数が不足しています。店舗分離・権限分離・修正SQL_02を先に実行してください';
  end if;
  if exists (
    select 1
    from unnest(array['研修受講記録','委員会議事録','研修','研修報告']) as x(tbl)
    where not exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = x.tbl
        and column_name = 'store_id'
    )
  ) then
    raise exception '研修関連テーブルに store_id 列がありません。店舗分離RLS設計SQLを先に実行してください';
  end if;
end $$;

alter table public.staff_profiles
  add column if not exists legacy_staff_id text;

-- ---------------------------------------------------------------------
-- 1. 自分のスタッフID・研修管理者の判定
--    SECURITY DEFINER ＋ search_path固定。実行権限は authenticated のみ。
-- ---------------------------------------------------------------------
create or replace function public.my_legacy_staff_id()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(nullif(trim(legacy_staff_id), ''), login_name)
  from public.staff_profiles
  where id = auth.uid() and is_active
$$;

create or replace function public.is_training_admin(p_store_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select auth.uid() is not null
     and p_store_id is not null
     and public.can_access_store(p_store_id)
     and (
       public.can_admin_store(p_store_id)
       or exists (
         select 1
         from public."スタッフ" s
         where s.id = public.my_legacy_staff_id()
           and s.role in ('管理者', 'サービス管理責任者')
           and (coalesce(s."startDate", '') = ''
                or left(replace(s."startDate", '/', '-'), 10)
                   <= to_char((now() at time zone 'Asia/Tokyo')::date, 'YYYY-MM-DD'))
           and (coalesce(s."endDate", '') = ''
                or left(replace(s."endDate", '/', '-'), 10)
                   >= to_char((now() at time zone 'Asia/Tokyo')::date, 'YYYY-MM-DD'))
       )
     )
$$;

comment on function public.my_legacy_staff_id() is
  '修正SQL09: ログイン本人のスタッフ表ID（legacy_staff_id、無ければlogin_name）';
comment on function public.is_training_admin(uuid) is
  '修正SQL09: 研修管理者（本部・店舗管理者、または役職が管理者・サービス管理責任者の在籍職員）';

revoke all on function public.my_legacy_staff_id() from public;
revoke all on function public.my_legacy_staff_id() from anon;
grant execute on function public.my_legacy_staff_id() to authenticated;

revoke all on function public.is_training_admin(uuid) from public;
revoke all on function public.is_training_admin(uuid) from anon;
grant execute on function public.is_training_admin(uuid) to authenticated;

-- ---------------------------------------------------------------------
-- 2. 設定キー分類の変更（修正SQL_02 の setting_key_class を差し替え）
--    変更点は研修4キーだけ。他の分類は修正SQL_02 と同一に保つこと。
--      porte_training_courses / porte_training_auto_month /
--      porte_training_ai_themes（AI提案テーマの保存先） -> training_admin
--      porte_training_records / porte_committee_minutes   -> admin
-- ---------------------------------------------------------------------
create or replace function public.setting_key_class(p_table text, p_key text)
returns text
language sql
immutable
set search_path = public
as $$
  select case
    when p_key is null then 'closed'

    when p_key ~* '(api_?key|secret|token|password|passwd|credential|private_?key)'
      or p_key ~* '(^|_)pin($|_)'
      or p_key like 'ai\_key\_%' escape '\'
      then 'secret'

    when p_table = '設定' and p_key in (
      'emailApiKey', 'porte_training_admin_pin'
    ) then 'secret'

    -- 研修: コース・自動切替は職員読みのみ／研修管理者のみ書き込み。
    -- 旧JSON（受講記録・議事録）は管理者のみに閉じる。
    when p_table = '設定' and p_key in (
      'porte_training_courses', 'porte_training_auto_month',
      'porte_training_ai_themes'
    ) then 'training_admin'

    when p_table = '設定' and (
      p_key in (
        'staffPermissions', 'staffRoles',
        'emailProvider', 'emailServiceId', 'emailTemplateId',
        'ai_last_provider',
        'porte_training_records', 'porte_committee_minutes'
      )
      or p_key like 'ai\_model\_%' escape '\'
      or p_key like 'work\_schedule\_%' escape '\'
    ) then 'admin'

    when p_table = '設定' and (
      p_key in ('shiftPatterns', 'shiftAutoApply')
      or p_key ~ '^closedDays_[0-9]{4}-[0-9]{2}$'
    ) then 'business'

    when p_table = '設定' and p_key in (
      'facilityName', 'facilityType', 'facilityNumber', 'facilityAddress',
      'address', 'companyName', 'cityNumber', 'capacity', 'managerName',
      'payDay', 'prefectureNumber', 'receiptProxyMode',
      'capCategory', 'staffRatio', 'welfareStaff', 'areaCategory',
      'pickupAddition', 'mealAddition', 'targetWageStaff',
      'targetWageAchieve', 'bcpNotCreated', 'abuseNotPrevented',
      'staffShortage', 'nextYearTargetWage', 'nextYearWageEffort',
      'gpsSettings',
      'allowances', 'userAllowanceMap', 'kaikinBonus', 'bentoPrice',
      'wageProrateDefault'
    ) or (p_table = '設定' and (
      p_key ~ '^wageProrate_[0-9]{4}-[0-9]{2}$'
      or p_key ~ '^wageConfirmed_[0-9]{4}-[0-9]{2}$'
    )) then 'business_ro'

    when p_table = '設定' and (
      p_key like 'haccp\_%' escape '\'
      or p_key like 'bento\_%' escape '\'
    ) then 'record'

    when p_table = '設定' and (
      p_key in (
        'communityActivities', 'userSurveys', 'wageInterviews',
        'meetingDecisionMeta', 'svcTimeExcludeMap', 'bmi_records',
        'envItemOffsets', 'envTopOffset', 'envLeftOffset'
      )
      or p_key like 'evalSheets\_%' escape '\'
      or p_key ~ '^productionSheet_[0-9]{4}$'
      or p_key ~ '^r9ScoreSim_[0-9]{4}$'
    ) then 'staff_record'

    when p_table = 'settings' and p_key in (
      'customButtons', 'customDiscounts', 'customCategories'
    ) then 'business'

    when p_table = 'settings' and p_key in (
      'regiDefaults', 'makers', 'supplierColors', 'shoppingList'
    ) then 'staff_record'

    else 'closed'
  end
$$;

comment on function public.setting_key_class(text, text) is
  '修正SQL02+09: 設定キーの分類。研修コース/自動切替はtraining_admin、研修旧JSONはadmin。未知キーはclosed。分類表は設定キー分類表.md';

-- 読み: training_admin は職員一般以上が読める（コース表示に必要）
create or replace function public.can_read_setting(
  p_table text, p_key text, p_store_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select auth.uid() is not null and (
    public.can_admin_store(p_store_id)
    or (
      public.can_access_store(p_store_id)
      and case public.setting_key_class(p_table, p_key)
        when 'record'         then public.is_staff_or_admin() or public.is_register()
        when 'staff_record'   then public.is_staff_or_admin()
        when 'business'       then public.is_staff_or_admin() or public.is_register()
        when 'business_ro'    then public.is_staff_or_admin()
        when 'training_admin' then public.is_staff_or_admin()
        else false
      end
    )
  )
$$;

-- 書き: training_admin は研修管理者のみ（役職で管理者の職員も含む）
create or replace function public.can_write_setting(
  p_table text, p_key text, p_store_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select auth.uid() is not null and (
    public.can_admin_store(p_store_id)
    or (
      public.can_access_store(p_store_id)
      and case public.setting_key_class(p_table, p_key)
        when 'record'         then public.is_staff_or_admin() or public.is_register()
        when 'staff_record'   then public.is_staff_or_admin()
        when 'business'       then public.is_staff_or_admin()
        when 'training_admin' then public.is_training_admin(p_store_id)
        else false
      end
    )
  )
$$;

revoke all on function public.setting_key_class(text, text) from public;
revoke all on function public.setting_key_class(text, text) from anon;
grant execute on function public.setting_key_class(text, text) to authenticated;
revoke all on function public.can_read_setting(text, text, uuid) from public;
revoke all on function public.can_read_setting(text, text, uuid) from anon;
grant execute on function public.can_read_setting(text, text, uuid) to authenticated;
revoke all on function public.can_write_setting(text, text, uuid) from public;
revoke all on function public.can_write_setting(text, text, uuid) from anon;
grant execute on function public.can_write_setting(text, text, uuid) to authenticated;

-- ---------------------------------------------------------------------
-- 3. テーブル別 training_gate_*（RESTRICTIVE。既存ポリシーと AND で効く）
-- ---------------------------------------------------------------------

-- 3-1. 研修受講記録: 自分の行＋研修管理者
alter table public."研修受講記録" enable row level security;
drop policy if exists training_gate_select on public."研修受講記録";
create policy training_gate_select on public."研修受講記録"
  as restrictive for select to authenticated
  using (
    public.can_access_store(store_id)
    and (public.is_training_admin(store_id)
         or "staffId" = public.my_legacy_staff_id())
  );
drop policy if exists training_gate_insert on public."研修受講記録";
create policy training_gate_insert on public."研修受講記録"
  as restrictive for insert to authenticated
  with check (
    public.can_access_store(store_id)
    and (public.is_training_admin(store_id)
         or "staffId" = public.my_legacy_staff_id())
  );
drop policy if exists training_gate_update on public."研修受講記録";
create policy training_gate_update on public."研修受講記録"
  as restrictive for update to authenticated
  using (
    public.can_access_store(store_id)
    and (public.is_training_admin(store_id)
         or "staffId" = public.my_legacy_staff_id())
  )
  with check (
    public.can_access_store(store_id)
    and (public.is_training_admin(store_id)
         or "staffId" = public.my_legacy_staff_id())
  );
drop policy if exists store_isolation_delete on public."研修受講記録";
drop policy if exists training_gate_delete on public."研修受講記録";
create policy training_gate_delete on public."研修受講記録"
  as restrictive for delete to authenticated
  using (
    public.can_access_store(store_id)
    and (public.is_training_admin(store_id)
         or "staffId" = public.my_legacy_staff_id())
  );

-- 3-2. 委員会議事録: 参照は職員一般以上、書き込みは研修管理者のみ
alter table public."委員会議事録" enable row level security;
drop policy if exists training_gate_select on public."委員会議事録";
create policy training_gate_select on public."委員会議事録"
  as restrictive for select to authenticated
  using (public.can_access_store(store_id) and public.is_staff_or_admin());
drop policy if exists training_gate_insert on public."委員会議事録";
create policy training_gate_insert on public."委員会議事録"
  as restrictive for insert to authenticated
  with check (public.is_training_admin(store_id));
drop policy if exists training_gate_update on public."委員会議事録";
create policy training_gate_update on public."委員会議事録"
  as restrictive for update to authenticated
  using (public.is_training_admin(store_id))
  with check (public.is_training_admin(store_id));
drop policy if exists store_isolation_delete on public."委員会議事録";
drop policy if exists training_gate_delete on public."委員会議事録";
create policy training_gate_delete on public."委員会議事録"
  as restrictive for delete to authenticated
  using (public.is_training_admin(store_id));

-- 3-3. 研修（Porte本体の研修・委員会一覧。コース/議事録の同期行）:
--      参照は職員一般以上、書き込みは研修管理者のみ
alter table public."研修" enable row level security;
drop policy if exists training_gate_select on public."研修";
create policy training_gate_select on public."研修"
  as restrictive for select to authenticated
  using (public.can_access_store(store_id) and public.is_staff_or_admin());
drop policy if exists training_gate_insert on public."研修";
create policy training_gate_insert on public."研修"
  as restrictive for insert to authenticated
  with check (public.is_training_admin(store_id));
drop policy if exists training_gate_update on public."研修";
create policy training_gate_update on public."研修"
  as restrictive for update to authenticated
  using (public.is_training_admin(store_id))
  with check (public.is_training_admin(store_id));
drop policy if exists store_isolation_delete on public."研修";
drop policy if exists training_gate_delete on public."研修";
create policy training_gate_delete on public."研修"
  as restrictive for delete to authenticated
  using (public.is_training_admin(store_id));

-- 3-4. 研修報告: 自分の行＋研修管理者
alter table public."研修報告" enable row level security;
drop policy if exists training_gate_select on public."研修報告";
create policy training_gate_select on public."研修報告"
  as restrictive for select to authenticated
  using (
    public.can_access_store(store_id)
    and (public.is_training_admin(store_id)
         or "staffId" = public.my_legacy_staff_id())
  );
drop policy if exists training_gate_insert on public."研修報告";
create policy training_gate_insert on public."研修報告"
  as restrictive for insert to authenticated
  with check (
    public.can_access_store(store_id)
    and (public.is_training_admin(store_id)
         or "staffId" = public.my_legacy_staff_id())
  );
drop policy if exists training_gate_update on public."研修報告";
create policy training_gate_update on public."研修報告"
  as restrictive for update to authenticated
  using (
    public.can_access_store(store_id)
    and (public.is_training_admin(store_id)
         or "staffId" = public.my_legacy_staff_id())
  )
  with check (
    public.can_access_store(store_id)
    and (public.is_training_admin(store_id)
         or "staffId" = public.my_legacy_staff_id())
  );
drop policy if exists store_isolation_delete on public."研修報告";
drop policy if exists training_gate_delete on public."研修報告";
create policy training_gate_delete on public."研修報告"
  as restrictive for delete to authenticated
  using (
    public.can_access_store(store_id)
    and (public.is_training_admin(store_id)
         or "staffId" = public.my_legacy_staff_id())
  );

-- ---------------------------------------------------------------------
-- 4. 権限（GRANT）の再確認: anon 全拒否、authenticated はRLSの範囲
-- ---------------------------------------------------------------------
revoke all on public."研修受講記録" from anon;
revoke all on public."委員会議事録" from anon;
revoke all on public."研修" from anon;
revoke all on public."研修報告" from anon;
grant select, insert, update, delete on public."研修受講記録" to authenticated;
grant select, insert, update, delete on public."委員会議事録" to authenticated;
grant select, insert, update, delete on public."研修" to authenticated;
grant select, insert, update, delete on public."研修報告" to authenticated;

commit;

-- =====================================================================
-- 実行前確認（読み取りのみ。本ファイルでは実行しない）
-- (0) legacy_staff_id が空の職員プロフィール（自分の行判定が効かない人）
-- select login_name, role, is_active from public.staff_profiles
-- where coalesce(trim(legacy_staff_id), '') = '';
-- ※ 在籍職員がここに出たら、スタッフ表 id を埋めてから実行する。
--
-- (0b) staffId が空の受講記録・研修報告（職員一般では扱えなくなる行）
-- select count(*) from public."研修受講記録" where coalesce("staffId", '') = '';
-- select count(*) from public."研修報告" where coalesce("staffId", '') = '';
-- =====================================================================

-- =====================================================================
-- 実行後の確認（読み取りのみ。本ファイルでは実行しない）
-- (1) 研修キーの分類
-- select key, public.setting_key_class('設定', key) as class
-- from public."設定"
-- where key like 'porte\_training\_%' escape '\'
--    or key like 'porte\_committee\_%' escape '\';
-- 期待値: courses/auto_month = training_admin、
--         records/minutes = admin。
--
-- (2) ポリシーの確認
-- select tablename, policyname, cmd, permissive
-- from pg_policies
-- where schemaname = 'public'
--   and tablename in ('研修受講記録','委員会議事録','研修','研修報告')
-- order by tablename, policyname;
--
-- (3) 実地確認（承認後、3アカウントで）:
--     職員一般: 自分の受講提出・再受講が保存でき、他人の記録・所感が
--               見えず、コース編集・議事録登録・自動配信切替が
--               保存できないこと。議事録の閲覧・印刷はできること。
--     研修管理者（役職が管理者・サビ管）: コース編集・議事録登録/削除・
--               手動受講登録・星取表の全員分表示ができること。
--     レジ用: 研修アカデミーが開けず、研修関連テーブルも読めないこと。
-- =====================================================================

-- =====================================================================
-- 切り戻し（承認後に単独実行。本ファイルでは実行しない）
-- training_gate_* を外し、store_isolation_delete を戻し、
-- 設定キー分類を修正SQL_02 の状態に戻す。
-- ※ 戻すと職員一般がコース・議事録・他人の記録を書き換えられる状態に戻る。
-- =====================================================================
-- begin;
-- drop policy if exists training_gate_select on public."研修受講記録";
-- drop policy if exists training_gate_insert on public."研修受講記録";
-- drop policy if exists training_gate_update on public."研修受講記録";
-- drop policy if exists training_gate_delete on public."研修受講記録";
-- drop policy if exists training_gate_select on public."委員会議事録";
-- drop policy if exists training_gate_insert on public."委員会議事録";
-- drop policy if exists training_gate_update on public."委員会議事録";
-- drop policy if exists training_gate_delete on public."委員会議事録";
-- drop policy if exists training_gate_select on public."研修";
-- drop policy if exists training_gate_insert on public."研修";
-- drop policy if exists training_gate_update on public."研修";
-- drop policy if exists training_gate_delete on public."研修";
-- drop policy if exists training_gate_select on public."研修報告";
-- drop policy if exists training_gate_insert on public."研修報告";
-- drop policy if exists training_gate_update on public."研修報告";
-- drop policy if exists training_gate_delete on public."研修報告";
-- do $$
-- declare t text;
-- begin
--   foreach t in array array['研修受講記録','委員会議事録','研修','研修報告']
--   loop
--     if not exists (select 1 from pg_policies where schemaname='public'
--                    and tablename=t and policyname='store_isolation_delete') then
--       execute format($f$
--         create policy store_isolation_delete on public.%I
--           as restrictive for delete to authenticated
--           using (public.can_admin_store(store_id))$f$, t);
--     end if;
--   end loop;
-- end $$;
-- -- 設定キー分類・can_read/write は修正SQL_02 の定義を再実行して戻す。
-- drop function if exists public.is_training_admin(uuid);
-- drop function if exists public.my_legacy_staff_id();
-- commit;
