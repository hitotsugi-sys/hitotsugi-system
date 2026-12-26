-- =====================================================================
-- ひとつぎ新システム 修正SQL 16: 重複データ整理＋一意インデックス再実行
-- 作成: 2026-12-26（作成のみ・未実行）
--
-- 背景:
--   * 修正SQL_14 は主要部（1〜4章）実行済みだが、5章の一意インデックスは
--     「スタッフ出欠」に (staffId, date) の重複が52件あり止まった。
--   * 修正SQL_13 は「代理受領」の (userId, serviceYearMonth) 重複で止まり、
--     トランザクション全体が巻き戻ったため、出欠・日報・設定・代理受領の
--     一意インデックスはどれも作られていない。
--   * 修正SQL_15・12・11・09・10 は実行済み（本人申告）。
--
-- 内容:
--   1章: 重複確認（読み取りのみ）。件数と、中身が同じか違うかが分かる形。
--   2章: スタッフ出欠の重複整理（統合→バックアップ退避→削除）。
--   3章: 代理受領の重複整理（統合→バックアップ退避→削除）。
--   4章: 一意インデックス再実行（SQL14の5章＋SQL13の全件）。
--        重複が残っているテーブルはそのインデックスだけ見送り、
--        他は作る（全体を巻き戻さない）。
--
-- 残す行の基準:
--   スタッフ出欠: 出勤・退勤の打刻が入っている行を優先し、次に休憩・
--     シフト・店舗が入っている行。削除前に、残す行へ他行の情報
--     （出勤は最も早い時刻、退勤は最も遅い時刻、休憩・シフト・店舗は
--     空欄なら他行の値）を統合するので、片方にしか無い打刻は消えない。
--     ※出勤・退勤とも入った行が複数あり時刻が違う場合は、統合で
--       「最も早い出勤〜最も遅い退勤」になる。1章の確認で時刻の食い違いが
--       多い場合は、実行前に内容を見て判断すること。
--   代理受領: createdAt が新しい行を優先し、次に受領日・金額が入って
--     いる行。残す行の空欄（受領日・金額）は他行の値で補う。
--     金額が食い違う場合は新しい行の金額を正とし、古い行はバックアップに残る。
--
-- バックアップ:
--   削除する行は先に「スタッフ出欠_backup_20261226」「代理受領_backup_20261226」
--   へ退避する（退避時刻と理由付き）。RLS有効・権限なしで、画面からは見えない。
--   問題が無ければ、後日この2テーブルを削除してよい（本SQLでは消さない）。
--
-- 実行順序: まず1章だけ実行して結果を見る。問題なければ2〜4章を実行する。
--   業務時間外に実行すること。実行中は打刻・代理受領の登録を止める。
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1章: 重複確認（読み取りのみ。ここだけ先に実行して結果を見る）
-- ---------------------------------------------------------------------

-- 1-1. 全体の件数（重複グループ数／余分な行数）
select 'スタッフ出欠' as tbl,
       count(*) as dup_groups,
       coalesce(sum(cnt - 1), 0) as extra_rows
from (select count(*) as cnt from public."スタッフ出欠"
      where "staffId" is not null and "date" is not null
      group by "staffId", "date" having count(*) > 1) s
union all
select '代理受領',
       count(*),
       coalesce(sum(cnt - 1), 0)
from (select count(*) as cnt from public."代理受領"
      where "userId" is not null and "serviceYearMonth" is not null
      group by "userId", "serviceYearMonth" having count(*) > 1) s
union all
select '出欠', count(*), coalesce(sum(cnt - 1), 0)
from (select count(*) as cnt from public."出欠"
      where "userId" is not null and "date" is not null
      group by "userId", "date" having count(*) > 1) s
union all
select '日報', count(*), coalesce(sum(cnt - 1), 0)
from (select count(*) as cnt from public."日報"
      where "userId" is not null and "date" is not null
      group by "userId", "date" having count(*) > 1) s
union all
select 'シフト', count(*), coalesce(sum(cnt - 1), 0)
from (select count(*) as cnt from public."シフト"
      where "staffId" is not null and "date" is not null
      group by "staffId", "date" having count(*) > 1) s
union all
select '設定', count(*), coalesce(sum(cnt - 1), 0)
from (select count(*) as cnt from public."設定"
      group by coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid), key
      having count(*) > 1) s;

-- 1-2. スタッフ出欠: グループごとに中身が同じか違うか
--      （時刻・シフトの組み合わせが1種類なら「同一内容」、複数なら「内容違い」）
select "staffId", "date", count(*) as cnt,
       count(distinct (coalesce("startTime",''), coalesce("endTime",''),
                       coalesce("breakMin",''), coalesce(shift,''))) as patterns,
       case when count(distinct (coalesce("startTime",''), coalesce("endTime",''),
                                 coalesce("breakMin",''), coalesce(shift,''))) = 1
            then '同一内容' else '内容違い（統合される）' end as kind,
       string_agg(coalesce(nullif("startTime",''),'-') || '〜' ||
                  coalesce(nullif("endTime",''),'-') || '/' ||
                  coalesce(nullif(shift,''),'-'), ' , ' order by id) as rows_detail
from public."スタッフ出欠"
where "staffId" is not null and "date" is not null
group by "staffId", "date"
having count(*) > 1
order by "date", "staffId";

-- 1-3. 代理受領: グループごとに中身が同じか違うか
select "userId", "serviceYearMonth", count(*) as cnt,
       count(distinct (coalesce("receiptDate",''), coalesce("totalCost",-1),
                       coalesce("copayAmount",-1), coalesce("proxyAmount",-1))) as patterns,
       case when count(distinct (coalesce("receiptDate",''), coalesce("totalCost",-1),
                                 coalesce("copayAmount",-1), coalesce("proxyAmount",-1))) = 1
            then '同一内容' else '内容違い（新しい行を正とする）' end as kind,
       string_agg(coalesce(nullif("receiptDate",''),'-') || '/' ||
                  coalesce("totalCost"::text,'-') || '/' ||
                  coalesce("copayAmount"::text,'-') || '/' ||
                  coalesce("proxyAmount"::text,'-') || '/' ||
                  coalesce(nullif("createdAt",''),'-'), ' , ' order by id) as rows_detail
from public."代理受領"
where "userId" is not null and "serviceYearMonth" is not null
group by "userId", "serviceYearMonth"
having count(*) > 1
order by "serviceYearMonth", "userId";

-- =====================================================================
-- ここから先は、1章の結果を見てから実行する
-- =====================================================================

-- ---------------------------------------------------------------------
-- 2章: スタッフ出欠の重複整理
-- ---------------------------------------------------------------------
begin;

-- バックアップテーブル（無ければ作る。画面・職員からは見えない形）
create table if not exists public."スタッフ出欠_backup_20261226" as
  select *, now() as _backup_at, ''::text as _backup_reason
  from public."スタッフ出欠" where false;
alter table public."スタッフ出欠_backup_20261226" enable row level security;
revoke all on public."スタッフ出欠_backup_20261226" from public, anon, authenticated;

-- 残す行を決める（打刻・情報量の多い順。同点は id の大きい方）
create temp table _keep_staff_attendance on commit drop as
select id as keep_id, "staffId", "date"
from (
  select id, "staffId", "date",
         row_number() over (
           partition by "staffId", "date"
           order by (case when coalesce("startTime",'') <> '' then 1 else 0 end
                   + case when coalesce("endTime",'')   <> '' then 1 else 0 end) desc,
                    (case when coalesce("breakMin",'')  <> '' then 1 else 0 end) desc,
                    (case when coalesce(shift,'') not in ('','休') then 1 else 0 end) desc,
                    (case when store_id is not null then 1 else 0 end) desc,
                    id desc
         ) as rn
  from public."スタッフ出欠"
  where "staffId" is not null and "date" is not null
) ranked
where rn = 1;

-- 残す行へ他行の情報を統合する
-- （出勤=最も早い時刻、退勤=最も遅い時刻、休憩/シフト/店舗=空欄なら他行の値）
update public."スタッフ出欠" k
set "startTime" = coalesce(agg.earliest_start, k."startTime"),
    "endTime"   = coalesce(agg.latest_end, k."endTime"),
    "breakMin"  = case when coalesce(k."breakMin",'') = ''
                       then agg.any_break else k."breakMin" end,
    shift       = case when coalesce(k.shift,'') in ('','休')
                       then coalesce(agg.any_shift, k.shift) else k.shift end,
    store_id    = coalesce(k.store_id, agg.any_store)
from _keep_staff_attendance keep
join (
  select "staffId", "date",
         min(nullif("startTime",'')) as earliest_start,
         max(nullif("endTime",''))   as latest_end,
         max(nullif("breakMin",''))  as any_break,
         max(case when coalesce(shift,'') not in ('','休') then shift end) as any_shift,
         max(store_id::text)::uuid   as any_store
  from public."スタッフ出欠"
  where "staffId" is not null and "date" is not null
  group by "staffId", "date"
  having count(*) > 1
) agg on agg."staffId" = keep."staffId" and agg."date" = keep."date"
where k.id = keep.keep_id;

-- 削除する行をバックアップへ退避してから削除する
insert into public."スタッフ出欠_backup_20261226"
select s.*, now(), '修正SQL16: スタッフ出欠の重複整理で削除'
from public."スタッフ出欠" s
join _keep_staff_attendance keep
  on keep."staffId" = s."staffId" and keep."date" = s."date"
where s.id <> keep.keep_id;

delete from public."スタッフ出欠" s
using _keep_staff_attendance keep
where keep."staffId" = s."staffId" and keep."date" = s."date"
  and s.id <> keep.keep_id;

commit;

-- ---------------------------------------------------------------------
-- 3章: 代理受領の重複整理
-- ---------------------------------------------------------------------
begin;

create table if not exists public."代理受領_backup_20261226" as
  select *, now() as _backup_at, ''::text as _backup_reason
  from public."代理受領" where false;
alter table public."代理受領_backup_20261226" enable row level security;
revoke all on public."代理受領_backup_20261226" from public, anon, authenticated;

-- 残す行を決める（createdAt が新しい順、次に受領日・金額が入っている順）
create temp table _keep_proxy on commit drop as
select id as keep_id, "userId", "serviceYearMonth"
from (
  select id, "userId", "serviceYearMonth",
         row_number() over (
           partition by "userId", "serviceYearMonth"
           order by coalesce(nullif("createdAt",''), '') desc,
                    (case when coalesce("receiptDate",'') <> '' then 1 else 0 end) desc,
                    (case when "totalCost"   is not null then 1 else 0 end
                   + case when "copayAmount" is not null then 1 else 0 end
                   + case when "proxyAmount" is not null then 1 else 0 end) desc,
                    id desc
         ) as rn
  from public."代理受領"
  where "userId" is not null and "serviceYearMonth" is not null
) ranked
where rn = 1;

-- 残す行の空欄を他行の値で補う（金額が入っている場合は残す行を正とする）
update public."代理受領" k
set "receiptDate" = case when coalesce(k."receiptDate",'') = ''
                         then agg.any_receipt else k."receiptDate" end,
    "totalCost"   = coalesce(k."totalCost", agg.any_total),
    "copayAmount" = coalesce(k."copayAmount", agg.any_copay),
    "proxyAmount" = coalesce(k."proxyAmount", agg.any_proxy)
from _keep_proxy keep
join (
  select "userId", "serviceYearMonth",
         max(nullif("receiptDate",'')) as any_receipt,
         max("totalCost")   as any_total,
         max("copayAmount") as any_copay,
         max("proxyAmount") as any_proxy
  from public."代理受領"
  where "userId" is not null and "serviceYearMonth" is not null
  group by "userId", "serviceYearMonth"
  having count(*) > 1
) agg on agg."userId" = keep."userId"
     and agg."serviceYearMonth" = keep."serviceYearMonth"
where k.id = keep.keep_id;

insert into public."代理受領_backup_20261226"
select p.*, now(), '修正SQL16: 代理受領の重複整理で削除'
from public."代理受領" p
join _keep_proxy keep
  on keep."userId" = p."userId"
 and keep."serviceYearMonth" = p."serviceYearMonth"
where p.id <> keep.keep_id;

delete from public."代理受領" p
using _keep_proxy keep
where keep."userId" = p."userId"
  and keep."serviceYearMonth" = p."serviceYearMonth"
  and p.id <> keep.keep_id;

commit;

-- ---------------------------------------------------------------------
-- 4章: 一意インデックス再実行（SQL14の5章＋SQL13の全件）
--      重複が残っているものは見送って通知し、他は作る
-- ---------------------------------------------------------------------
do $$
declare
  spec record;
  n_dup bigint;
begin
  for spec in
    select * from (values
      ('fix14_staff_attendance_staff_date_uidx', 'スタッフ出欠',
       'create unique index if not exists fix14_staff_attendance_staff_date_uidx on public."スタッフ出欠" ("staffId", "date")',
       'select count(*) from (select 1 from public."スタッフ出欠" where "staffId" is not null and "date" is not null group by "staffId", "date" having count(*) > 1) s'),
      ('fix14_shift_staff_date_uidx', 'シフト',
       'create unique index if not exists fix14_shift_staff_date_uidx on public."シフト" ("staffId", "date")',
       'select count(*) from (select 1 from public."シフト" where "staffId" is not null and "date" is not null group by "staffId", "date" having count(*) > 1) s'),
      ('uq_attendance_user_date', '出欠',
       'create unique index if not exists uq_attendance_user_date on public."出欠" ("userId", "date")',
       'select count(*) from (select 1 from public."出欠" where "userId" is not null and "date" is not null group by "userId", "date" having count(*) > 1) s'),
      ('uq_daily_user_date', '日報',
       'create unique index if not exists uq_daily_user_date on public."日報" ("userId", "date")',
       'select count(*) from (select 1 from public."日報" where "userId" is not null and "date" is not null group by "userId", "date" having count(*) > 1) s'),
      ('uq_settings_key', '設定',
       'create unique index if not exists uq_settings_key on public."設定" ((coalesce(store_id, ''00000000-0000-0000-0000-000000000000''::uuid)), key)',
       'select count(*) from (select 1 from public."設定" group by coalesce(store_id, ''00000000-0000-0000-0000-000000000000''::uuid), key having count(*) > 1) s'),
      ('uq_proxy_user_month', '代理受領',
       'create unique index if not exists uq_proxy_user_month on public."代理受領" ("userId", "serviceYearMonth")',
       'select count(*) from (select 1 from public."代理受領" where "userId" is not null and "serviceYearMonth" is not null group by "userId", "serviceYearMonth" having count(*) > 1) s')
    ) as t(idx_name, tbl, ddl, dup_query)
  loop
    if to_regclass('public.' || quote_ident(spec.tbl)) is null then
      raise notice '% テーブルが無いため % を見送ります', spec.tbl, spec.idx_name;
      continue;
    end if;
    execute spec.dup_query into n_dup;
    if n_dup > 0 then
      raise notice '% に重複が % 件残っているため % を見送ります（1章で確認して整理後に再実行）',
        spec.tbl, n_dup, spec.idx_name;
      continue;
    end if;
    execute spec.ddl;
    raise notice '% を作成しました（既存の場合はそのまま）', spec.idx_name;
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- 実行後の確認（読み取りのみ）
-- ---------------------------------------------------------------------
-- 重複が0件になったか（1-1を再実行）
-- バックアップ件数:
-- select count(*) from public."スタッフ出欠_backup_20261226";
-- select count(*) from public."代理受領_backup_20261226";
-- インデックス一覧:
-- select indexname from pg_indexes
-- where schemaname = 'public'
--   and indexname in ('fix14_staff_attendance_staff_date_uidx',
--                     'fix14_shift_staff_date_uidx',
--                     'uq_attendance_user_date', 'uq_daily_user_date',
--                     'uq_settings_key', 'uq_proxy_user_month')
-- order by indexname;
--
-- 切り戻し（必要な場合のみ、承認後に単独実行）:
--   バックアップテーブルから削除行を戻し、統合で変わった残存行は
--   画面で直す。インデックスは drop index if exists ... で外せる。
--   バックアップテーブル自体の削除は、問題が無いことを確認してから
--   別途行う（本SQLでは消さない）。
