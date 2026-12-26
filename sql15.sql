-- =====================================================================
-- ひとつぎ新システム 修正SQL 15: HACCP・お弁当・個別支援計画のDB側ガード
-- 作成: 2026-12-26（全画面点検グループ5。未実行・作成のみ）
--
-- 背景:
--   設定テーブルの haccp_* / bento_* キーは分類 record のため、
--   レジ用アカウントでも全体JSONを読み書きできる（現場記録・注文に必要）。
--   しかし全体JSON更新では「記録の追加」と「記録の削除・マスタ初期化」を
--   RLSだけでは区別できない。画面側ではレジ用の管理タブ・削除・マスタ変更を
--   止めたが、DB側でも同じ制限を掛ける。
--
-- 対策:
--   1. 設定テーブルに BEFORE INSERT/UPDATE/DELETE トリガーを追加し、
--      レジ用（is_register かつ職員でない）の書き込みを次に限る。
--        - HACCPマスタ（豆・受入先）／本日のメニュー: 変更不可
--        - HACCP記録JSON: 既存記録の削除・変更不可（追加のみ）。
--          ※月次点検の同月上書きもレジ用では不可になる（職員で行う）
--        - お弁当マスタ: 在庫（stock/lots）以外の変更・商品の追加削除不可
--          （注文時の在庫減算は維持）
--        - お弁当利用者リスト: 空化・利用者の削除不可
--        - 注文履歴: 既存履歴の削除不可
--        - 日別注文: 過去日の変更・日付自体の削除不可
--        - haccp_* / bento_* キー行自体の削除不可
--   2. 個別支援計画テーブルにトリガーを追加し、userId がある場合は
--      利用者マスタに存在し、氏名が一致し、退所・利用終了でないことを
--      DB側でも確認する（画面側チェックの二重化）。
--
-- 前提:
--   * 権限分離RLS設計SQL・修正SQL_01・02 実行済み
--     （is_register() / is_staff_or_admin() があること）
--   * 設定.value はJSON文字列、個別支援計画・利用者テーブルがあること
--   * 研修権限は修正SQL_09（未実行）で扱うため本SQLには含めない
--
-- 実行はアツシ承認後・業務時間外。実行前にバックアップを取り、
-- 画面側修正版を公開してから実行すること。
-- 実行後の確認: レジ用でHACCP記録の追加・お弁当注文ができること、
-- レジ用で記録削除・マスタ変更がDBエラーになること、
-- 職員で従来どおり削除・マスタ変更・月次上書きができること。
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 0. 前提チェック（無ければ止める）
-- ---------------------------------------------------------------------
do $$
begin
  if to_regclass('public."設定"') is null
     or to_regclass('public."個別支援計画"') is null
     or to_regclass('public."利用者"') is null then
    raise exception '設定 / 個別支援計画 / 利用者 テーブルが不足しています';
  end if;
  if to_regprocedure('public.is_register()') is null
     or to_regprocedure('public.is_staff_or_admin()') is null then
    raise exception 'is_register() / is_staff_or_admin() がありません（権限分離SQL未実行）';
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 1. 設定JSON: レジ用の書き込み制限トリガー
-- ---------------------------------------------------------------------
create or replace function public.guard_setting_register_write()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old jsonb;
  v_new jsonb;
  v_elem jsonb;
  v_id text;
  v_today date := (now() at time zone 'Asia/Tokyo')::date;
  v_date_key text;
begin
  -- 職員・管理者は従来どおり。レジ用だけ制限する
  if public.is_staff_or_admin() or not public.is_register() then
    return coalesce(new, old);
  end if;

  if tg_op = 'DELETE' then
    if old.key like 'haccp\_%' escape '\' or old.key like 'bento\_%' escape '\' then
      raise exception 'レジ用では記録データを削除できません';
    end if;
    return old;
  end if;

  -- マスタ・本日のメニューはレジ用では作成・変更不可
  if new.key in ('haccp_bean_origins', 'haccp_suppliers',
                 'bento_todays_menu', 'bento_todays_menu_date') then
    raise exception 'レジ用ではマスタ・メニューを変更できません';
  end if;

  if tg_op = 'INSERT' then
    if new.key = 'bento_master' then
      raise exception 'レジ用ではお弁当マスタを作成できません';
    end if;
    return new;
  end if;

  -- UPDATE: 対象キー以外はそのまま
  if new.key not like 'haccp\_%' escape '\'
     and new.key not like 'bento\_%' escape '\' then
    return new;
  end if;

  begin
    v_old := nullif(old.value, '')::jsonb;
    v_new := nullif(new.value, '')::jsonb;
  exception when others then
    raise exception '記録データの形式が不正なため保存できません';
  end;

  -- お弁当マスタ: 在庫以外は変更不可、商品の追加・削除不可
  if new.key = 'bento_master' then
    if jsonb_typeof(v_old) <> 'array' or jsonb_typeof(v_new) <> 'array' then
      raise exception 'お弁当マスタの形式が不正です';
    end if;
    if (select count(*) from jsonb_array_elements(v_old))
       <> (select count(*) from jsonb_array_elements(v_new)) then
      raise exception 'レジ用ではお弁当の追加・削除はできません';
    end if;
    for v_elem in select value from jsonb_array_elements(v_old) loop
      v_id := v_elem ->> 'id';
      if not exists (
        select 1 from jsonb_array_elements(v_new) n
        where n ->> 'id' = v_id
          and (n - 'stock' - 'lots') = (v_elem - 'stock' - 'lots')
      ) then
        raise exception 'レジ用では在庫以外のマスタ変更はできません';
      end if;
    end loop;
    return new;
  end if;

  -- 日別注文: 過去日は変更不可、日付自体の削除不可
  if new.key = 'bento_daily_orders' then
    if jsonb_typeof(v_old) <> 'object' or jsonb_typeof(v_new) <> 'object' then
      raise exception '日別注文データの形式が不正です';
    end if;
    for v_date_key in select jsonb_object_keys(v_old) loop
      if not (v_new ? v_date_key) then
        raise exception 'レジ用では注文データを削除できません';
      end if;
      if v_date_key ~ '^\d{4}-\d{2}-\d{2}$'
         and v_date_key::date < v_today
         and (v_new -> v_date_key) <> (v_old -> v_date_key) then
        raise exception 'レジ用では過去日の注文を変更できません';
      end if;
    end loop;
    return new;
  end if;

  -- 配列JSON（HACCP記録・利用者リスト・注文履歴）:
  -- 既存要素の削除を禁止する。HACCP記録は内容変更も禁止（追加のみ）。
  if jsonb_typeof(v_old) = 'array' then
    if jsonb_typeof(v_new) <> 'array' then
      raise exception '記録データの形式が不正です';
    end if;
    if new.key = 'bento_porte_users'
       and jsonb_array_length(v_old) > 0
       and jsonb_array_length(v_new) = 0 then
      raise exception 'レジ用では利用者リストを空にできません';
    end if;
    for v_elem in select value from jsonb_array_elements(v_old) loop
      v_id := v_elem ->> 'id';
      if v_id is not null then
        if new.key like 'haccp\_%' escape '\' then
          if not exists (
            select 1 from jsonb_array_elements(v_new) n where n = v_elem
          ) then
            raise exception 'レジ用では既存のHACCP記録を削除・変更できません（追加のみ可能です）';
          end if;
        else
          if not exists (
            select 1 from jsonb_array_elements(v_new) n where n ->> 'id' = v_id
          ) then
            raise exception 'レジ用では既存データを削除できません';
          end if;
        end if;
      else
        if not exists (
          select 1 from jsonb_array_elements(v_new) n where n = v_elem
        ) then
          raise exception 'レジ用では既存データを削除できません';
        end if;
      end if;
    end loop;
  end if;

  return new;
end;
$$;

revoke all on function public.guard_setting_register_write() from public;
revoke all on function public.guard_setting_register_write() from anon;

drop trigger if exists guard_setting_register_write on public."設定";
create trigger guard_setting_register_write
  before insert or update or delete on public."設定"
  for each row execute function public.guard_setting_register_write();

comment on function public.guard_setting_register_write() is
  '修正SQL15: レジ用の設定JSON書き込みを記録追加・注文・在庫減算に限る';

-- ---------------------------------------------------------------------
-- 2. 個別支援計画: 利用者ID・氏名・在籍のDB側確認
-- ---------------------------------------------------------------------
create or replace function public.guard_support_plan_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user record;
  v_today date := (now() at time zone 'Asia/Tokyo')::date;
begin
  if new."userId" is null or btrim(new."userId") = '' then
    return new; -- 手動入力（新規利用者）は画面側の確認に委ねる
  end if;

  select id, name, "userStatus", "enrollDate", "endDate"
    into v_user
    from public."利用者"
   where id::text = new."userId"::text;

  if not found then
    raise exception '個別支援計画の利用者が見つかりません';
  end if;

  if regexp_replace(coalesce(v_user.name, ''), '[\s　]+', '', 'g')
     <> regexp_replace(regexp_replace(coalesce(new."userName", ''), '\s*様\s*$', ''), '[\s　]+', '', 'g') then
    raise exception '個別支援計画の氏名が利用者マスタと一致しません';
  end if;

  if v_user."enrollDate" is not null
     and left(v_user."enrollDate"::text, 10) > v_today::text then
    raise exception '個別支援計画の対象者は利用開始前です';
  end if;
  if v_user."endDate" is not null
     and left(v_user."endDate"::text, 10) < v_today::text then
    raise exception '個別支援計画の対象者は退所・利用終了しています';
  end if;
  if v_user."endDate" is null
     and coalesce(v_user."userStatus", '') in
         ('利用終了', '退所', '終了', '契約終了', '非アクティブ', '無効', '削除') then
    raise exception '個別支援計画の対象者は退所・利用終了しています';
  end if;

  return new;
end;
$$;

revoke all on function public.guard_support_plan_user() from public;
revoke all on function public.guard_support_plan_user() from anon;

drop trigger if exists guard_support_plan_user on public."個別支援計画";
create trigger guard_support_plan_user
  before insert or update on public."個別支援計画"
  for each row execute function public.guard_support_plan_user();

comment on function public.guard_support_plan_user() is
  '修正SQL15: 個別支援計画の利用者ID・氏名一致と在籍をDB側でも確認する';

commit;

-- =====================================================================
-- 確認用（実行後に手で見る。コメントのまま）
-- select tgname from pg_trigger
--  where tgname in ('guard_setting_register_write', 'guard_support_plan_user');
-- 切り戻し:
-- drop trigger if exists guard_setting_register_write on public."設定";
-- drop trigger if exists guard_support_plan_user on public."個別支援計画";
-- drop function if exists public.guard_setting_register_write();
-- drop function if exists public.guard_support_plan_user();
-- =====================================================================
