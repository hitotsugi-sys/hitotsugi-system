
/* auth-guard.js - 新システム共通ログインガード
 画面は職員名／レジ用カード＋4桁PIN。裏側はSupabase Authログイン:
   職員: staff-<スタッフID>@hitotsugi.local / hitotsugi-<PIN>
   レジ用: user@hitotsugi.local / hitotsugi-<PIN>
 PIN・パスワードはコードに書かない（接頭辞だけ設定に持つ）。
 dummyMode:true は localhost 等のローカル検証時だけ有効で、検証用PINの
 設定が無い場合はログインできない（任意PINでは通さない）。 */
(function(global){'use strict';
var ROLE={register:1,staff:2,admin:3},PERSIST='hitotsugi_auth_persist',DEVICE='hitotsugi_device_type',START='hitotsugi_auth_started_at',ACT='hitotsugi_auth_last_activity_at',DUMMY='hitotsugi_dummy_session',STAFF='hitotsugi_staff_session',PINLOCK='hitotsugi_pin_lock_';
var client=null,clientPersist=null,profile=null,staffCache=null,tokenCache=null,tokenExp=0,watchTimer=null,watchTick=0,watchFails=0,currentDefinitiveInvalid=false,pinLockMemory={};
/* Porte/supabase-adapter.js の var supabase（クライアント）が window.supabase（ライブラリ）を上書きするため、読み込み時点で createClient を保持する */
var libCreateClient=(global.supabase&&global.supabase.createClient)||null;
function cfg(){return global.HITOTSUGI_AUTH_CONFIG||{}}
function dummy(){if(cfg().dummyMode!==true)return false;
 /* 本番ドメインで誤って dummyMode:true になっても任意PINで入らせない */
 try{var h=(global.location&&global.location.hostname)||'';
  return h==='localhost'||h==='127.0.0.1'||h==='::1'||h===''||/\.local$/.test(h)}catch(e){return false}}
function configured(){var c=cfg();if(!libCreateClient&&global.supabase&&global.supabase.createClient)libCreateClient=global.supabase.createClient;return dummy()||!!(c.supabaseUrl&&c.supabaseAnonKey&&libCreateClient)}
function pinPassword(pin){return (cfg().pinPasswordPrefix||'hitotsugi-')+String(pin||'')}
function withTimeout(promise,ms){return Promise.race([Promise.resolve(promise),
 new Promise(function(_,reject){setTimeout(function(){reject(new Error('timeout'))},ms||8000)})])}
/* 名前検索の共通正規化: NFKC・小文字化・空白除去・カタカナ→ひらがな・
   長音除去・小さい文字→大きい文字。入力と対象の両方に掛ける。 */
function normalizeSearchText(text){var s=String(text==null?'':text).normalize('NFKC').toLowerCase().replace(/[\s\u3000]+/g,'');
 var small={'ぁ':'あ','ぃ':'い','ぅ':'う','ぇ':'え','ぉ':'お','っ':'つ','ゃ':'や','ゅ':'ゆ','ょ':'よ','ゎ':'わ','ゕ':'か','ゖ':'け'};
 var out='';for(var i=0;i<s.length;i++){var ch=s.charAt(i),code=ch.charCodeAt(0);
  if(code>=0x30A1&&code<=0x30F6)ch=String.fromCharCode(code-0x60);
  if(ch==='ー')continue;if(ch==='ゔ')ch='う';if(small[ch])ch=small[ch];out+=ch}return out}
function matchesSearchText(query){var q=normalizeSearchText(query);if(!q)return true;
 for(var i=1;i<arguments.length;i++){if(normalizeSearchText(arguments[i]).indexOf(q)>=0)return true}return false}
function registerEmail(){return cfg().registerEmail||(cfg().accountEmails||{}).register||'user@hitotsugi.local'}
function staffEmail(id){return 'staff-'+String(id||'')+'@hitotsugi.local'}
function detectDevice(){try{var v=localStorage.getItem(DEVICE);if(v==='pc'||v==='tablet')return v}catch(e){}
 var touch=(navigator.maxTouchPoints||0)>0, w=Math.min(screen.width||9999,screen.height||9999);
 return (touch&&w<=1024)?'tablet':'pc'}
function setDeviceType(t){try{localStorage.setItem(DEVICE,t)}catch(e){} return t}
function defaultRemember(){return detectDevice()==='pc'}
function persistPref(){try{var v=localStorage.getItem(PERSIST);if(v==='1')return true;if(v==='0')return false}catch(e){} return defaultRemember()}
function setPersist(r){try{localStorage.setItem(PERSIST,r?'1':'0')}catch(e){}}
function backing(r){return r?localStorage:sessionStorage}
/* PIN試行制限（画面側）。端末内保存のため、保存を消す・APIを直接叩く相手には効かない。
   本命はSupabase Auth側のレート制限設定（修正SQL_11の手順メモ参照）。 */
function pinLockId(kind,id){return PINLOCK+kind+'_'+String(id||'').replace(/[^A-Za-z0-9_-]/g,'_')}
function readPinLock(kind,id){var k=pinLockId(kind,id);
 try{var raw=localStorage.getItem(k);if(raw)return JSON.parse(raw)}catch(e){}
 return pinLockMemory[k]||null}
function writePinLock(kind,id,v){var k=pinLockId(kind,id);pinLockMemory[k]=v;
 try{if(v)localStorage.setItem(k,JSON.stringify(v));else localStorage.removeItem(k)}catch(e){}}
function checkPinLock(kind,id){var v=readPinLock(kind,id),now=Date.now();
 if(v&&v.until&&Number(v.until)>now){
  var mins=Math.max(1,Math.ceil((Number(v.until)-now)/60000));
  throw new Error('PINの入力を繰り返し間違えたため、あと約'+mins+'分待ってから再度お試しください')}}
function recordPinFailure(kind,id){var now=Date.now(),v=readPinLock(kind,id)||{n:0,until:0,last:0};
 if(v.last&&now-Number(v.last)>60*60*1000&&!(v.until&&Number(v.until)>now))v={n:0,until:0,last:0};
 v.n=(Number(v.n)||0)+1;v.last=now;
 if(v.n>=5){var mins=Math.min(30,5*Math.pow(2,v.n-5));v.until=now+mins*60*1000}
 writePinLock(kind,id,v)}
function clearPinFailures(kind,id){writePinLock(kind,id,null)}
function storageFor(r){var b=backing(r);return{getItem:function(k){try{return b.getItem(k)}catch(e){return null}},setItem:function(k,v){try{b.setItem(k,v)}catch(e){}},removeItem:function(k){try{b.removeItem(k)}catch(e){}}}}
function getClient(){if(dummy()||!configured())return null;var r=persistPref();if(client&&clientPersist===r)return client;
 client=libCreateClient(cfg().supabaseUrl,cfg().supabaseAnonKey,{auth:{storage:storageFor(r),persistSession:true,autoRefreshToken:true,detectSessionInUrl:false}});clientPersist=r;return client}
function hide(){try{document.documentElement.style.visibility='hidden'}catch(e){}}
function show(){try{document.documentElement.style.visibility=''}catch(e){}}
function block(msg){hide();function render(){document.body.innerHTML='<main style="font-family:sans-serif;padding:32px;line-height:1.7"><h1>ログイン設定を確認してください</h1><p></p></main>';document.body.querySelector('p').textContent=msg;show()}
 if(document.body)render();else document.addEventListener('DOMContentLoaded',render,{once:true})}
function norm(r){if(r==='register')return'register';if(r==='staff')return'staff';if(['store_admin','hq','admin'].indexOf(r)>=0)return'admin';return null}
function dummyProfile(){try{var raw=backing(persistPref()).getItem(DUMMY)||sessionStorage.getItem(DUMMY)||localStorage.getItem(DUMMY);if(!raw)return null;var d=JSON.parse(raw);return d&&ROLE[d.role]?d:null}catch(e){return null}}
async function loadProfile(user){var sb=getClient();if(!sb||!user||!user.id)return null;
 var email=(user.email||'').toLowerCase();
 var staffId=null,m=email.match(/^staff-(.+)@hitotsugi\.local$/);if(m)staffId=m[1];
 /* fail-closed: プロフィールが無い・無効・役割不正・取得失敗では通さない。
    メール形式だけを根拠にした職員／レジ用フォールバックはしない。
    取得失敗は例外にして、呼び出し側で「確認できない」として扱う。 */
 var res=await withTimeout(sb.from('staff_profiles')
  .select('id,login_name,display_name,role,is_active,legacy_staff_id')
  .eq('id',user.id).maybeSingle(),8000);
 if(res.error)throw new Error('ログイン情報を確認できませんでした');
 var d=res.data;
 if(!d||d.is_active!==true||!norm(d.role))return null;
 if(!d.login_name||!d.display_name)return null;
 if(email===registerEmail().toLowerCase()&&d.role!=='register')return null;
 if(d.role==='staff'||d.role==='store_admin'){
  /* 職員は旧スタッフIDとの一致が必須（別人のAuthアカウントで別名を名乗らせない） */
  if(!d.legacy_staff_id)return null;
  if(staffId&&String(d.legacy_staff_id)!==String(staffId))return null;
 }else if(staffId&&String(d.legacy_staff_id||'')!==String(staffId))return null;
 var ss=await withTimeout(sb.from('staff_stores').select('store_id,store_role')
  .eq('staff_id',user.id).order('store_id'),8000);
 if(ss.error)throw new Error('ログイン情報を確認できませんでした');
 var storeIds=(ss.data||[]).map(function(r){return r.store_id}).filter(Boolean);
 var storeRoles={};(ss.data||[]).forEach(function(r){if(r.store_id)storeRoles[r.store_id]=r.store_role});
 /* 本部以外は所属店舗が無いプロフィールでは通さない（店舗分離の二重防御） */
 if(d.role!=='hq'&&!storeIds.length)return null;
 return{id:d.id,
  staffId:d.role==='register'?null:String(d.legacy_staff_id),
  legacyStaffId:d.legacy_staff_id?String(d.legacy_staff_id):'',
  loginName:d.login_name,displayName:d.display_name,
  profileRole:d.role,role:norm(d.role),
  authMethod:d.role==='register'?'register-pin':'staff-pin',
  storeIds:storeIds,storeRoles:storeRoles,
  storeId:storeIds.length===1?storeIds[0]:null}}
async function current(){currentDefinitiveInvalid=false;
 if(dummy()){profile=dummyProfile()||staffProfile();
  if(profile&&expired(profile.role)){await signOut();currentDefinitiveInvalid=true;return null}
  return profile}
 var sb=getClient();if(!sb)return null;
 var r=null;try{r=await withTimeout(sb.auth.getSession(),8000)}catch(e){profile=null;return null}
 var sess=r&&r.data?r.data.session:null;
 /* 実接続時はAuthセッションが無いローカル職員セッションだけでは通さない */
 if(!sess||!sess.user){profile=null;return null}
 if(sess.expires_at&&Number(sess.expires_at)*1000<=Date.now()){
  await signOut();currentDefinitiveInvalid=true;return null}
 tokenCache=sess.access_token||null;tokenExp=sess.expires_at?Number(sess.expires_at)*1000:0;
 /* セッション期限（TOPでも効かせる）。期限切れはAuthセッションごと切る。
    レジ用は職員用セッションが無いため、役割が分かる前は開始時刻の有無だけ見る */
 var sp0=staffProfile();
 var startedRaw=null;
 try{startedRaw=backing(persistPref()).getItem(START)}catch(e){}
 if(!startedRaw||(sp0&&expired(sp0.role))){
  await signOut();currentDefinitiveInvalid=true;return null}
 try{profile=await loadProfile(sess.user)}
 catch(e){profile=null;return null} /* 取得失敗時は通さない（セッションは残し再試行可） */
 if(!profile){await signOut();currentDefinitiveInvalid=true;return null}
 if(expired(profile.role)){await signOut();currentDefinitiveInvalid=true;return null}
 var sp=staffProfile();
 if(sp&&String(sp.id)===String(profile.staffId||'')){
  /* 表示名はプロフィールを正とし、端末内セッションでは上書きしない */
  profile.staffName=profile.displayName;
  if(sp.staffRole)profile.staffRole=sp.staffRole}
 return profile}
async function getAccessToken(){if(dummy())return null;var sb=getClient();if(!sb)return null;
 if(profile&&expired(profile.role))return null;
 if(tokenCache&&tokenExp&&Date.now()<tokenExp-30000)return tokenCache;
 try{var r=await withTimeout(sb.auth.getSession(),8000),sess=r&&r.data?r.data.session:null;
  if(!sess||!sess.user||(sess.expires_at&&Number(sess.expires_at)*1000<=Date.now())){
   tokenCache=null;tokenExp=0;return null}
  tokenCache=sess.access_token||null;tokenExp=sess.expires_at?Number(sess.expires_at)*1000:0;
  return tokenCache}catch(e){tokenCache=null;tokenExp=0;return null}}
/* REST/Storageを直接fetchする旧コード用: apikeyはanonキー（ゲートウェイ用）、
   Authorizationはログインセッションのトークン。セッションが無ければ例外にし、
   anonキーをBearerとして送る形には落とさない（名簿RPCだけ例外）。 */
async function sessionHeaders(extra){var token=await getAccessToken();
 if(!token)throw new Error('ログインの有効期限が切れています。再度ログインしてください');
 var h={apikey:cfg().supabaseAnonKey,Authorization:'Bearer '+token};
 if(extra)for(var k in extra)h[k]=extra[k];return h}
function redirect(page,reason){var p=page||cfg().loginPage||'index.html';
 /* 外部URL・スキーム付きへの遷移はさせない（相対パスのhtmlだけ許可） */
 if(!/^(\.\.\/)*[A-Za-z0-9_\/-]+\.html$/.test(String(p)))p='index.html';
 location.replace(p+'?reason='+encodeURIComponent(reason||'login'))}
function expired(role){var now=Date.now(),persist=persistPref();
 var started=0,last=0;
 try{started=Number(backing(persist).getItem(START)||0);
  last=Number(backing(persist).getItem(ACT)||sessionStorage.getItem(ACT)||0)}catch(e){}
 /* 開始時刻が無い・未来・不正なセッションは期限切れとして扱う（fail-closed） */
 if(!started||!isFinite(started)||started>now+5*60*1000)return true;
 /* セッション期限は全画面共通の固定値（Porte/porte-auth.jsと同一。設定では変えない）:
    レジ用: 絶対16時間／職員・保持なし: 無操作30分・絶対16時間／保持あり: 無操作72時間・絶対7日 */
 if(role==='register')return now-started>16*60*60*1000;
 if(now-started>(persist?7*24*60*60*1000:16*60*60*1000))return true;
 if(!last||!isFinite(last)||last>now+5*60*1000||last<started)last=started;
 var idle=persist?72*60*60*1000:30*60*1000;
 return now-last>idle}
function watch(role,page,onExpired){
 function mark(){try{var v=String(Date.now());sessionStorage.setItem(ACT,v);
  backing(persistPref()).setItem(ACT,v)}catch(e){}}
 mark();
 if(watchTimer)return;
 ['pointerdown','keydown','touchstart'].forEach(function(n){document.addEventListener(n,mark,{passive:true})});
 watchTimer=setInterval(async function(){
  async function finish(){await signOut();
   if(onExpired)onExpired();else redirect(page,'expired')}
  if(expired(role)){await finish();return}
  /* 5分ごとにプロフィールの有効性も再確認する（退職・無効化を反映）。
     取得失敗が続く場合も2回で切る。 */
  if(++watchTick%5===0&&!dummy()){
   var p=await current();
   if(p){watchFails=0;return}
   if(currentDefinitiveInvalid||++watchFails>=2)await finish();
  }},60000)}
async function requireRole(min,opt){hide();opt=opt||{};
 if(!ROLE[min]){block('画面の権限設定が不正です。管理者に確認してください。');return null}
 if(!configured()){block('auth-config.jsに新Supabaseの接続設定が入っていません。');return null}
 try{var p=await current();if(!p){redirect(opt.loginPage,'login');return null}
  if(expired(p.role)){await signOut();redirect(opt.loginPage,'expired');return null}
  /* 管理設定: 画面キーがある場合は menu_settings のON/OFFを優先する。
     レジ用でも管理者がONにした職員用画面は開け、OFFの画面は直接URLでも止める。
     管理者は締め出され防止のため止めない。設定が読めないときは
     fail-closed（管理者以外は開けない。OFFにした画面が設定障害で
     開いてしまうのを防ぐ）。ダミーモード（ローカル検証）だけ初期判定。 */
  var belowMin=(ROLE[p.role]||0)<(ROLE[min]||99);
  if(opt.screen&&global.HitotsugiMenuSettings&&!global.HitotsugiMenuSettings.screenByKey(opt.screen)
     &&opt.screen!==global.HitotsugiMenuSettings.ADMIN_SETTINGS_SCREEN.key){
   redirect(opt.loginPage,'forbidden');return null}
  if(opt.screen&&p.role!=='admin'){
   if(dummy()){if(belowMin){redirect(opt.loginPage,'forbidden');return null}}
   else if(!global.HitotsugiMenuSettings){
    redirect(opt.loginPage,'menu_hidden');return null}
   else{
    var decided=false;
    try{
     var ms=global.HitotsugiMenuSettings;
     var loaded=await withTimeout(ms.loadSettings(getClient(),p),6000);
     if(loaded&&loaded.loaded){
      decided=true;
      if(!ms.canAccess({role:p.role,device:ms.detectDevice(),screenKey:opt.screen,
                        loaded:true,rows:loaded.rows||[],storeId:loaded.storeId||null})){
       redirect(opt.loginPage,'menu_hidden');return null}
     }
    }catch(e){/* 設定確認に失敗したら fail-closed で止める */}
    if(!decided){redirect(opt.loginPage,'menu_hidden');return null}
   }
  }else if(belowMin){redirect(opt.loginPage,'forbidden');return null}
  watch(p.role,opt.loginPage);show();global.dispatchEvent(new CustomEvent('hitotsugi-auth-ready',{detail:p}));return p}
 catch(e){console.error(e);redirect(opt.loginPage,'error');return null}}
function clearPin(){['porte_session','tb_me','mp','porte_training_admin_auth'].forEach(function(k){try{sessionStorage.removeItem(k)}catch(e){}});
 try{localStorage.removeItem('porte_session');localStorage.setItem('porte_keep_login','0')}catch(e){}}
function clearDeviceCaches(){
 /* ログアウト時に端末内の業務・個人データキャッシュを消す（共有端末対策）。
    端末種別・保持設定・PIN試行制限・画面表示設定だけ残す。 */
 var keep={'hitotsugi_auth_persist':1,'hitotsugi_device_type':1,'hitotsugi_menu_view':1,
  'porte_keep_login':1,'scanner_device_id':1,'scanner_display_id':1,
  'regi_btn_style_mode':1,'regi_show_icon':1,'regi_text_color':1,'regi_ui_theme':1};
 var dropExact={'salesLog':1,'dagashi_shop_memo':1,'memorySlots':1,
  'customButtons':1,'customDiscounts':1,'regi_categories':1,'mp':1};
 [localStorage,sessionStorage].forEach(function(store){
  try{var keys=[];for(var i=0;i<store.length;i++)keys.push(store.key(i));
   keys.forEach(function(k){if(!k||keep[k])return;
    if(dropExact[k]||k.indexOf('bento_')===0||k.indexOf('porte_')===0||
       (k.indexOf('hitotsugi_')===0&&k.indexOf(PINLOCK)!==0)||
       /^sb-.*-auth-token$/.test(k))store.removeItem(k)})}catch(e){}})}
async function signOut(){clearPin();clearDeviceCaches();profile=null;tokenCache=null;tokenExp=0;staffCache=null;
 if(watchTimer){clearInterval(watchTimer);watchTimer=null;watchTick=0;watchFails=0}
 try{localStorage.removeItem(DUMMY);sessionStorage.removeItem(DUMMY);localStorage.removeItem(STAFF);sessionStorage.removeItem(STAFF);localStorage.removeItem(START);sessionStorage.removeItem(START);localStorage.removeItem(ACT);sessionStorage.removeItem(ACT)}catch(e){}
 var sb=getClient();if(sb)try{await sb.auth.signOut()}catch(e){}}
async function signIn(type,password,remember,loginId){
 if(type!=='register')throw new Error('職員は名前を選んでPINを入れてください');
 password=String(password||'');
 if(!/^\d{4}$/.test(password))throw new Error('4桁のPINを入れてください');
 /* レジ用アカウント以外への汎用ログイン口にはしない */
 if(loginId&&String(loginId).toUpperCase()!=='USER'&&
    String(loginId).toLowerCase()!==registerEmail().toLowerCase())
  throw new Error('不明なアカウント種別です');
 checkPinLock('register','user');
 if(remember===undefined)remember=defaultRemember();setPersist(!!remember);client=null;clientPersist=null;clearPin();
 if(dummy()){
  if(!cfg().dummyRegisterPin)throw new Error('検証用PINが設定されていないためログインできません');
  if(String(cfg().dummyRegisterPin)!==password){recordPinFailure('register','user');
   throw new Error('暗証番号（PIN）が違います')}
  clearPinFailures('register','user');
  var d={id:'dummy-register',loginName:'USER',displayName:'レジ用',role:'register',profileRole:'register'};
  try{backing(!!remember).setItem(DUMMY,JSON.stringify(d));backing(!!remember).setItem(START,String(Date.now()));
   backing(!!remember).setItem(ACT,String(Date.now()));sessionStorage.setItem(ACT,String(Date.now()))}catch(e){}
  profile=d;return d}
 if(!configured())throw new Error('auth-config.jsが未設定です');
 var sb=getClient();try{await sb.auth.signOut()}catch(e){}
 var r=await sb.auth.signInWithPassword({email:registerEmail(),password:pinPassword(password)});
 if(r.error||!r.data||!r.data.user){recordPinFailure('register','user');
  throw new Error('暗証番号（PIN）が違います')}
 clearPinFailures('register','user');
 var p;
 try{p=await loadProfile(r.data.user)}
 catch(e){await sb.auth.signOut();
  throw new Error('ログイン情報を確認できませんでした。時間をおいて再度お試しください')}
 if(!p||p.role!=='register'){await sb.auth.signOut();
  throw new Error('このアカウントには権限が設定されていません')}
 try{backing(!!remember).setItem(START,String(Date.now()));
  backing(!!remember).setItem(ACT,String(Date.now()));sessionStorage.setItem(ACT,String(Date.now()))}catch(e){}
 if(r.data.session){tokenCache=r.data.session.access_token;tokenExp=r.data.session.expires_at?Number(r.data.session.expires_at)*1000:0}
 profile=p;return p}

/* ── 職員ログイン: 職員名を押してPIN（既存Porte方式） ──
 実接続時は名簿RPC（名前・役職のみ）とPIN照合RPC（サーバー側）を使う。password列はブラウザへ出さない。
 PINはコードに書かない。ダミーモードも検証用PINの設定が無ければ通さない。 */
var ROLE_ORDER={'サービス管理責任者':1,'生活支援員':2,'職業指導員':3};
function todayStr(){var d=new Date();return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')}
function normDate(v){var s=String(v||'').trim().replace(/\//g,'-').slice(0,10);
 return /^\d{4}-\d{2}-\d{2}$/.test(s)?s:''}
function normStaff(s){if(!s)return null;
 /* 日付が入っているのに読めない行は名簿に出さない */
 if(((s.startDate||s.joinDate)&&!normDate(s.startDate||s.joinDate))||
    ((s.endDate||s.retireDate)&&!normDate(s.endDate||s.retireDate)))return null;
 /* password列は受け取っても保持しない（ブラウザへ出さない・端末に残さない） */
 return{id:String(s.id||''),name:String(s.name||s['名前']||''),role:String(s.role||s['役職']||'スタッフ'),
 loginId:String(s.loginId||''),status:String(s.status||s.userStatus||''),
 startDate:normDate(s.startDate||s.joinDate),endDate:normDate(s.endDate||s.retireDate),
 isAdmin:s.isAdmin===true,isRetired:s.isRetired===true,isArchived:s.isArchived===true,active:s.active}}
function staffActive(s){if(!s||!s.id||!s.name)return false;var lid=s.loginId.toLowerCase(),nm=s.name.toLowerCase();
 if(lid==='administrator'||nm==='administrator')return false;
 if(['無効','非表示','削除','退職','退職済','離職','利用終了','退所'].indexOf(s.status)>=0)return false;
 if(s.isArchived||s.isRetired||s.active===false)return false;var td=todayStr();
 if(s.startDate&&s.startDate.slice(0,10)>td)return false;
 if(s.endDate&&s.endDate.slice(0,10)<td)return false;return true}
function sortStaff(list){return list.slice().sort(function(a,b){var d=(ROLE_ORDER[a.role]||99)-(ROLE_ORDER[b.role]||99);
 return d!==0?d:String(a.id).localeCompare(String(b.id))})}
async function listStaff(){var rows;
 if(dummy()){rows=cfg().dummyStaff||[]}
 else{if(!configured())throw new Error('auth-config.jsが未設定です');var sb=getClient();
  /* 名簿は list_staff_names RPC のみ（名前・役職・在籍期間）。スタッフ表の直接参照はしない */
  var rpc=await withTimeout(sb.rpc('list_staff_names'),8000);
  if(rpc.error||!rpc.data)throw new Error('スタッフ一覧を読み込めませんでした');
  rows=rpc.data}
 var seen={};
 staffCache=sortStaff(rows.map(normStaff).filter(staffActive)
  .filter(function(s){if(seen[s.id])return false;seen[s.id]=true;return true}))
  /* キャッシュにも必要最小限だけ残す */
  .map(function(s){return{id:s.id,name:s.name,role:s.role,loginId:s.loginId,isAdmin:s.isAdmin}});
 return staffCache.map(function(s){return{id:s.id,name:s.name,role:s.role}})}
function staffRole(s){return(s.isAdmin||s.role==='管理者'||s.role==='サービス管理責任者')?'admin':'staff'}
function staffProfile(){try{var raw=backing(persistPref()).getItem(STAFF)||sessionStorage.getItem(STAFF)||localStorage.getItem(STAFF);
 if(!raw)return null;var d=JSON.parse(raw);
 return d&&d.id&&d.displayName&&(d.role==='staff'||d.role==='admin')?d:null}catch(e){return null}}
async function signInStaff(staffId,pin,remember){pin=String(pin||'');
 var authRole=null,authProfileRole=null,authStoreIds=null,authStoreId=null;
 if(!/^\d{4}$/.test(pin))throw new Error('4桁のPINを入れてください');
 if(!staffCache)await listStaff();
 var s=(staffCache||[]).filter(function(x){return String(x.id)===String(staffId)})[0];
 if(!s)throw new Error('スタッフを選んでください');
 checkPinLock('staff',s.id);
 if(remember===undefined)remember=defaultRemember();
 if(dummy()){var pins=cfg().dummyStaffPins;
  if(!pins||!pins[s.id])throw new Error('検証用PINが設定されていないためログインできません');
  if(String(pins[s.id])!==pin){recordPinFailure('staff',s.id);
   throw new Error('暗証番号（PIN）が違います')}
  clearPinFailures('staff',s.id)}
 else{/* 裏側で職員Authアカウントへログインし、Authセッションを作る */
  setPersist(!!remember);client=null;clientPersist=null;tokenCache=null;tokenExp=0;
  var sb=getClient();if(!sb)throw new Error('auth-config.jsが未設定です');
  try{await sb.auth.signOut()}catch(e){}
  var r=await sb.auth.signInWithPassword({email:staffEmail(s.id),password:pinPassword(pin)});
  if(r.error||!r.data||!r.data.user){recordPinFailure('staff',s.id);
   throw new Error('暗証番号（PIN）が違います')}
  clearPinFailures('staff',s.id);
  var p;
  try{p=await loadProfile(r.data.user)}
  catch(e){await sb.auth.signOut();
   throw new Error('ログイン情報を確認できませんでした。時間をおいて再度お試しください')}
  /* 選んだ職員とAuthプロフィールが一致しない場合は通さない */
  if(!p||(p.role!=='staff'&&p.role!=='admin')||String(p.legacyStaffId)!==String(s.id)){
   await sb.auth.signOut();throw new Error('このアカウントには権限が設定されていません')}
  authRole=p.role;authProfileRole=p.profileRole;authStoreIds=p.storeIds;authStoreId=p.storeId;
  if(r.data.session){tokenCache=r.data.session.access_token;tokenExp=r.data.session.expires_at?Number(r.data.session.expires_at)*1000:0}}
 setPersist(!!remember);clearPin();
 /* 管理者かどうかは staff_profiles.role 由来のプロフィールで決める（役職では決めない）。
    ダミーモードだけはプロフィールが無いため従来の役職判定を使う */
 var d={id:s.id,staffId:s.id,legacyStaffId:s.id,loginName:s.loginId||s.id,displayName:s.name,staffName:s.name,staffRole:s.role,role:authRole||staffRole(s),profileRole:authProfileRole||staffRole(s),authMethod:'staff-pin',storeIds:authStoreIds,storeId:authStoreId};
 try{var loginAt=Date.now();
  backing(!!remember).setItem(STAFF,JSON.stringify(d));backing(!!remember).setItem(START,String(loginAt));
  backing(!!remember).setItem(ACT,String(loginAt));sessionStorage.setItem(ACT,String(loginAt));
  /* Porte系画面で名前+PINを二度聞かないよう既存セッションも置く（loginAtは絶対期限判定用） */
  var porte=JSON.stringify({id:s.id,name:s.name,role:s.role,loginId:s.loginId,keepLogin:!!remember,loginDate:todayStr(),loginAt:loginAt,lastActiveAt:loginAt});
  sessionStorage.setItem('porte_session',porte);sessionStorage.setItem('tb_me',porte);
  if(remember)localStorage.setItem('porte_session',porte);else localStorage.removeItem('porte_session');
  localStorage.setItem('porte_keep_login',remember?'1':'0')}catch(e){}
 profile=d;return d}
/* ── レジ用（閲覧者）ログイン: PINコード方式（職員と同じテンキー） ──
 PINはコードに書かない。実接続時は閲覧者アカウント（user@hitotsugi.local）へ
 hitotsugi-<PIN> でAuthログインする。
 ダミーモードも検証用PINの設定が無ければ通さない。 */
async function signInRegister(pin,remember){pin=String(pin||'');
 if(!/^\d{4}$/.test(pin))throw new Error('4桁のPINを入れてください');
 var p=await signIn('register',pin,remember,'USER');return p}
/* 店舗側などRESTを直接叩く旧コードへ、ログイン中セッションのトークンを付ける。
   anon keyのままではRLSで止まるため。対象は新SupabaseのREST/Storageのみで、
   既にユーザートークンが付いている場合は触らない。 */
(function installFetchToken(){
 if(!global.fetch||global.__hitotsugiFetchToken)return;global.__hitotsugiFetchToken=true;
 var origFetch=global.fetch.bind(global);
 global.fetch=async function(input,init){
  if(!dummy()&&cfg().supabaseUrl){
   var url=typeof input==='string'?input:(input&&input.url)||'';
   var parsed=null;
   try{parsed=new URL(url,global.location?global.location.href:undefined)}catch(e){}
   var base=null;
   try{base=new URL(cfg().supabaseUrl)}catch(e){}
   if(parsed&&base&&parsed.origin===base.origin&&
      (parsed.pathname.indexOf('/rest/v1/')===0||parsed.pathname.indexOf('/storage/v1/')===0)){
    var token=await getAccessToken();
    /* ログイン前は名簿RPCだけanonで許可し、それ以外のREST/Storageは
       トークンが無ければ送らない（anonへ落とさない） */
    var rosterOnly=parsed.pathname==='/rest/v1/rpc/list_staff_names';
    if(!token&&!rosterOnly)
     throw new Error('ログインの有効期限が切れています。再度ログインしてください');
    init=Object.assign({},init||{});
    var headers=new Headers(init.headers||(typeof input!=='string'&&input?input.headers:undefined));
    /* 旧コードが付けた別トークンを残さず、必ず現在のセッションに揃える */
    headers.set('Authorization','Bearer '+(token||cfg().supabaseAnonKey));
    headers.set('apikey',cfg().supabaseAnonKey);
    init.headers=headers;
   }
  }
  return origFetch(input,init);
 };
})();
/* 件数上限（Supabase REST既定1000件）対策: range()で全件取得する共通ヘルパー。
   makeQueryは毎回新しいクエリ（order付きが望ましい）を返すこと。エラー時は例外（空扱いしない）。 */
async function fetchAllPages(makeQuery,opts){opts=opts||{};
 var pageSize=Math.min(1000,Math.max(1,Math.floor(opts.pageSize)||1000));
 var maxRows=Math.max(1,Math.floor(opts.maxRows)||100000),all=[],offset=0;
 while(true){var q=makeQuery();if(!q||typeof q.range!=='function')throw new Error('取得クエリが不正です');
  var res=await q.range(offset,offset+pageSize-1);
  if(res&&res.error)throw res.error;
  var rows=res?res.data:null;
  if(!Array.isArray(rows))throw new Error('データの取得に失敗しました');
  all=all.concat(rows);
  if(rows.length<pageSize)break;
  offset+=pageSize;
  if(all.length>maxRows)throw new Error('件数が多すぎるため取得を中止しました（'+all.length+'件）');}
 return all}
/* REST URL直接取得用: limit/offsetで全件取得。URL側にlimit/offsetを付けないこと。 */
async function fetchAllRestPages(url,headers,label){var pageSize=1000,all=[],offset=0;
 while(true){var sep=url.indexOf('?')>=0?'&':'?';
  var res=await fetch(url+sep+'limit='+pageSize+'&offset='+offset,{headers:headers});
  if(!res.ok)throw new Error((label||'データ')+'の取得に失敗しました');
  var rows=await res.json().catch(function(){return null});
  if(!Array.isArray(rows))throw new Error((label||'データ')+'の取得に失敗しました');
  all=all.concat(rows);
  if(rows.length<pageSize)break;
  offset+=pageSize;
  if(all.length>100000)throw new Error('件数が多すぎるため取得を中止しました（'+all.length+'件）');}
 return all}
global.HitotsugiAuth={normalizeSearchText:normalizeSearchText,matchesSearchText:matchesSearchText,fetchAllPages:fetchAllPages,fetchAllRestPages:fetchAllRestPages,getClient:getClient,getCurrentProfile:current,requireRole:requireRole,signIn:signIn,signInRegister:signInRegister,listStaff:listStaff,getAccessToken:getAccessToken,sessionHeaders:sessionHeaders,signInStaff:signInStaff,signOut:signOut,clearPortePinSession:clearPin,detectDevice:detectDevice,setDeviceType:setDeviceType,defaultRemember:defaultRemember,isDummyMode:dummy,startSessionWatch:watch,isSessionExpired:expired,get profile(){return profile}};
})(window);
