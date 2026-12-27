# 旧システムコピー（手順1: 旧システムを移す）

方針変更（2026-12-25アツシ指示）: 旧システムと全く一緒にして、変更分は削除。
手順は 1.旧システムを移す 2.修正 3.完成。

- このフォルダは会社のPCの Porte / DagashiShop-main を読み取りのみでコピーしたもの。旧システム自体は変更していない。
- 新しく作った24画面版（../app/）は削除せず分けて保持するが、変更分は採用しない。
- 除外: temp_chrome_*、scratch、体験利用報告書docx（バイナリ）。
- 公開対象から外した不要ファイル（2026-12-27）: test_server.js / gas_code.js / ai-config.js（プレースホルダ）/ 旧SQL・仕様メモ / 旧README。porte-sample.csv は氏名がダミーか本人確認が済むまで残す。
- キー・接続情報ファイル（Porte/ai-config.js、Porte/supabase-config.js、Porte/bento/config.js、DagashiShop-main/supabase-config.js）は値をコピーせずプレースホルダ版を置いた。
- Porte/index.html と DagashiShop-main/regi-standalone.html に埋め込まれていたキーらしき文字列は REDACTED_KEY_PLACEHOLDER に置換した（この2ファイルだけ旧と完全同一ではない）。
- それ以外のファイルは取得時サイズとコピー先サイズが全件一致。

## 同一性確認方法
会社のPC側で各ファイルのサイズ（files.list）と、このフォルダのサイズを照合する。より厳密にはハッシュ比較が必要だが、PC側でハッシュを取る手段がないためサイズ一致で確認した。
