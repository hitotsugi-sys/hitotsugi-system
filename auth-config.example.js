// auth-config.example.js
// 実装時に auth-config.js へコピーし、新Supabaseの Project URL と anon key を設定する。
// anon key は公開前提の鍵。service_role キーや各アカウントのパスワードは絶対に書かない。
window.HITOTSUGI_AUTH_CONFIG = {
  supabaseUrl: '',
  supabaseAnonKey: '',

  // レジ用（閲覧者）だけAuthアカウント。ID「USER」はこのメールへ変換される。
  // 職員は名前+PIN方式で、実接続時にスタッフ表から名簿を読みPINを照合する。
  accountEmails: {
    register: 'user@hitotsugi.local' // 閲覧者（レジ用）作成済み
  },
  staffTable: 'スタッフ',

  // 未ログイン・権限不足のときに戻すTOP。相対パスは各ページ側で上書きできる。
  loginPage: 'index.html',

  // 共通タブレットで職員セッションを放置しないための目安。
  // 実装時に現場運用に合わせて調整する。
  staffIdleLimitMs: 30 * 60 * 1000,
  registerMaxSessionMs: 16 * 60 * 60 * 1000
};
