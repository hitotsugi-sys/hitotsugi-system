// 新Supabase実接続設定（2026-12-25差し替え）。公開反映は未実施。
// anon keyは公開前提。service_role・パスワード・PINは書かない。
window.HITOTSUGI_AUTH_CONFIG={
 dummyMode:false,
 supabaseUrl:'https://lqgmcdrvhvyvtbwtkmbf.supabase.co', supabaseAnonKey:'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImxxZ21jZHJ2aHZ5dnRid3RrbWJmIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTgwNDkwMzYsImV4cCI6MjExMzYyNTAzNn0.IHis-g4nI1tsmMhjRCqQRGkeon524KEpWB2FuRpyAmM',
 // 裏ログイン: 職員 staff-<スタッフID>@hitotsugi.local / hitotsugi-<PIN>、
 // レジ用 user@hitotsugi.local / hitotsugi-<PIN>。PIN自体は書かない。
 // ダミーモードは職員・レジ用とも任意の4桁で通る。
 pinPasswordPrefix:'hitotsugi-',
 registerEmail:'user@hitotsugi.local',
 accountEmails:{register:'user@hitotsugi.local'},
 staffTable:'スタッフ',
 // ダミー名簿（名前と役職だけ。PINは持たない）
 dummyStaff:[
  {id:'dummy-staff-1',name:'職員A',role:'サービス管理責任者'},
  {id:'dummy-staff-2',name:'職員B',role:'生活支援員'},
  {id:'dummy-staff-3',name:'職員C',role:'職業指導員'}
 ],
 loginPage:'index.html', /* セッション期限はauth-guard.js内の固定値 */
 // 未締め警告から除外する日（別日で売上を上げている日）。足す場合はここに追加する。
 unclosedExcludedDates:['2026-04-07','2026-04-12','2026-08-18']
};
