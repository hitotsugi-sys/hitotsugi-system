-- 修正SQL_13_Porte本体.sql（作成のみ・未実行）
-- 目的: 出欠・日報の同時保存で重複行ができないよう一意制約を付ける。
-- 実行前に、まず下の重複確認SELECTを実行し、結果が0件であることを確認すること。
-- 重複がある状態でCREATE UNIQUE INDEXを実行するとエラーになる（データは壊れない）。
-- 重複がある場合は、画面側の統合表示で内容を確認してから手作業で整理すること。
-- 出欠・日報の一意インデックスは本SQL（修正SQL_13）が正で、修正SQL_14では作らない
-- （重複作成を避けるため。SQL_14側にはその旨の注記あり）。

-- 0) 前提チェック（対象テーブル・列が無ければ全体を止める）
do $$
declare
  spec record;
begin
  for spec in
    select * from (values
      ('出欠', 'userId'), ('出欠', 'date'),
      ('日報', 'userId'), ('日報', 'date'),
      ('設定', 'key'), ('設定', 'store_id'),
      ('代理受領', 'userId'), ('代理受領', 'serviceYearMonth')
    ) as t(tbl, col)
  loop
    if to_regclass('public.' || quote_ident(spec.tbl)) is null then
      raise exception '% テーブルがありません（修正SQL_13は全体を中止します）', spec.tbl;
    end if;
    if not exists (select 1 from information_schema.columns
                   where table_schema = 'public' and table_name = spec.tbl
                     and column_name = spec.col) then
      raise exception '%.% 列がありません（修正SQL_13は全体を中止します）', spec.tbl, spec.col;
    end if;
  end loop;
end $$;

-- 1) 重複確認（結果が返ったら先に整理する）
select "userId", "date", count(*) as cnt
from public."出欠"
group by "userId", "date"
having count(*) > 1;

select "userId", "date", count(*) as cnt
from public."日報"
group by "userId", "date"
having count(*) > 1;

-- 設定は店舗ごとに同じキーが有り得るため (store_id, key) で見る
select store_id, key, count(*) as cnt
from public."設定"
group by store_id, key
having count(*) > 1;

select "userId", "serviceYearMonth", count(*) as cnt
from public."代理受領"
group by "userId", "serviceYearMonth"
having count(*) > 1;

-- 2) 一意インデックス（重複0件を確認してから実行。途中失敗時は全体を巻き戻す）
begin;

create unique index if not exists uq_attendance_user_date
  on public."出欠" ("userId", "date");

create unique index if not exists uq_daily_user_date
  on public."日報" ("userId", "date");

-- key 単独ではなく店舗＋キー（2店舗目で同じキーが作れなくなるため。
-- store_id が NULL の行同士も重複として扱う）
create unique index if not exists uq_settings_key
  on public."設定" ((coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid)), key);

create unique index if not exists uq_proxy_user_month
  on public."代理受領" ("userId", "serviceYearMonth");

commit;

-- 備考:
-- ・画面側は一意制約違反（duplicate/unique）を検知して既存行の更新に切り替える実装済み。
-- ・設定JSONの同時編集は画面側の三方向マージ＋条件付き更新で競合検知する。
--   本SQLの uq_settings_key は「同じキーの行が2つできる」事故の防止用。
-- ・BMI測定テーブルがある場合は、同一利用者・同一月の二重登録防止として次も検討:
--   create unique index if not exists uq_bmi_user_month
--     on public."BMI測定" ("userId", (left(date::text, 7)));
--   （date列の型を確認してから実行すること）
