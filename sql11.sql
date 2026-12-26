-- =====================================================================
-- 修正SQL_11_認証権限.sql
-- 目的: 認証fail-closed化（画面側修正）に合わせて、DB側の前提を確認し、
--       anon（未ログイン）からの直接参照を締める。
-- 対象: staff_profiles / staff_stores / stores / menu_settings / 「スタッフ」
-- 注意:
--   * このSQLは作成のみ。実行は本人の承認後に Supabase SQL Editor で行う。
--   * 個人名・PIN・パスワードは出力しない（件数と役割・店舗数だけ）。
--   * 画面側は、プロフィール無し・is_active=false・役割不正・取得失敗・
--     所属店舗なし（本部を除く）ではログインできない形に変更済み。
--     そのため実行前に下の「1. 事前確認」で不足が無いことを必ず見ること。
--     特にレジ用アカウントの staff_profiles（role='register', is_active=true）と
--     staff_stores（所属店舗）が無いと、レジ用でログインできなくなる。
-- =====================================================================
-- 前提: 店舗分離RLS設計SQL実行済みで、判定関数
--       public.can_access_store(uuid) / public.can_admin_store(uuid) があること。
--       無い場合は下のチェックで例外を出し、このSQL全体を中止する
--       （menu_settingsポリシー作成だけ失敗して前半が適用される形にしない）。

-- ---------------------------------------------------------------------
-- 0. 前提チェック（無ければ全体を止める）
-- ---------------------------------------------------------------------
do $$
begin
  if to_regprocedure('public.can_access_store(uuid)') is null
     or to_regprocedure('public.can_admin_store(uuid)') is null then
    raise exception 'can_access_store(uuid) / can_admin_store(uuid) がありません。店舗分離RLS設計SQLを先に実行してください（修正SQL_11は全体を中止します）';
  end if;
end $$;

-- legacy_staff_id 列の自己補完（修正SQL_09未実行でも事前確認が
-- 「column legacy_staff_id does not exist」で落ちないため。中身の補完は別途）
alter table public.staff_profiles
  add column if not exists legacy_staff_id text;

-- ---------------------------------------------------------------------
-- 1. 事前確認（読み取りのみ。ここだけ先に実行して結果を見る）
-- ---------------------------------------------------------------------
-- 1-1. 役割ごとのプロフィール件数（有効／無効）
select role, is_active, count(*) as profiles
from public.staff_profiles
group by role, is_active
order by role, is_active;

-- 1-2. ログインできなくなるプロフィールの件数
--      （所属店舗なしの本部以外／旧スタッフIDなしの職員・管理者）
select
  (select count(*) from public.staff_profiles sp
    where sp.is_active and sp.role <> 'hq'
      and not exists (select 1 from public.staff_stores ss where ss.staff_id = sp.id)
  ) as active_without_store,
  (select count(*) from public.staff_profiles sp
    where sp.is_active and sp.role in ('staff', 'store_admin')
      and (sp.legacy_staff_id is null or sp.legacy_staff_id = '')
  ) as active_staff_without_legacy_id,
  (select count(*) from public.staff_profiles sp
    where sp.is_active and sp.role = 'register'
  ) as active_register_profiles;

-- 1-3. 所属店舗が複数あるプロフィールの件数
--      （画面側は店舗を特定できないため、管理設定の保存を止める。
--        複数店舗の運用を始める前に店舗選択UIが必要）
select count(*) as profiles_with_multiple_stores
from (
  select staff_id from public.staff_stores
  group by staff_id having count(*) > 1
) t;

-- 1-4. 有効な店舗の件数（本部で所属が無い場合、1店舗だけなら画面側で特定できる）
select count(*) as active_stores from public.stores where is_active;

-- 1-5. 名簿RPCが password 列を返していないか（false であること）
select case when to_regprocedure('public.list_staff_names()') is null then null
            else (pg_get_functiondef('public.list_staff_names()'::regprocedure) ilike '%password%')
       end as roster_rpc_mentions_password;

-- 1-6. 「スタッフ」表への anon / authenticated の直接権限の現状
select grantee, privilege_type
from information_schema.role_table_grants
where table_schema = 'public' and table_name = 'スタッフ'
  and grantee in ('anon', 'authenticated')
order by grantee, privilege_type;

-- ---------------------------------------------------------------------
-- 2. anon（未ログイン）の直接参照を締める
--    ログイン前の名簿取得は list_staff_names RPC（security definer）だけを使う。
--    テーブル直接参照は未ログインには不要。
-- ---------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['staff_profiles', 'staff_stores', 'stores', 'menu_settings', 'スタッフ']
  loop
    if to_regclass('public.' || quote_ident(t)) is not null then
      execute format('revoke all on public.%I from anon', t);
      execute format('alter table public.%I enable row level security', t);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- 3. menu_settings のRLSを再確認する（参照=所属店舗、書き込み=その店舗の管理者）
--    既存ポリシーを同じ内容で作り直す（冪等）。
-- ---------------------------------------------------------------------
do $$
begin
  if to_regclass('public.menu_settings') is null then
    raise notice 'menu_settings が無いためスキップ（メニュー設定テーブルSQLを先に実行）';
    return;
  end if;

  drop policy if exists menu_settings_select on public.menu_settings;
  create policy menu_settings_select on public.menu_settings
    for select to authenticated
    using (public.can_access_store(store_id));

  drop policy if exists menu_settings_insert on public.menu_settings;
  create policy menu_settings_insert on public.menu_settings
    for insert to authenticated
    with check (public.can_admin_store(store_id));

  drop policy if exists menu_settings_update on public.menu_settings;
  create policy menu_settings_update on public.menu_settings
    for update to authenticated
    using (public.can_admin_store(store_id))
    with check (public.can_admin_store(store_id));

  drop policy if exists menu_settings_delete on public.menu_settings;
  create policy menu_settings_delete on public.menu_settings
    for delete to authenticated
    using (public.can_admin_store(store_id));

  revoke all on public.menu_settings from anon;
  grant select, insert, update, delete on public.menu_settings to authenticated;
end $$;

-- ---------------------------------------------------------------------
-- 4. 実行後確認（読み取りのみ）
-- ---------------------------------------------------------------------
select tablename, rowsecurity
from pg_tables
where schemaname = 'public'
  and tablename in ('staff_profiles', 'staff_stores', 'stores', 'menu_settings', 'スタッフ')
order by tablename;

select policyname, cmd, roles
from pg_policies
where schemaname = 'public' and tablename = 'menu_settings'
order by policyname;

-- ---------------------------------------------------------------------
-- 5. SQLでは設定できない分（Supabaseダッシュボード側の手順メモ）
-- ---------------------------------------------------------------------
-- PINは4桁（1万通り）しかないため、画面側の試行制限だけでは不十分。
-- 画面側は「5回失敗で5分、以降10分・20分・最大30分」止めるが、
-- 端末の保存を消す／Auth APIを直接叩く相手には効かない。次を確認すること。
--
-- (a) Authentication のレート制限（Rate Limits）:
--     サインイン（token）エンドポイントの制限が有効か、許容回数が
--     運用に合っているか確認する。短時間に大量のPIN試行ができない値にする。
-- (b) Authentication のセッション設定（Sessions）:
--     画面側の期限（レジ用は絶対16時間／職員・保持なしは無操作30分・絶対16時間／
--     保持ありは無操作72時間・絶対7日）と
--     矛盾しないよう、Auth側の timebox / inactivity timeout の設定を確認する。
--     Auth側を短くすると画面側より先に切れて再ログインが増える。
-- (c) 攻撃対策（Attack Protection / CAPTCHA）:
--     有効化するとログイン画面側の対応が別途必要になるため、
--     有効にする場合は画面修正とセットで判断する（このSQLでは触らない）。
-- (d) 退職・異動時:
--     staff_profiles.is_active=false にするだけでも画面側・RLS側で止まるが、
--     Authユーザー自体の停止（ban／削除）も合わせて行うのが確実。
-- (e) 「スタッフ」表の password 列:
--     名簿RPCは返さない形になっている（1-5で確認）。
--     authenticated へのテーブル単位SELECTが残っている場合、管理者以外の
--     職員が直接クエリで password 列を読めるかはRLSポリシー次第。
--     列単位で剥がすにはテーブル単位SELECTを剥がして password 以外の列へ
--     付け替える必要があり、スタッフ管理画面の取得方法に影響し得るため、
--     このSQLでは実行せず、1-6の結果とポリシーを見てから別途判断する。
