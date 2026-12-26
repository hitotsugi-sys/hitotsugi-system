
/* auth-guard.js - 新システム共通ログインガード
 画面は職員名／レジ用カード＋4桁PIN。裏側はSupabase Authログイン:
   職員: staff-<スタッフID>@hitotsugi.local / hitotsugi-<PIN>
   レジ用: user@hitotsugi.local / hitotsugi-<PIN>
 PIN・パスワードはコードに書かない（接頭辞だけ設定に持つ）。
 dummyMode:true の間だけローカル検証用セッションを使う（公開前に必ずfalse）。 */
(function(global){'use strict';
var ROLE={register:1,staff:2,admin:3},PERSIST='hitotsugi_auth_persist',DEVICE='hitotsugi_device_type',START='hitotsugi_auth_started_at',ACT='hitotsugi_auth_last_activity_at',DUMMY='hitotsugi_dummy_session',STAFF='hitotsugi_staff_session';
var client=null,clientPersist=null,profile=null,staffCache=null,tokenCache=null,tokenExp=0;
/* Porte/supabase-adapter.js の var supabase（クライアント）が window.supabase（ライブラリ）を上書きするため、読み込み時点で createClient を保持する */
var libCreateClient=(global.supabase&&global.supabase.createClient)||null;
function cfg(){return global.HITOTSUGI_AUTH_CONFIG||{}}
function dummy(){return cfg().dummyMode===true}
function configured(){var c=cfg();if(!libCreateClient&&global.supabase&&global.supabase.createClient)libCreateClient=global.supabase.createClient;return dummy()||!!(c.supabaseUrl&&c.supabaseAnonKey&&libCreateClient)}
function pinPassword(pin){return (cfg().pinPasswordPrefix||'hitotsugi-')+String(pin||'')}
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
function storageFor(r){var b=backing(r);return{getItem:function(k){try{return b.getItem(k)}catch(e){return null}},setItem:function(k,v){try{b.setItem(k,v)}catch(e){}},removeItem:function(k){try{b.removeItem(k)}catch(e){}}}}
function getClient(){if(dummy()||!configured())return null;var r=persistPref();if(client&&clientPersist===r)return client;
 client=libCreateClient(cfg().supabaseUrl,cfg().supabaseAnonKey,{auth:{storage:storageFor(r),persistSession:true,autoRefreshToken:true,detectSessionInUrl:false}});clientPersist=r;return client}
function hide(){try{document.documentElement.style.visibility='hidden'}catch(e){}}
function show(){try{document.documentElement.style.visibility=''}catch(e){}}
function block(msg){hide();function render(){document.body.innerHTML='<main style="font-family:sans-serif;padding:32px;line-height:1.7"><h1>ログイン設定を確認してください</h1><p></p></main>';document.body.querySelector('p').textContent=msg;show()}
 if(document.body)render();else document.addEventListener('DOMContentLoaded',render,{once:true})}
function norm(r){if(r==='register')return'register';if(r==='staff')return'staff';if(['store_admin','hq','admin'].indexOf(r)>=0)return'admin';return null}
function dummyProfile(){try{var raw=backing(persistPref()).getItem(DUMMY)||sessionStorage.getItem(DUMMY)||localStorage.getItem(DUMMY);if(!raw)return null;var d=JSON.parse(raw);return d&&ROLE[d.role]?d:null}catch(e){return null}}
async function loadProfile(user){var sb=getClient();if(!sb||!user)return null;
 var email=(user.email||'').toLowerCase();
 /* レジ用はプロフィール登録上の役割が staff でも、画面・権限上は register として扱う。
    （DB側RLSの役割分離は staff_profiles.role='register' 登録が本命。未登録の間は
      データ側では職員扱いになるため、公開前にDB側の登録を直すこと） */
 if(email===registerEmail().toLowerCase())
  return{id:user.id,loginName:'USER',displayName:'レジ用',profileRole:'register',role:'register',authMethod:'register-pin'};
 var staffId=null,m=email.match(/^staff-(.+)@hitotsugi\.local$/);if(m)staffId=m[1];
 try{var res=await sb.from('staff_profiles').select('id,login_name,display_name,role,is_active,legacy_staff_id').eq('id',user.id).maybeSingle();
  if(!res.error&&res.data&&res.data.is_active&&norm(res.data.role))
   return{id:res.data.id,staffId:res.data.legacy_staff_id||staffId||res.data.login_name,legacyStaffId:res.data.legacy_staff_id||staffId||'',loginName:res.data.login_name,displayName:res.data.display_name,profileRole:res.data.role,role:norm(res.data.role),authMethod:'staff-pin'}}catch(e){}
 if(staffId)return{id:user.id,staffId:staffId,legacyStaffId:staffId,loginName:staffId,displayName:staffId,profileRole:'staff',role:'staff',authMethod:'staff-pin'};
 var emails=cfg().accountEmails||{};
 for(var k in emails)if(emails[k].toLowerCase()===email)return{id:user.id,loginName:k,displayName:k,profileRole:k,role:k};
 return null}
async function current(){if(dummy()){profile=dummyProfile()||staffProfile();return profile}
 var sb=getClient();if(!sb)return null;
 var r=await sb.auth.getSession(),sess=r&&r.data?r.data.session:null;
 /* 実接続時はAuthセッションが無いローカル職員セッションだけでは通さない */
 if(!sess||!sess.user){profile=null;return null}
 tokenCache=sess.access_token||null;tokenExp=sess.expires_at?Number(sess.expires_at)*1000:0;
 profile=await loadProfile(sess.user);
 var sp=staffProfile();
 if(profile&&sp&&(String(sp.id)===String(profile.staffId||'')||String(sp.id)===String(profile.loginName||''))){
  profile.displayName=sp.displayName||profile.displayName;profile.staffName=sp.staffName||sp.displayName;
  profile.staffRole=sp.staffRole}
 return profile}
async function getAccessToken(){if(dummy())return null;var sb=getClient();if(!sb)return null;
 if(tokenCache&&tokenExp&&Date.now()<tokenExp-30000)return tokenCache;
 try{var r=await sb.auth.getSession(),sess=r&&r.data?r.data.session:null;
  tokenCache=sess?sess.access_token:null;tokenExp=sess&&sess.expires_at?Number(sess.expires_at)*1000:0;
  return tokenCache}catch(e){return null}}
/* REST/Storageを直接fetchする旧コード用: apikeyはanonキー（ゲートウェイ用）、
   Authorizationはログインセッションのトークン。セッションが無ければ例外にし、
   anonキーをBearerとして送る形には落とさない（RLSで必ず弾かれるため）。 */
async function sessionHeaders(extra){var token=await getAccessToken();
 if(!token)throw new Error('ログインの有効期限が切れています。再度ログインしてください');
 var h={apikey:cfg().supabaseAnonKey,Authorization:'Bearer '+token};
 if(extra)for(var k in extra)h[k]=extra[k];return h}
function redirect(page,reason){var p=page||cfg().loginPage||'index.html';location.replace(p+'?reason='+encodeURIComponent(reason||'login'))}
function expired(role){var now=Date.now(),c=cfg();try{var started=Number(backing(persistPref()).getItem(START)||0);
 if(role==='register'&&started&&c.registerMaxSessionMs&&now-started>c.registerMaxSessionMs)return true;
 if(role!=='register'&&!persistPref()){var last=Number(sessionStorage.getItem(ACT)||started||0);if(last&&c.staffIdleLimitMs&&now-last>c.staffIdleLimitMs)return true}}catch(e){}return false}
function watch(role,page){function mark(){try{sessionStorage.setItem(ACT,String(Date.now()))}catch(e){}}mark();
 ['pointerdown','keydown','touchstart'].forEach(function(n){document.addEventListener(n,mark,{passive:true})});
 setInterval(async function(){if(expired(role)){await signOut();redirect(page,'expired')}},60000)}
async function requireRole(min,opt){hide();opt=opt||{};if(!configured()){block('auth-config.jsに新Supabaseの接続設定が入っていません。');return null}
 try{var p=await current();if(!p){redirect(opt.loginPage,'login');return null}
  if(expired(p.role)){await signOut();redirect(opt.loginPage,'expired');return null}
  /* 管理設定: 画面キーがある場合は menu_settings のON/OFFを優先する。
     レジ用でも管理者がONにした職員用画面は開け、OFFの画面は直接URLでも止める。
     管理者は締め出され防止のため止めない。設定が読めないときは
     初期の権限判定（min）へ落とす。 */
  var belowMin=(ROLE[p.role]||0)<(ROLE[min]||99);
  if(opt.screen&&global.HitotsugiMenuSettings&&!global.HitotsugiMenuSettings.screenByKey(opt.screen)
     &&opt.screen!==global.HitotsugiMenuSettings.ADMIN_SETTINGS_SCREEN.key){
   redirect(opt.loginPage,'forbidden');return null}
  if(opt.screen&&p.role!=='admin'&&global.HitotsugiMenuSettings){
   var decided=false;
   try{
    var ms=global.HitotsugiMenuSettings;
    var loaded=await ms.loadSettings(getClient(),p);
    if(loaded&&loaded.loaded){
     decided=true;
     if(!ms.canAccess({role:p.role,device:ms.detectDevice(),screenKey:opt.screen,
                       loaded:true,rows:loaded.rows||[]})){
      redirect(opt.loginPage,'menu_hidden');return null}
    }
   }catch(e){/* 設定確認に失敗したら初期の権限判定へ落とす */}
   if(!decided&&belowMin){redirect(opt.loginPage,'forbidden');return null}
  }else if(belowMin){redirect(opt.loginPage,'forbidden');return null}
  watch(p.role,opt.loginPage);show();global.dispatchEvent(new CustomEvent('hitotsugi-auth-ready',{detail:p}));return p}
 catch(e){console.error(e);redirect(opt.loginPage,'error');return null}}
function clearPin(){['porte_session','tb_me','mp','porte_training_admin_auth'].forEach(function(k){try{sessionStorage.removeItem(k)}catch(e){}});
 try{localStorage.removeItem('porte_session');localStorage.setItem('porte_keep_login','0')}catch(e){}}
async function signOut(){clearPin();profile=null;tokenCache=null;tokenExp=0;try{localStorage.removeItem(DUMMY);sessionStorage.removeItem(DUMMY);localStorage.removeItem(STAFF);sessionStorage.removeItem(STAFF);localStorage.removeItem(START);sessionStorage.removeItem(START);sessionStorage.removeItem(ACT)}catch(e){}
 var sb=getClient();if(sb)try{await sb.auth.signOut()}catch(e){}}
async function signIn(type,password,remember,loginId){if(type==='staff'||type==='admin')throw new Error('職員は名前を選んでPINを入れてください');if(!ROLE[type])throw new Error('不明なアカウント種別です');
 if(!password)throw new Error('PINを入れてください');
 if(remember===undefined)remember=defaultRemember();setPersist(!!remember);client=null;clientPersist=null;clearPin();
 if(dummy()){var d={id:'dummy-'+type,loginName:type,displayName:type==='register'?'閲覧者（レジ用）':type,role:type,profileRole:type};
  try{backing(!!remember).setItem(DUMMY,JSON.stringify(d));backing(!!remember).setItem(START,String(Date.now()));sessionStorage.setItem(ACT,String(Date.now()))}catch(e){}
  profile=d;return d}
 if(!configured())throw new Error('auth-config.jsが未設定です');
 var email=(cfg().accountEmails||{})[type];if(loginId){var lid=String(loginId).trim();email=lid.indexOf('@')>=0?lid:((cfg().accountEmails||{})[lid.toLowerCase()]||lid.toLowerCase()+'@hitotsugi.local')}if(!email)throw new Error('アカウント設定がありません');
 var sb=getClient();try{await sb.auth.signOut()}catch(e){}
 var authPw=/^\d{4}$/.test(String(password))?pinPassword(password):password;
 var r=await sb.auth.signInWithPassword({email:email,password:authPw});
 if(r.error||!r.data||!r.data.user)throw new Error('PINが違います');
 var p=await loadProfile(r.data.user);
 if(!p||p.role!==type){await sb.auth.signOut();throw new Error('このアカウントには権限が設定されていません')}
 try{backing(!!remember).setItem(START,String(Date.now()));sessionStorage.setItem(ACT,String(Date.now()))}catch(e){}
 if(r.data.session){tokenCache=r.data.session.access_token;tokenExp=r.data.session.expires_at?Number(r.data.session.expires_at)*1000:0}
 profile=p;return p}

/* ── 職員ログイン: 職員名を押してPIN（既存Porte方式） ──
 実接続時は名簿RPC（名前・役職のみ）とPIN照合RPC（サーバー側）を使う。password列はブラウザへ出さない。
 PINはコードに書かない。ダミーモードは名簿だけ持ち、PINは照合しない
 （config.dummyStaffPins を検証時に注入した場合のみ照合する）。 */
var ROLE_ORDER={'サービス管理責任者':1,'生活支援員':2,'職業指導員':3};
function todayStr(){var d=new Date();return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')}
function normStaff(s){if(!s)return null;return{id:String(s.id||''),name:String(s.name||s['名前']||''),role:String(s.role||s['役職']||'スタッフ'),
 loginId:String(s.loginId||''),password:String(s.password||''),status:String(s.status||s.userStatus||''),
 startDate:String(s.startDate||s.joinDate||''),endDate:String(s.endDate||s.retireDate||''),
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
  var rpc=await sb.rpc('list_staff_names');
  if(rpc.error||!rpc.data)throw new Error('スタッフ一覧を読み込めませんでした');
  rows=rpc.data}
 staffCache=sortStaff(rows.map(normStaff).filter(staffActive));
 return staffCache.map(function(s){return{id:s.id,name:s.name,role:s.role}})}
function staffRole(s){return(s.isAdmin||s.role==='管理者'||s.role==='サービス管理責任者')?'admin':'staff'}
function staffProfile(){try{var raw=backing(persistPref()).getItem(STAFF)||sessionStorage.getItem(STAFF)||localStorage.getItem(STAFF);
 if(!raw)return null;var d=JSON.parse(raw);return d&&(d.role==='staff'||d.role==='admin')?d:null}catch(e){return null}}
async function signInStaff(staffId,pin,remember){pin=String(pin||'');var authRole=null,authProfileRole=null;
 if(!/^\d{4}$/.test(pin))throw new Error('4桁のPINを入れてください');
 if(!staffCache)await listStaff();
 var s=(staffCache||[]).filter(function(x){return String(x.id)===String(staffId)})[0];
 if(!s)throw new Error('スタッフを選んでください');
 if(remember===undefined)remember=defaultRemember();
 if(dummy()){var pins=cfg().dummyStaffPins;if(pins&&String(pins[s.id]||'')!==pin)throw new Error('暗証番号（PIN）が違います')}
 else{/* 裏側で職員Authアカウントへログインし、Authセッションを作る */
  setPersist(!!remember);client=null;clientPersist=null;tokenCache=null;tokenExp=0;
  var sb=getClient();if(!sb)throw new Error('auth-config.jsが未設定です');
  try{await sb.auth.signOut()}catch(e){}
  var r=await sb.auth.signInWithPassword({email:staffEmail(s.id),password:pinPassword(pin)});
  if(r.error||!r.data||!r.data.user)throw new Error('暗証番号（PIN）が違います');
  var p=await loadProfile(r.data.user);
  if(!p||(p.role!=='staff'&&p.role!=='admin')){await sb.auth.signOut();throw new Error('このアカウントには権限が設定されていません')}
  authRole=p.role;authProfileRole=p.profileRole;
  if(r.data.session){tokenCache=r.data.session.access_token;tokenExp=r.data.session.expires_at?Number(r.data.session.expires_at)*1000:0}}
 setPersist(!!remember);clearPin();
 /* 管理者かどうかは staff_profiles.role 由来のプロフィールで決める（役職では決めない）。
    ダミーモードだけはプロフィールが無いため従来の役職判定を使う */
 var d={id:s.id,staffId:s.id,legacyStaffId:s.id,loginName:s.loginId||s.id,displayName:s.name,staffName:s.name,staffRole:s.role,role:authRole||staffRole(s),profileRole:authProfileRole||staffRole(s),authMethod:'staff-pin'};
 try{backing(!!remember).setItem(STAFF,JSON.stringify(d));backing(!!remember).setItem(START,String(Date.now()));
  sessionStorage.setItem(ACT,String(Date.now()));
  /* Porte系画面で名前+PINを二度聞かないよう既存セッションも置く */
  var porte=JSON.stringify({id:s.id,name:s.name,role:s.role,loginId:s.loginId,keepLogin:!!remember,loginDate:todayStr(),lastActiveAt:Date.now()});
  sessionStorage.setItem('porte_session',porte);sessionStorage.setItem('tb_me',porte);
  if(remember)localStorage.setItem('porte_session',porte);else localStorage.removeItem('porte_session');
  localStorage.setItem('porte_keep_login',remember?'1':'0')}catch(e){}
 profile=d;return d}
/* ── レジ用（閲覧者）ログイン: PINコード方式（職員と同じテンキー） ──
 PINはコードに書かない。実接続時は閲覧者アカウント（user@hitotsugi.local）へ
 hitotsugi-<PIN> でAuthログインする。
 ダミーモードは任意の4桁で通る（config.dummyRegisterPin を検証時に注入した場合のみ照合）。 */
async function signInRegister(pin,remember){pin=String(pin||'');
 if(!/^\d{4}$/.test(pin))throw new Error('4桁のPINを入れてください');
 if(dummy()&&cfg().dummyRegisterPin&&String(cfg().dummyRegisterPin)!==pin)throw new Error('暗証番号（PIN）が違います');
 var p=await signIn('register',pin,remember,'USER');return p}
/* 店舗側などRESTを直接叩く旧コードへ、ログイン中セッションのトークンを付ける。
   anon keyのままではRLSで止まるため。対象は新SupabaseのREST/Storageのみで、
   既にユーザートークンが付いている場合は触らない。 */
(function installFetchToken(){
 if(!global.fetch||global.__hitotsugiFetchToken)return;global.__hitotsugiFetchToken=true;
 var origFetch=global.fetch.bind(global);
 global.fetch=async function(input,init){
  try{
   if(!dummy()&&cfg().supabaseUrl){
    var url=typeof input==='string'?input:(input&&input.url)||'';
    if(url.indexOf(cfg().supabaseUrl+'/rest/v1/')===0||url.indexOf(cfg().supabaseUrl+'/storage/v1/')===0){
     var token=await getAccessToken();
     if(token){
      init=Object.assign({},init||{});
      var headers=new Headers(init.headers||(typeof input!=='string'&&input?input.headers:undefined));
      var auth=headers.get('Authorization')||'';
      if(!auth||auth==='Bearer '+cfg().supabaseAnonKey)headers.set('Authorization','Bearer '+token);
      if(!headers.get('apikey'))headers.set('apikey',cfg().supabaseAnonKey);
      init.headers=headers;
     }
    }
   }
  }catch(e){}
  return origFetch(input,init);
 };
})();
/* 件数上限（Supabase REST既定1000件）対策: range()で全件取得する共通ヘルパー。
   makeQueryは毎回新しいクエリ（order付きが望ましい）を返すこと。エラー時は例外（空扱いしない）。 */
async function fetchAllPages(makeQuery,opts){opts=opts||{};var pageSize=opts.pageSize||1000,maxRows=opts.maxRows||100000,all=[],offset=0;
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
global.HitotsugiAuth={fetchAllPages:fetchAllPages,fetchAllRestPages:fetchAllRestPages,getClient:getClient,getCurrentProfile:current,requireRole:requireRole,signIn:signIn,signInRegister:signInRegister,listStaff:listStaff,getAccessToken:getAccessToken,sessionHeaders:sessionHeaders,signInStaff:signInStaff,signOut:signOut,clearPortePinSession:clearPin,detectDevice:detectDevice,setDeviceType:setDeviceType,defaultRemember:defaultRemember,isDummyMode:dummy,get profile(){return profile}};
})(window);
