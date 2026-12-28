
function getUserScheduleForDate(user, dateStr) {
  if (!user) return {};
  const def = {
    scheduleDays: user.scheduleDays || '',
    scheduleStart: user.scheduleStart || '10:00',
    scheduleEnd: user.scheduleEnd || '16:00',
    bento: user.bento || 'なし',
    pickup: user.pickup || 'なし'
  };
  let hist = user.scheduleHistory;
  if (typeof hist === 'string' && hist.trim()) {
    try { hist = JSON.parse(hist); } catch(e) { hist = null; }
  }
  if (!hist || !Array.isArray(hist) || hist.length === 0) {
    return def;
  }
  const target = (typeof dateStr === 'string' && dateStr.length >= 10) ? dateStr.slice(0, 10) : new Date().toISOString().slice(0, 10);
  const sorted = hist.slice().filter(item => item && typeof item === 'object').sort((a, b) => {
    const da = a.startDate || a.effectiveDate || '1970-01-01';
    const db = b.startDate || b.effectiveDate || '1970-01-01';
    return db.localeCompare(da);
  });
  for (let i = 0; i < sorted.length; i++) {
    const sDate = sorted[i].startDate || sorted[i].effectiveDate || '1970-01-01';
    if (target >= sDate) {
      return Object.assign({}, def, sorted[i]);
    }
  }
  return def;
}


// ─── 共通ヘルパー（エスケープ・欠席判定・単価・同期状態） ───
function escHtml(v){return String(v==null?'':v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');}
function escJsAttr(v){return escHtml(String(v==null?'':v).replace(/\\/g,'\\\\').replace(/'/g,"\\'"));}
function csvCell(v){let t=String(v==null?'':v);if(/^[=+\-@\t\r]/.test(t))t="'"+t;return '"'+t.replace(/"/g,'""')+'"';}
function isAbsentStatus(status){const s=String(status||'');return ['欠席','通院','体調不良','公休','調整休','欠勤','お休み','キャンセル','利用曜日外'].includes(s)||s.includes('欠')||s.includes('休')||s.includes('通院')||s.includes('体調')||s.includes('利用曜日外');}
function isUserAbsent(u){return !!u && isAbsentStatus(u.status);}
function applyAbsentFinal(users){(users||[]).forEach(u=>{if(isUserAbsent(u)){u.wantsBento=false;u.bentoCount=0;u.selectedBentoIds=[];u.selectedBentoId='';u.selectionDate='';}});return users;}
// 選択していたお弁当分の在庫を戻す（食数減・注文なし・欠席/不要/曜日外への対象外化で使う）。
// 在庫は選択時点で減算済みのため、選択が消える経路では必ずこれを通す。
function restoreStockForBentoIds(ids){let changed=false;(ids||[]).filter(Boolean).forEach(id=>{const b=(typeof bentoMaster!=='undefined'?bentoMaster:[]).find(x=>x.id===id);if(b){restoreBentoStock(b,1);changed=true;}});return changed;}
// before にあって after に無い分（多重集合の差）を返す
function bentoIdsRemoved(before,after){const rest=(after||[]).filter(Boolean).slice();const removed=[];(before||[]).filter(Boolean).forEach(id=>{const i=rest.indexOf(id);if(i>=0)rest.splice(i,1);else removed.push(id);});return removed;}
function todayKeyForMenu(){return getTodayKey();}
function getBentoPrice(item){const p=item?parseInt(item.price,10):NaN;return (p>0)?p:500;}
let _bentoSyncBase={};
let _bentoDbStateKnown=false; // 初回同期でDB状態を確認するまで書き戻さない
let _bentoSyncState='idle';
function setBentoSyncStatus(state,text){
  _bentoSyncState=state;
  const el=document.getElementById('bentoSyncStatus');
  if(el){el.textContent=text;el.style.color=(state==='error')?'#c92a2a':(state==='saving'||state==='loading')?'#e67700':'#0ca678';}
  const box=document.getElementById('bentoSyncStatusBox');
  if(box){box.style.background=(state==='error')?'#fff5f5':(state==='saving'||state==='loading')?'#fff9db':'#e6fcf5';box.style.borderColor=(state==='error')?'#ffa8a8':(state==='saving'||state==='loading')?'#ffe066':'#63e6be';}
}
function mergeBentoMaster(remote,local,baseArr){
  if(!Array.isArray(remote)) return local;
  if(baseArr==null) return remote; // 基準不明の初回はDBを正とする（古い在庫の復活・二重返却防止）
  if(!remote.length){
    // DB側が空（全削除）なら古いマスタを復活させない。基準に無い新規分だけ残す
    const baseIds=new Set((baseArr||[]).map(b=>b&&b.id).filter(Boolean));
    return (local||[]).filter(b=>b&&b.id&&!baseIds.has(b.id));
  }
  if(!Array.isArray(local)||!local.length) return remote;
  const baseMap={};(baseArr||[]).forEach(b=>{if(b&&b.id)baseMap[b.id]=b;});
  const localMap={};local.forEach(b=>{if(b&&b.id)localMap[b.id]=b;});
  const merged=remote.map(rb=>{
    const lb=localMap[rb.id]; if(!lb) return rb;
    const bb=baseMap[rb.id];
    // ローカルで変わっていない項目はリモートを正とし、ロット数量は差分で合算する
    const out=Object.assign({},rb);
    ['name','category','icon','desc','price','isHidden'].forEach(k=>{
      if(!bb||JSON.stringify(lb[k])!==JSON.stringify(bb[k])) out[k]=lb[k];
    });
    const lotMap={};
    (rb.lots||[]).forEach(l=>{lotMap[l.id||(l.type+'_'+l.expDate)]=Object.assign({},l);});
    const baseLots={};((bb&&bb.lots)||[]).forEach(l=>{baseLots[l.id||(l.type+'_'+l.expDate)]=l;});
    (lb.lots||[]).forEach(l=>{
      const k=l.id||(l.type+'_'+l.expDate); const bl=baseLots[k];
      if(lotMap[k]){const delta=(parseInt(l.qty,10)||0)-(bl?(parseInt(bl.qty,10)||0):0);lotMap[k].qty=Math.max(0,(parseInt(lotMap[k].qty,10)||0)+delta);if(!bl||l.expDate!==bl.expDate)lotMap[k].expDate=l.expDate;}
      else if(!bl){lotMap[k]=Object.assign({},l);}
    });
    // ローカルで削除されたロット（baseにありlocalに無い）は除く。ただしリモートで数量が変わっていたら残す
    Object.keys(baseLots).forEach(k=>{
      const inLocal=(lb.lots||[]).some(l=>(l.id||(l.type+'_'+l.expDate))===k);
      if(!inLocal&&lotMap[k]&&(parseInt(lotMap[k].qty,10)||0)===(parseInt(baseLots[k].qty,10)||0)) delete lotMap[k];
    });
    out.lots=Object.values(lotMap).filter(l=>(parseInt(l.qty,10)||0)>0);
    recalculateBentoTotalStock(out);
    return out;
  });
  local.forEach(lb=>{if(lb&&lb.id&&!merged.some(b=>b.id===lb.id)&&!baseMap[lb.id])merged.push(lb);});
  return merged;
}

/**
 * ぽかぽか弁当 Web App - Main Logic (Porte integrated)
 */

// 30品目 初期マスターデータ
const DEFAULT_30_BENTO = [
  { id: 'b01', name: 'タラのトマトソース弁当', category: '魚', icon: '🐟', stock: 0, desc: 'ふっくらタラをコク旨トマトソースで煮込みました。' },
  { id: 'b02', name: 'アジの南蛮漬け弁当', category: '魚', icon: '🐟', stock: 0, desc: 'さっぱり酸味が食欲をそそる特製南蛮だれ。' },
  { id: 'b03', name: 'タラの白醤油焼き弁当', category: '魚', icon: '🐟', stock: 0, desc: '白醤油のやさしい風味が上品な和風弁当。' },
  { id: 'b04', name: '豚肉の生姜焼き弁当', category: '豚肉', icon: '🐖', stock: 0, desc: '生姜の香りが引き立つジューシーな一番人気！' },
  { id: 'b05', name: 'サバの味噌だれがけ弁当', category: '魚', icon: '🐟', stock: 0, desc: '濃厚でコクのある味噌だれがサバの旨みを引き立てます。' },
  { id: 'b06', name: 'レバニラ炒め弁当', category: '豚肉', icon: '🐖', stock: 0, desc: 'スタミナ満点！しゃきしゃきニラと特製ダレ。' },
  { id: 'b07', name: '鶏肉の山賊焼き弁当', category: '鶏肉', icon: '🐓', stock: 0, desc: 'ニンニク醤油が香ばしい長野名物の山賊焼き。' },
  { id: 'b08', name: '鶏肉とインゲンの味噌ダレ焼き弁当', category: '鶏肉', icon: '🐓', stock: 0, desc: '甘辛い味噌ダレと彩り豊かなインゲンがベストマッチ。' },
  { id: 'b09', name: '豚肉とチンゲン菜の塩ダレ炒め弁当', category: '豚肉', icon: '🐖', stock: 0, desc: '旨塩ダレでさっぱり仕上げたヘルシーな一品。' },
  { id: 'b10', name: '豚ロース肉と長葱のコチュジャン炒め弁当', category: '豚肉', icon: '🐖', stock: 0, desc: 'ほんのりピリ辛コチュジャンが後を引く美味しさ。' },
  { id: 'b11', name: 'ポークトマト煮弁当', category: '豚肉', icon: '🐖', stock: 0, desc: 'やわらか豚肉をじっくりトマトで煮込みました。' },
  { id: 'b12', name: '豚肉の甘辛炒め弁当', category: '豚肉', icon: '🐖', stock: 0, desc: 'ご飯が進む甘辛醤油ダレの定番人気。' },
  { id: 'b13', name: 'すき焼き風煮弁当', category: '牛肉', icon: '🐂', stock: 0, desc: '甘辛いすき焼きダレが染み込んだ満足感たっぷりの煮物。' },
  { id: 'b14', name: '牛肉のオイスター炒め弁当', category: '牛肉', icon: '🐂', stock: 0, desc: 'オイスターソースの深いコクと豊かな風味。' },
  { id: 'b15', name: '鶏の唐揚げ弁当', category: '鶏肉', icon: '🐓', stock: 0, desc: '外はカリッと中はジューシーなみんな大好き唐揚げ。' },
  { id: 'b16', name: '鶏肉のレモンクリーム弁当', category: '鶏肉', icon: '🐓', stock: 0, desc: 'さわやかなレモンの香りとクリーミーなソース。' },
  { id: 'b17', name: 'ホッケのみりん焼き弁当', category: '魚', icon: '🐟', stock: 0, desc: '脂ののったホッケをほんのり甘いみりん干し風に。' },
  { id: 'b18', name: 'アジの塩焼き弁当', category: '魚', icon: '🐟', stock: 0, desc: 'シンプルだからこそ魚の旨味が際立つ塩焼き。' },
  { id: 'b19', name: '野菜たっぷりエビマヨ弁当', category: '和食・その他', icon: '🦐', stock: 0, desc: 'プリプリ海老やまろやかマヨソース。' },
  { id: 'b20', name: '海老としめじの玉子とじ弁当', category: '和食・その他', icon: '🦐', stock: 0, desc: 'ふんわり優しい玉子で包んだお出汁の効いたお弁当。' },
  { id: 'b21', name: '若鶏の利休焼き弁当', category: '鶏肉', icon: '🐓', stock: 0, desc: '香ばしいゴマの香りが広がる伝統和風メニュー。' },
  { id: 'b22', name: '牛肉と茄子の麻婆ソース弁当', category: '牛肉', icon: '🐂', stock: 0, desc: 'ジューシーな茄子と牛肉のピリ辛本格麻婆。' },
  { id: 'b23', name: '野菜たっぷりキーマカレー弁当', category: '和食・その他', icon: '🍛', stock: 0, desc: 'スパイス香るマイルドで食べやすいキーマカレー。' },
  { id: 'b24', name: '韓国風焼肉炒め弁当', category: '牛肉', icon: '🐂', stock: 0, desc: '特製プルコギダレで炒めたしっかり味付けのお肉。' },
  { id: 'b25', name: '鶏の照焼き弁当', category: '鶏肉', icon: '🐓', stock: 0, desc: '照り照りの甘辛タレが絡む定番の照り焼き。' },
  { id: 'b26', name: 'チリソースミートボール弁当', category: '和食・その他', icon: '🧆', stock: 0, desc: '甘辛チリソースが食欲を刺激するミートボール。' },
  { id: 'b27', name: 'ズッキーニとチキンのトマト煮込み弁当', category: '鶏肉', icon: '🐓', stock: 0, desc: '彩り野菜とチキンのヘルシーな地中海風煮込み。' },
  { id: 'b28', name: '回鍋肉弁当', category: '豚肉', icon: '🐖', stock: 0, desc: 'シャキシャキキャベツと豚肉の甜麺醤炒め。' },
  { id: 'b29', name: '家常豆腐弁当', category: '和食・その他', icon: '🍲', stock: 0, desc: '香ばしく揚げた豆腐と野菜の和風あんかけ煮込み。' },
  { id: 'b30', name: '牛肉きのこの甘辛炒め弁当', category: '牛肉', icon: '🐂', stock: 0, desc: 'たっぷりのきのこ風味と牛肉の甘辛和風炒め。' }
];

// App State
let bentoMaster = [];
let todaysMenuIds = [];
let porteUsers = [];
let orderHistory = [];
let dailyOrders = {}; // 日別注文確定スナップショット { "2026-08-07": { status: 'CONFIRMED'|'DRAFT', confirmedAt: '...', orders: [...] } }
let showHiddenItems = false;
let currentSelectedMonth = '';
let currentCategoryFilter = 'ALL';
let currentSelectingBentoId = null;
let isOrderHistoryExpanded = true;
let showStaffInMatrix = false;

window.undoBulkStock = function() {
  const bak = localStorage.getItem('bento_master_backup_bulk');
  if (!bak) { showToast('戻せるバックアップがありません', 'info'); return; }
  if (!confirm('一律10食にする前の在庫に戻しますか？')) return;
  try { bentoMaster = JSON.parse(bak); bentoMaster.forEach(b => ensureBentoLots(b)); saveMaster(); renderAll(); showToast('在庫を元に戻しました', 'success'); } catch(e) { showToast('復元に失敗しました', 'warning'); }
};
window.toggleStaffInMatrix = function(checked) {
  showStaffInMatrix = !!checked;
  renderMonthlyMatrix();
};

window.toggleOrderHistoryExpand = function() {
  isOrderHistoryExpanded = !isOrderHistoryExpanded;
  renderStockSection();
};

let modalShowAll = false;
let tableShowAll = false;

// モーダル内 一時編集ロット
let tempModalLots = [];

let bentoRealtimeChannelApp = null;
async function initSupabaseRealtimeApp() {
  try {
    const SB = await getAuthenticatedSupabaseClient();
    if (!SB) return;
    if (bentoRealtimeChannelApp) {
      SB.removeChannel(bentoRealtimeChannelApp);
    }
    bentoRealtimeChannelApp = SB.channel('bento_sync_channel_app')
      .on('postgres_changes', { event: '*', schema: 'public', table: '設定' }, () => {
        syncFromSupabase();
      })
      .subscribe();
  } catch(e) {}
}

// DOM ready
document.addEventListener('DOMContentLoaded', async () => {
  initDate();
  loadData();
  setupTabs();
  setupEventListeners();
  initMonthlyMatrixMonthSelect();
  renderAll();
  
  initSupabaseRealtimeApp();

  const _loadedDateKey = getTodayKey();
  setInterval(() => {
    if (getTodayKey() !== _loadedDateKey) { location.reload(); }
  }, 30000);
  window.addEventListener('focus', () => {
    if (getTodayKey() !== _loadedDateKey) { location.reload(); return; }
    syncFromSupabase();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) syncFromSupabase();
  });

  // 端末間同期を最初に行い、Supabase上の最新注文・最新選択状態をまず取得
  try {
    const { url, key } = getSupabaseCredentials();
    if (url && key && typeof supabase !== 'undefined') {
      await syncFromSupabase();
      await fetchPorteDbAttendance(true); // その後にPorte DBから出欠・利用者更新
    }
  } catch (e) {
    console.warn('Auto fetch user data error:', e);
  }
});

function getTodayKey() {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function initDate() {
  const now = new Date();
  const days = ['日', '月', '火', '水', '木', '金', '土'];
  const formatted = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日(${days[now.getDay()]})`;
  document.getElementById('currentDateBadge').textContent = formatted;
}

function getOffsetDateStr(days) {
  const d = new Date();
  if (days) d.setDate(d.getDate() + days);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const date = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${date}`;
}

// ロットデータの整合性保証 ＆ 合計在庫数の自動同期
function ensureBentoLots(bento) {
  if (!bento.lots) {
    bento.lots = [];
  }
  recalculateBentoTotalStock(bento);
}

// ユーザーデータの正規化 (複数食スロット: 1食, 2食, 3食... 対応)
function normalizeUserData(u) {
  if (!u) return;
  if (isUserAbsent(u)) { u.wantsBento = false; u.bentoCount = 0; u.selectedBentoIds = []; u.selectedBentoId = ''; u.selectionDate = ''; return; }
  if ((Array.isArray(u.selectedBentoIds) && u.selectedBentoIds.some(Boolean)) || u.selectedBentoId) {
    u.wantsBento = true;
  }
  if (u.wantsBento === false) {
    u.bentoCount = 0;
  } else {
    if (!u.bentoCount || u.bentoCount < 1) {
      const bs = String(u.bentoVal || u.bento || '').trim();
      if (bs === '3食' || bs === '3' || bs === '3個') u.bentoCount = 3;
      else if (bs === '2食' || bs === '2' || bs === '2個') u.bentoCount = 2;
      else u.bentoCount = 1;
    }
  }

  if (!Array.isArray(u.selectedBentoIds)) {
    u.selectedBentoIds = [];
    if (u.selectedBentoId) {
      u.selectedBentoIds[0] = u.selectedBentoId;
    }
  }

  while (u.selectedBentoIds.length < u.bentoCount) {
    u.selectedBentoIds.push('');
  }
  if (u.selectedBentoIds.length > u.bentoCount) {
    u.selectedBentoIds = u.selectedBentoIds.slice(0, u.bentoCount);
  }

  u.selectedBentoId = u.selectedBentoIds[0] || '';
}

function getUserOrderedCount(u) {
  normalizeUserData(u);
  if (u.wantsBento === false || u.bentoCount <= 0) return 0;
  return (u.selectedBentoIds || []).filter(Boolean).length;
}

function getUserTargetCount(u) {
  normalizeUserData(u);
  if (u.wantsBento === false) return 0;
  return u.bentoCount || 1;
}

function isUserFullyOrdered(u) {
  normalizeUserData(u);
  if (u.wantsBento === false || u.bentoCount <= 0) return true;
  return (u.selectedBentoIds || []).filter(Boolean).length === u.bentoCount;
}

function recalculateBentoTotalStock(bento) {
  if (!bento.lots) bento.lots = [];
  bento.stock = bento.lots.reduce((sum, l) => sum + (parseInt(l.qty, 10) || 0), 0);
}

// 最長・最も早い賞味期限の取得
function getBentoEarliestExpDate(bento) {
  ensureBentoLots(bento);
  const activeLots = (bento.lots || []).filter(l => l.qty > 0);
  if (activeLots.length === 0) return '9999-12-31';
  activeLots.sort((a, b) => new Date(a.expDate) - new Date(b.expDate));
  return activeLots[0].expDate;
}

// 本日の5品の配列整理（在庫ありを優先、賞味期限ソートは行わない）
function sortTodaysMenuIdsByExpiration() {
  if (!todaysMenuIds || todaysMenuIds.length === 0) return;
  todaysMenuIds.sort((idA, idB) => {
    const bA = bentoMaster.find(b => b.id === idA);
    const bB = bentoMaster.find(b => b.id === idB);
    if (!bA) return 1;
    if (!bB) return -1;

    if (bA.stock > 0 && bB.stock <= 0) return -1;
    if (bA.stock <= 0 && bB.stock > 0) return 1;
    return 0;
  });
}

// FIFO（賞味期限が近い順）での在庫消費
function deductBentoStockFIFO(bento, count = 1) {
  ensureBentoLots(bento);
  if (bento.stock <= 0) return;

  bento.lots.sort((a, b) => new Date(a.expDate) - new Date(b.expDate));

  let remainingToDeduct = count;
  for (let i = 0; i < bento.lots.length; i++) {
    const lot = bento.lots[i];
    if (lot.qty >= remainingToDeduct) {
      lot.qty -= remainingToDeduct;
      remainingToDeduct = 0;
      break;
    } else {
      remainingToDeduct -= lot.qty;
      lot.qty = 0;
    }
  }

  bento.lots = bento.lots.filter(l => l.qty > 0);
  recalculateBentoTotalStock(bento);
}

function addBentoStockLot(bento, qty, expDate, type = 'ARRIVED') {
  ensureBentoLots(bento);
  const addQty = parseInt(qty, 10) || 0;
  if (addQty <= 0) return;

  const existingLot = (bento.lots || []).find(l => l.type === type && l.expDate === expDate);
  if (existingLot) {
    existingLot.qty += addQty;
  } else {
    bento.lots.push({
      id: 'lot_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
      type: type,
      qty: addQty,
      expDate: expDate
    });
  }
  bento.lots.sort((a, b) => new Date(a.expDate) - new Date(b.expDate));
  recalculateBentoTotalStock(bento);
}

// 注文キャンセル・変更時の在庫復元（既存ロットの賞味期限を維持し、勝手に延長しない）
function restoreBentoStock(bento, count = 1) {
  ensureBentoLots(bento);
  const addQty = parseInt(count, 10) || 1;
  if (addQty <= 0) return;

  if (Array.isArray(bento.lots) && bento.lots.length > 0) {
    bento.lots[0].qty += addQty;
  } else {
    addBentoStockLot(bento, addQty, getOffsetDateStr(7), 'RESTORED');
  }
  bento.lots.sort((a, b) => new Date(a.expDate) - new Date(b.expDate));
  recalculateBentoTotalStock(bento);
}

function cleanupAutoAttOrders() {
  let modified = false;
  let stockRestored = false;
  const todayKey = getTodayKey();
  const fakeAttSyncDates = ['2026-10-05', '2026-10-01', '2026-09-25', '2026-08-19', '2026-08-10', '2026-08-05', '2026-08-03'];

  // 1. dailyOrders から出欠連携による自動割り当て注文や偽の ord_att_ 注文データを完全削除
  if (dailyOrders && typeof dailyOrders === 'object') {
    Object.keys(dailyOrders).forEach(dateKey => {
      const dayRecord = dailyOrders[dateKey];
      if (dayRecord) {
        const isAttSync = dayRecord.confirmedAt && String(dayRecord.confirmedAt).includes('出欠連携');
        if (Array.isArray(dayRecord.orders)) {
          const originalCount = dayRecord.orders.length;
          dayRecord.orders = dayRecord.orders.filter(o => {
            if (!o) return false;
            const isAttAuto = (o.orderId && String(o.orderId).startsWith('ord_att_')) || (o.id && String(o.id).startsWith('ord_att_'));
            if (isAttAuto) return false;
            // 出欠連携日におけるタラトマト（b01）や自動割り当て注文を削除
            if (isAttSync && (o.bentoId === 'b01' || (o.bentoName && o.bentoName.includes('タラ')))) {
              return false;
            }
            if (fakeAttSyncDates.includes(dateKey) && (o.bentoId === 'b01' || (o.bentoName && o.bentoName.includes('タラ')))) {
              return false;
            }
            return true;
          });
          if (dayRecord.orders.length !== originalCount) {
            modified = true;
          }
        }

        // 出欠連携日で注文が0件になった場合は、日別確定データ自体をクリーンアップ
        if (isAttSync && (!dayRecord.orders || dayRecord.orders.length === 0)) {
          delete dailyOrders[dateKey];
          modified = true;
        } else if (dateKey === todayKey && dayRecord.orders && dayRecord.orders.length === 0 && dayRecord.status === 'CONFIRMED') {
          dayRecord.status = 'DRAFT';
          dayRecord.confirmedAt = null;
          modified = true;
        }
      }
    });
  }

  // 2. orderHistory から自動生成された偽の注文ログデータを削除
  if (Array.isArray(orderHistory)) {
    const originalHistCount = orderHistory.length;
    orderHistory = orderHistory.filter(o => {
      if (!o) return false;
      const isAttAuto = (o.id && String(o.id).startsWith('ord_att_')) || (o.orderId && String(o.orderId).startsWith('ord_att_'));
      if (isAttAuto) return false;

      // 過去に出欠連携フォールバックで生成されたタラトマト(b01)の偽ログを削除
      if (o.bentoId === 'b01' || (o.bentoName && o.bentoName.includes('タラ'))) {
        if (fakeAttSyncDates.includes(o.dateKey)) return false;
      }

      // 実注文ログは端末間同期で保護するため自動削除しない
      return true;
    });
    if (orderHistory.length !== originalHistCount) {
      modified = true;
    }
  }

  // 3. 当日の dailyOrders から欠席・不要・曜日外利用者の注文を削除し、在庫を戻す
  //    （選択時点で減算済みのため、消すだけでは在庫が戻らない。削除キーを残して復活も防ぐ）
  if (dailyOrders && dailyOrders[todayKey] && Array.isArray(dailyOrders[todayKey].orders)) {
    const removedOrders = [];
    dailyOrders[todayKey].orders = dailyOrders[todayKey].orders.filter(o => {
      if (!o) return false;
      const u = (porteUsers || []).find(user =>
        (o.userId && String(user.id).trim() === String(o.userId).trim()) ||
        (o.userName && String(user.name).trim() === String(o.userName).trim())
      );
      if (u) {
        const isStaff = u.type === '👔 スタッフ' || u.isStaff || String(u.name || '').includes('👔');
        // スタッフ注文と、手動で対象にした人（お弁当不要でも明示追加）は消さない
        if (!isStaff && (isUserAbsent(u) || (u.wantsBento === false && !u.bentoManualOverride))) {
          removedOrders.push(o);
          return false;
        }
      }
      return true;
    });
    if (removedOrders.length > 0) {
      const dk = new Set(dailyOrders[todayKey].deletedKeys || []);
      removedOrders.forEach(o => dk.add(`${o.userId || o.userName}_${o.slotIndex || 0}`));
      dailyOrders[todayKey].deletedKeys = Array.from(dk);
      if (dailyOrders[todayKey].orders.length === 0 && dailyOrders[todayKey].status === 'CONFIRMED') {
        dailyOrders[todayKey].status = 'DRAFT';
        dailyOrders[todayKey].confirmedAt = null;
        dailyOrders[todayKey].statusUpdatedAt = Date.now();
      }
      if (restoreStockForBentoIds(removedOrders.map(o => o.bentoId))) stockRestored = true;
      modified = true;
    }
  }

  // 4. 当日の dailyOrders の誤確定（11:30の不具合による自動引き継ぎ注文）を完全初期化
  if (dailyOrders && dailyOrders['2026-11-02']) {
    const rec = dailyOrders['2026-11-02'];
    if (rec.confirmedAt && rec.confirmedAt.includes('11:30')) {
      delete dailyOrders['2026-11-02'];
      modified = true;
    }
  }

  // 11:30の不具合による注文履歴ログを削除
  if (Array.isArray(orderHistory)) {
    const prevLen = orderHistory.length;
    orderHistory = orderHistory.filter(o => {
      if (o.dateKey === '2026-11-02' && (String(o.id).includes('1793586617921') || String(o.date).includes('11:30'))) {
        return false;
      }
      return true;
    });
    if (orderHistory.length !== prevLen) modified = true;
  }

  // 5. 本日注文が未確定または空の場合、本日明示的に選択されていない利用者の選択を空に初期化
  const todayOrders = (dailyOrders[todayKey] && Array.isArray(dailyOrders[todayKey].orders)) ? dailyOrders[todayKey].orders : [];
  if (todayOrders.length === 0 && Array.isArray(porteUsers)) {
    porteUsers.forEach(u => {
      if (!u.selectionDate || u.selectionDate !== todayKey) {
        if (u.selectedBentoIds && u.selectedBentoIds.some(Boolean)) {
          u.selectedBentoId = '';
          u.selectedBentoIds = Array(u.bentoCount || 1).fill('');
          modified = true;
        }
      }
    });
  }

  if (modified) {
    if (stockRestored) saveMaster();
    saveDailyOrdersToSupabase();
    saveOrderHistoryToSupabase();
    savePorteUsers();
  }
}

function loadData() {
  const savedMaster = localStorage.getItem('bento_master');
  if (savedMaster) {
    try {
      const parsedMaster = JSON.parse(savedMaster);
      bentoMaster = Array.isArray(parsedMaster) ? parsedMaster : JSON.parse(JSON.stringify(DEFAULT_30_BENTO));
    } catch(e) {
      bentoMaster = JSON.parse(JSON.stringify(DEFAULT_30_BENTO));
    }
  } else {
    bentoMaster = JSON.parse(JSON.stringify(DEFAULT_30_BENTO));
  }

  bentoMaster.forEach(b => ensureBentoLots(b));

  const _menuDate = localStorage.getItem('bento_todays_menu_date');
  if (_menuDate && _menuDate !== getTodayKey()) {
    localStorage.removeItem('bento_todays_menu');
    localStorage.setItem('bento_todays_menu_date', getTodayKey());
  }
  const savedTodays = localStorage.getItem('bento_todays_menu');
  if (savedTodays) {
    try {
      todaysMenuIds = JSON.parse(savedTodays);
    } catch(e) {
      todaysMenuIds = [];
    }
  } else {
    todaysMenuIds = [];
  }

  const savedUsers = localStorage.getItem('bento_porte_users');
  if (savedUsers) {
    try {
      const parsedUsers = JSON.parse(savedUsers);
      porteUsers = Array.isArray(parsedUsers) ? parsedUsers : [];
    } catch(e) {
      porteUsers = [];
    }
  }
  if (localStorage.getItem('bento_porte_users_date') !== getTodayKey()) {
    porteUsers.forEach(u => { u.selectedBentoId = ''; u.selectedBentoIds = []; u.selectionDate = ''; });
  }
  porteUsers.forEach(u => normalizeUserData(u));

  const savedOrders = localStorage.getItem('bento_order_history');
  if (savedOrders) {
    try {
      orderHistory = JSON.parse(savedOrders);
    } catch(e) {
      orderHistory = [];
    }
  }

  const savedDailyOrders = localStorage.getItem('bento_daily_orders');
  if (savedDailyOrders) {
    try {
      dailyOrders = JSON.parse(savedDailyOrders);
    } catch(e) {
      dailyOrders = {};
    }
  }

  cleanupAutoAttOrders();



  // 日付チェック：日が変わっていた場合、前日の選択(selectedBentoId)が当日に上書きされないよう自動切り替え
  const todayKey = getTodayKey();
  const lastActiveDate = localStorage.getItem('bento_last_active_date');
  if (lastActiveDate && lastActiveDate !== todayKey) {
    // 押し忘れ防止オートセーブ：前日の確定データが存在せず、選択中のお弁当がある場合は前日日付で自動確定保存
    if (!dailyOrders[lastActiveDate] || dailyOrders[lastActiveDate].status !== 'CONFIRMED') {
      const snapshot = [];
      porteUsers.forEach(u => {
        normalizeUserData(u);
        if (!isUserAbsent(u) && u.wantsBento !== false && u.bentoCount > 0 && u.selectionDate === lastActiveDate) {
          (u.selectedBentoIds || [u.selectedBentoId]).filter(Boolean).forEach((bId, slotIdx) => {
            const bento = bentoMaster.find(b => b.id === bId);
            snapshot.push({
              userId: u.id,
              userName: u.name,
              userKana: u.kana || '',
              slotIndex: slotIdx,
              slotName: (slotIdx + 1) + '食目',
              bentoId: bId,
              bentoName: bento ? bento.name : '不明なお弁当',
              bentoIcon: bento ? bento.icon : '🍱',
              category: bento ? bento.category : '',
              price: getBentoPrice(bento)
            });
          });
        }
      });

      if (snapshot.length > 0) {
        dailyOrders[lastActiveDate] = {
          status: 'DRAFT',
          confirmedAt: null,
          orders: snapshot
        };
        saveDailyOrders();

        // 注文・受付履歴ログ (orderHistory) にも前日分を追加・保存
        const parts = lastActiveDate.split('-');
        const mStr = (parts.length === 3) ? `${parseInt(parts[1], 10)}/${parseInt(parts[2], 10)} 23:59` : lastActiveDate;
        snapshot.forEach(s => {
          if (orderHistory.some(ord => ord.dateKey === lastActiveDate && String(ord.userId) === String(s.userId) && (ord.slotIndex||0) === s.slotIndex)) return;
          orderHistory.unshift({
            id: 'ord_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
            date: mStr,
            dateKey: lastActiveDate,
            userId: s.userId,
            userName: s.userName,
            slotIndex: s.slotIndex,
            slotName: s.slotName,
            bentoId: s.bentoId,
            bentoName: s.bentoName,
            category: s.category,
            price: s.price
          });
        });
        saveOrderHistory();
      }
    }

    // 本日の未確定選択状態をクリア
    porteUsers.forEach(u => {
      u.selectedBentoId = '';
      u.selectedBentoIds = Array(u.bentoCount || 1).fill('');
      u.selectionDate = '';
    });
    localStorage.setItem('bento_porte_users_date', todayKey);
    savePorteUsers();
  }
  localStorage.setItem('bento_last_active_date', todayKey);

  syncOrderHistoryWithDailyOrders();
  autoReplaceSoldOutMenu();
}

function saveMaster() {
  saveMasterToSupabase().catch(function () { /* 失敗表示は保存処理側で済み */ });
}

function saveTodaysMenu() {
  saveTodaysMenuToSupabase().catch(function () { /* 失敗表示は保存処理側で済み */ });
}

function savePorteUsers() {
  const todayKey = getTodayKey();
  localStorage.setItem('bento_porte_users', JSON.stringify(porteUsers));
  localStorage.setItem('bento_porte_users_date', todayKey);
  savePorteUsersToSupabase().catch(function () { /* 失敗表示は保存処理側で済み */ });
  updateAndSaveDailyOrdersAndHistory();
}

async function savePorteUsersToSupabase() {
  await Promise.all([
    saveSettingToSupabase('bento_porte_users', () => JSON.stringify(porteUsers)),
    saveSettingToSupabase('bento_porte_users_date', () => getTodayKey())
  ]);
}

function updateAndSaveDailyOrdersAndHistory() {
  const todayKey = getTodayKey();
  const currentOrders = [];
  porteUsers.forEach(u => {
    normalizeUserData(u);
    if (!isUserAbsent(u) && u.wantsBento !== false && Array.isArray(u.selectedBentoIds)) {
      u.selectedBentoIds.forEach((bId, idx) => {
        if (bId) {
          const b = bentoMaster.find(item => item.id === bId);
          currentOrders.push({
            userId: u.id,
            userName: u.name,
            slotIndex: idx,
            slotName: u.bentoCount > 1 ? `${idx + 1}食目` : '1食目',
            bentoId: bId,
            bentoName: b ? b.name : '不明なお弁当',
            category: b ? b.category : '',
            price: getBentoPrice(b)
          });
        }
      });
    }
  });

  const isAlreadyConfirmed = (dailyOrders[todayKey] && dailyOrders[todayKey].status === 'CONFIRMED');
  const existingConfirmedAt = (dailyOrders[todayKey] && dailyOrders[todayKey].confirmedAt) ? dailyOrders[todayKey].confirmedAt : (isAlreadyConfirmed ? new Date().toLocaleString('ja-JP') : null);

  const _prevRecord = dailyOrders[todayKey] || {};
  const _prevOrders = Array.isArray(_prevRecord.orders) ? _prevRecord.orders : [];
  const _prevDeleted = Array.isArray(_prevRecord.deletedKeys) ? _prevRecord.deletedKeys : [];
  const _curKeys = new Set(currentOrders.map(o => `${o.userId || o.userName}_${o.slotIndex || 0}`));
  const _deletedKeys = Array.from(new Set(_prevDeleted.concat(_prevOrders.filter(o => !_curKeys.has(`${o.userId || o.userName}_${o.slotIndex || 0}`)).map(o => `${o.userId || o.userName}_${o.slotIndex || 0}`)))).filter(k => !_curKeys.has(k));
  // 変わっていない注文は元の更新時刻を保つ（古い端末の保存で「新しい注文」に見せない）
  currentOrders.forEach(o => {
    const prev = _prevOrders.find(x => String(x.userId || x.userName) === String(o.userId || o.userName) && (x.slotIndex || 0) === (o.slotIndex || 0));
    o.updatedAt = (prev && prev.bentoId === o.bentoId) ? (prev.updatedAt || 0) : Date.now();
  });
  const _newStatus = (isAlreadyConfirmed && currentOrders.length > 0) ? 'CONFIRMED' : 'DRAFT';
  dailyOrders[todayKey] = {
    status: _newStatus,
    confirmedAt: (_newStatus === 'CONFIRMED') ? existingConfirmedAt : null,
    orders: currentOrders,
    deletedKeys: _deletedKeys,
    updatedAt: Date.now(),
    statusUpdatedAt: (_prevRecord.status === _newStatus) ? (_prevRecord.statusUpdatedAt || 0) : Date.now()
  };

  saveDailyOrders();

  const parts = todayKey.split('-');
  const now = new Date();
  const timeStr = `${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`;
  const dateLabel = (parts.length === 3) ? `${parseInt(parts[1], 10)}/${parseInt(parts[2], 10)} ${timeStr}` : todayKey;

  // 当日有効な注文以外を orderHistory から削除
  orderHistory = orderHistory.filter(h => {
    if (h.dateKey !== todayKey) return true;
    return currentOrders.some(o => String(o.userId) === String(h.userId) && o.slotIndex === h.slotIndex);
  });

  currentOrders.forEach(o => {
    const existingIndex = orderHistory.findIndex(h => h.dateKey === todayKey && String(h.userId) === String(o.userId) && h.slotIndex === o.slotIndex);
    if (existingIndex >= 0) {
      orderHistory[existingIndex].bentoId = o.bentoId;
      orderHistory[existingIndex].bentoName = o.bentoName;
      orderHistory[existingIndex].category = o.category;
      orderHistory[existingIndex].price = o.price;
    } else {
      orderHistory.unshift({
        id: 'ord_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
        date: dateLabel,
        dateKey: todayKey,
        userId: o.userId,
        userName: o.userName,
        slotIndex: o.slotIndex,
        slotName: o.slotName,
        bentoId: o.bentoId,
        bentoName: o.bentoName,
        category: o.category,
        price: o.price
      });
    }
  });

  saveOrderHistory();
}

function saveOrderHistory() {
  saveOrderHistoryToSupabase().catch(function () { /* 失敗表示は保存処理側で済み */ });
}

function saveDailyOrders() {
  localStorage.setItem('bento_daily_orders', JSON.stringify(dailyOrders));
  saveDailyOrdersToSupabase().catch(function () { /* 失敗表示は保存処理側で済み */ });
}

let _bentoSaveWarnedAt = 0;
function notifyBentoSaveFailure(e) {
  console.warn('bento save failed:', e);
  if (Date.now() - _bentoSaveWarnedAt < 15000) return;
  _bentoSaveWarnedAt = Date.now();
  const msg = '⚠️ 保存できませんでした（この端末内にだけ残っています）。権限・接続を確認してください';
  if (typeof showToast === 'function') showToast(msg, 'error');
  else alert(msg);
}

// 同じキーの保存は直列化する。並行保存が互いのCASを潰して
// 「保存できませんでした」になったり古い値で上書きしたりしないため。
// 実行待ちの間に来た保存は最新値だけを残して1回にまとめる。
const _bentoSaveQueues = {};
function saveSettingToSupabase(keyName, jsonValueStr) {
  let q = _bentoSaveQueues[keyName];
  if (!q) q = _bentoSaveQueues[keyName] = { running: false, pending: null };
  if (q.running) {
    if (!q.pending) q.pending = { value: jsonValueStr, waiters: [] };
    else q.pending.value = jsonValueStr; // 最新の状態だけ保存する
    return new Promise((resolve, reject) => q.pending.waiters.push({ resolve, reject }));
  }
  q.running = true;
  const run = async (value) => {
    try {
      return await saveSettingToSupabaseNow(keyName, value);
    } finally {
      const pending = q.pending;
      q.pending = null;
      if (pending) {
        run(pending.value).then(
          v => pending.waiters.forEach(w => w.resolve(v)),
          e => pending.waiters.forEach(w => w.reject(e))
        );
      } else {
        q.running = false;
      }
    }
  };
  return run(jsonValueStr);
}

function _bentoIsMissingVersionColumnError(e) {
  /* version列が無い（修正SQL_19未実行）場合だけ従来方式へ落とすための判定 */
  var msg = String((e && e.message) || '');
  return !!(e && (e.code === '42703' || e.code === 'PGRST204' ||
    (/version/i.test(msg) && /(does not exist|could not find|column|schema cache)/i.test(msg))));
}
async function saveSettingToSupabaseNow(keyName, jsonValueOrProvider) {
  setBentoSyncStatus('saving', '🔄 保存中…');
  try {
    if (!_bentoDbStateKnown) {
      await syncFromSupabase();
      if (!_bentoDbStateKnown) throw new Error('最新のデータを取得できていないため保存を止めました。再読み込みしてください');
    }
    const SB = await getAuthenticatedSupabaseClient();
    if (!SB) throw new Error('接続を確認してください');
    // 他端末と競合したら、読み直してマージし直す（最大3回）。それでも駄目なら失敗として知らせる
    for (let attempt = 0; attempt < 3; attempt++) {
      // 関数の場合は実行時点の最新状態を使う（同期で取り込んだ他端末分を古い写しで上書きしない）
      const jsonValueStr = (typeof jsonValueOrProvider === 'function') ? jsonValueOrProvider() : jsonValueOrProvider;
      /* CAS条件は value 全体でなく version 列を使う（value条件はURLが長すぎて保存が落ちる）。
         version列が無い間は従来の value 条件にフォールバックする */
      let checkRes = await SB.from('設定').select('key,value,version').eq('key', keyName);
      if (checkRes.error && _bentoIsMissingVersionColumnError(checkRes.error)) {
        checkRes = await SB.from('設定').select('key,value').eq('key', keyName);
      }
      if (checkRes.error) throw checkRes.error;
      let valueToSave = jsonValueStr;
      const remoteValue = (checkRes.data && checkRes.data.length > 0) ? checkRes.data[checkRes.data.length - 1].value : null;
      const baseValue = _bentoSyncBase[keyName];
      if (baseValue !== undefined && baseValue !== null && remoteValue === null) {
        throw new Error('データが他の端末で削除されています。再読み込みしてください');
      }
      // 他端末が先に保存していたら、丸ごと上書きせずマージしてから書く
      if (remoteValue && baseValue !== undefined && remoteValue !== baseValue && remoteValue !== jsonValueStr) {
        const remote = JSON.parse(remoteValue);
        const local = JSON.parse(jsonValueStr);
        const baseParsed = baseValue ? JSON.parse(baseValue) : null;
        let merged = null;
        if (keyName === 'bento_daily_orders') merged = mergeDailyOrders(remote, local, baseParsed);
        else if (keyName === 'bento_order_history') merged = mergeOrderHistory(remote, local, baseParsed);
        else if (keyName === 'bento_porte_users') merged = applyAbsentFinal(mergePorteUsers(remote, local, baseParsed));
        else if (keyName === 'bento_master') merged = mergeBentoMaster(remote, local, baseParsed);
        else if (keyName === 'bento_todays_menu') merged = remote;
        if (merged !== null) {
          valueToSave = JSON.stringify(merged);
          if (keyName === 'bento_daily_orders') { dailyOrders = merged; localStorage.setItem('bento_daily_orders', valueToSave); }
          if (keyName === 'bento_order_history') { orderHistory = merged; localStorage.setItem('bento_order_history', valueToSave); }
          if (keyName === 'bento_porte_users') { porteUsers = merged; localStorage.setItem('bento_porte_users', valueToSave); }
          if (keyName === 'bento_master') { bentoMaster = merged; bentoMaster.forEach(b => ensureBentoLots(b)); localStorage.setItem('bento_master', valueToSave); }
          if (keyName === 'bento_todays_menu') { todaysMenuIds = merged; localStorage.setItem('bento_todays_menu', valueToSave); }
        }
      }
      let res;
      if (checkRes.data && checkRes.data.length > 0) {
        let qq = SB.from('設定').update({ value: valueToSave }).eq('key', keyName);
        const remoteRow = checkRes.data[checkRes.data.length - 1];
        if (remoteRow && remoteRow.version !== undefined) {
          qq = (remoteRow.version === null) ? qq.is('version', null) : qq.eq('version', remoteRow.version);
        } else if (typeof remoteValue === 'string') qq = qq.eq('value', remoteValue);
        res = await qq.select();
      } else {
        res = await SB.from('設定').insert({ key: keyName, value: valueToSave }).select();
      }
      if (res.error) throw res.error;
      if (!res.data || res.data.length === 0) {
        // CAS競合: 基準を進めずに読み直して再試行する
        if (attempt < 2) continue;
        throw new Error('保存できませんでした（他の端末で先に変更されたか、権限がありません）。再読み込みして確認してください');
      }
      _bentoSyncBase[keyName] = valueToSave;
      if (valueToSave !== jsonValueStr && typeof renderAll === 'function') { try { renderAll(); } catch(e) {} }
      const now = new Date();
      setBentoSyncStatus('ok', `✅ 保存済み ${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`);
      return valueToSave;
    }
  } catch(e) {
    setBentoSyncStatus('error', '⚠️ 保存失敗（この端末内のみ）');
    notifyBentoSaveFailure(e);
    throw e;
  }
}

async function saveDailyOrdersToSupabase() {
  localStorage.setItem('bento_daily_orders', JSON.stringify(dailyOrders));
  await saveSettingToSupabase('bento_daily_orders', () => { localStorage.setItem('bento_daily_orders', JSON.stringify(dailyOrders)); return JSON.stringify(dailyOrders); });
}

// 3-wayマージ: 基準（前回同期値）と比べて変わった側を採用する。
// ORマージ（どちらかにあれば残す）だと、取消・お弁当不要・確定解除が
// 古い端末の値で復活してしまうため、削除・解除も「変更」として扱う。
function mergeDailyOrders(remoteOrders, localOrders, baseOrders) {
  if (!remoteOrders || typeof remoteOrders !== 'object') return localOrders || {};
  if (!localOrders || typeof localOrders !== 'object') return remoteOrders;
  if (baseOrders == null) return remoteOrders; // 基準不明の初回はDBを正とする
  const merged = {};
  const dateKeys = new Set([].concat(Object.keys(remoteOrders), Object.keys(localOrders), Object.keys(baseOrders || {})));
  dateKeys.forEach(dateKey => {
    const remoteRecord = remoteOrders[dateKey];
    const localRecord = localOrders[dateKey];
    const baseRecord = (baseOrders || {})[dateKey];
    if (!remoteRecord && !localRecord) return;
    if (!remoteRecord) {
      // DB側で消えた日付は、基準から変わっていない限り復活させない
      if (baseRecord && JSON.stringify(localRecord) === JSON.stringify(baseRecord)) return;
      merged[dateKey] = localRecord; return;
    }
    if (!localRecord) {
      // この端末で消えた日付は、DB側が基準から変わっていない限り消えたままにする
      if (baseRecord && JSON.stringify(remoteRecord) === JSON.stringify(baseRecord)) return;
      merged[dateKey] = remoteRecord; return;
    }
    const deleted = new Set([].concat(remoteRecord.deletedKeys || [], localRecord.deletedKeys || []));
    const keyOf = o => `${o.userId || o.userName}_${o.slotIndex || 0}`;
    const mapOf = rec => {
      const m = {};
      (Array.isArray(rec && rec.orders) ? rec.orders : []).forEach(o => { if (o) m[keyOf(o)] = o; });
      return m;
    };
    const rMap = mapOf(remoteRecord), lMap = mapOf(localRecord), bMap = mapOf(baseRecord);
    const orderMap = {};
    new Set([].concat(Object.keys(rMap), Object.keys(lMap), Object.keys(bMap))).forEach(k => {
      if (deleted.has(k)) return;
      const r = rMap[k], l = lMap[k], b = bMap[k];
      const same = (x, y) => JSON.stringify(x || null) === JSON.stringify(y || null);
      let chosen;
      if (same(l, b)) chosen = r;            // この端末は未変更 → DB側（取消含む）
      else if (same(r, b)) chosen = l;       // DB側は未変更 → この端末（取消含む）
      else if (!r || !l) chosen = null;      // 両方変更で片方が取消 → 取消を優先
      else chosen = ((l.updatedAt || 0) > (r.updatedAt || 0)) ? l : r;
      if (chosen) orderMap[k] = chosen;
    });
    const orders = Object.values(orderMap);
    // 確定状態も3-way。解除（CONFIRMED→DRAFT）が古い確定で上書きされない
    const rStatus = remoteRecord.status === 'CONFIRMED' ? 'CONFIRMED' : 'DRAFT';
    const lStatus = localRecord.status === 'CONFIRMED' ? 'CONFIRMED' : 'DRAFT';
    const bStatus = baseRecord && baseRecord.status === 'CONFIRMED' ? 'CONFIRMED' : 'DRAFT';
    let status;
    if (lStatus === bStatus) status = rStatus;
    else if (rStatus === bStatus) status = lStatus;
    else status = ((localRecord.statusUpdatedAt || 0) > (remoteRecord.statusUpdatedAt || 0)) ? lStatus : rStatus;
    if (orders.length === 0) status = 'DRAFT';
    merged[dateKey] = {
      status: status,
      confirmedAt: status === 'CONFIRMED'
        ? ((status === lStatus && lStatus !== rStatus) ? localRecord.confirmedAt : (remoteRecord.confirmedAt || localRecord.confirmedAt))
        : null,
      orders: orders,
      deletedKeys: Array.from(deleted).filter(k => !orderMap[k]),
      updatedAt: Math.max(remoteRecord.updatedAt || 0, localRecord.updatedAt || 0),
      statusUpdatedAt: Math.max(remoteRecord.statusUpdatedAt || 0, localRecord.statusUpdatedAt || 0)
    };
  });
  return merged;
}

function bentoUserState(u, todayKey) {
  if (!u || isUserAbsent(u) || u.wantsBento === false) {
    return { wants: false, count: 0, ids: [], manual: false, ts: (u && u.bentoUpdatedAt) || 0 };
  }
  const rawIds = (u.selectionDate === todayKey)
    ? (Array.isArray(u.selectedBentoIds) ? u.selectedBentoIds : (u.selectedBentoId ? [u.selectedBentoId] : []))
    : [];
  let count = parseInt(u.bentoCount, 10) || 0;
  if (count < 1) count = Math.max(1, rawIds.filter(Boolean).length);
  const ids = [];
  for (let i = 0; i < count; i++) ids[i] = rawIds[i] || '';
  return { wants: true, count: count, ids: ids, manual: !!u.bentoManualOverride, ts: u.bentoUpdatedAt || 0 };
}
function sameBentoUserState(a, b) {
  return a.wants === b.wants && a.count === b.count && JSON.stringify(a.ids) === JSON.stringify(b.ids);
}

function mergePorteUsers(remoteUsers, localUsers, baseUsers) {
  if (!Array.isArray(remoteUsers)) return applyAbsentFinal(localUsers || []);
  if (remoteUsers.length === 0) return []; // DB側が空なら端末内の古い利用者リストを復活させない
  if (!Array.isArray(localUsers) || localUsers.length === 0) return applyAbsentFinal(remoteUsers);
  const todayKey = getTodayKey();
  const keyOf = u => String((u && (u.id || u.name)) || '').trim();
  const localMap = {}, baseMap = {};
  localUsers.forEach(u => { if (u && (u.id || u.name)) localMap[keyOf(u)] = u; });
  (Array.isArray(baseUsers) ? baseUsers : []).forEach(u => { if (u && (u.id || u.name)) baseMap[keyOf(u)] = u; });
  const hasBase = Array.isArray(baseUsers);
  const merged = remoteUsers.map(ru => {
    if (!ru) return ru;
    const lu = localMap[keyOf(ru)];
    if (!lu) return ru;
    const res = Object.assign({}, lu, ru);
    const rState = bentoUserState(ru, todayKey);
    const lState = bentoUserState(lu, todayKey);
    let chosen;
    if (!hasBase) {
      // 基準が無い場合（出欠DBからの読み込み等）は remote の要否・欠席を正とする。
      // 対象者で remote に選択が無いときだけ、この端末の選択を引き継ぐ
      chosen = (rState.wants && !rState.ids.some(Boolean) && lState.wants)
        ? { wants: true, count: Math.max(rState.count, lState.count), ids: lState.ids.slice(), manual: lState.manual, ts: lState.ts }
        : rState;
      if (chosen.wants) {
        while (chosen.ids.length < chosen.count) chosen.ids.push('');
        chosen.ids = chosen.ids.slice(0, chosen.count);
      }
    } else {
      const bState = bentoUserState(baseMap[keyOf(ru)], todayKey);
      if (sameBentoUserState(lState, bState)) chosen = rState;       // 未変更 → DB側（取消・不要含む）
      else if (sameBentoUserState(rState, bState)) chosen = lState;  // DB未変更 → この端末
      else if (lState.ts !== rState.ts) chosen = (lState.ts > rState.ts) ? lState : rState;
      else if (!rState.wants || !lState.wants) chosen = !rState.wants ? rState : lState; // 同時刻は不要・取消を優先
      else if (!rState.ids.some(Boolean) || !lState.ids.some(Boolean)) chosen = !rState.ids.some(Boolean) ? rState : lState;
      else chosen = rState;
    }
    res.wantsBento = chosen.wants;
    res.bentoCount = chosen.count;
    res.selectedBentoIds = chosen.ids.slice();
    res.selectedBentoId = chosen.ids[0] || '';
    res.selectionDate = chosen.ids.some(Boolean) ? todayKey : '';
    res.bentoManualOverride = chosen.manual;
    res.bentoUpdatedAt = Math.max(rState.ts, lState.ts);
    return res;
  });
  // DB（remote）にいない人は足し戻さない（退所・削除者の復活防止）
  return applyAbsentFinal(merged);
}

function applyDailyOrdersToPorteUsers(dailyOrdersObj, usersArray) {
  if (!dailyOrdersObj || !Array.isArray(usersArray)) return usersArray;

  usersArray.forEach(u => {
    normalizeUserData(u);
  });

  const todayKey = getTodayKey();
  const dayRecord = dailyOrdersObj[todayKey];
  if (!dayRecord || !Array.isArray(dayRecord.orders)) return usersArray;
  const deleted = new Set(dayRecord.deletedKeys || []);

  dayRecord.orders.forEach(ord => {
    if (!ord || (!ord.userId && !ord.userName)) return;
    if (deleted.has(`${ord.userId || ord.userName}_${ord.slotIndex || 0}`)) return;
    const u = usersArray.find(item =>
      (ord.userId && String(item.id).trim() === String(ord.userId).trim()) ||
      (ord.userName && String(item.name).trim() === String(ord.userName).trim())
    );
    // 欠席・お弁当不要の人を注文データから復活させない。食数を超えた枠も戻さない
    if (!u || isUserAbsent(u) || u.wantsBento === false || !(u.bentoCount > 0)) return;
    const slotIdx = ord.slotIndex !== undefined ? Number(ord.slotIndex) : 0;
    if (slotIdx < 0 || slotIdx >= u.bentoCount) return;
    if (!Array.isArray(u.selectedBentoIds)) u.selectedBentoIds = [];
    while (u.selectedBentoIds.length <= slotIdx) {
      u.selectedBentoIds.push('');
    }
    if (ord.bentoId) {
      u.selectedBentoIds[slotIdx] = ord.bentoId;
      u.selectedBentoId = u.selectedBentoIds[0] || '';
      u.selectionDate = todayKey;
    }
  });
  return applyAbsentFinal(usersArray);
}

function mergeOrderHistory(remoteHist, localHist, baseHist) {
  if (baseHist == null) return [...(remoteHist || [])]; // 基準不明の初回はDBを正とする
  const mergedList = [...(remoteHist || [])];
  const existingKeys = new Set(mergedList.map(o => o.id || `${o.dateKey}_${o.userId}_${o.bentoId}_${o.slotIndex || 0}`));
  const baseKeys = new Set((baseHist || []).map(o => o.id || `${o.dateKey}_${o.userId}_${o.bentoId}_${o.slotIndex || 0}`));
  if (Array.isArray(localHist)) {
    localHist.forEach(o => {
      const key = o.id || `${o.dateKey}_${o.userId}_${o.bentoId}_${o.slotIndex || 0}`;
      // 基準にあってDB側から消えた履歴は復活させない（新規分だけ足す）
      if (baseKeys.has(key) && !existingKeys.has(key)) return;
      if (!existingKeys.has(key)) {
        existingKeys.add(key);
        mergedList.push(o);
      }
    });
  }
  return mergedList;
}

// Supabase データベース同期機能 (複数端末間リアルタイム共有)
var _bentoSyncWarnedAt = 0;
function warnBentoSyncError(err) {
  console.warn('bento sync error:', err);
  if (Date.now() - _bentoSyncWarnedAt < 60000) return;
  _bentoSyncWarnedAt = Date.now();
  if (typeof showToast === 'function') {
    showToast('⚠️ お弁当データの取得に失敗しました（この端末内の表示です）', 'warning');
  }
}
let _bentoSyncPromise = null;
let _bentoSyncAgain = false;
function syncFromSupabase() {
  if (_bentoSyncPromise) { _bentoSyncAgain = true; return _bentoSyncPromise; }
  _bentoSyncPromise = (async () => {
    try {
      do { _bentoSyncAgain = false; await syncFromSupabaseOnce(); } while (_bentoSyncAgain);
    } finally { _bentoSyncPromise = null; }
  })();
  return _bentoSyncPromise;
}
async function syncFromSupabaseOnce() {
  setBentoSyncStatus('loading', '🔄 同期中…');
  try {
    const SB = await getAuthenticatedSupabaseClient();
    if (!SB) return;

    // 設定テーブルから商品マスター＆入荷ロットデータ＆利用者注文データを一括読み込み（全端末共有）
    const keysToFetch = ['bento_master', 'bento_todays_menu', 'bento_todays_menu_date', 'bento_order_history', 'bento_daily_orders', 'bento_porte_users', 'bento_porte_users_date'];
    const settingsRes = await SB.from('設定').select('*').in('key', keysToFetch);
    if (settingsRes.error) throw settingsRes.error;
    if (settingsRes.data && settingsRes.data.length > 0) {
      const latestByKey = {};
      const presentKeys = {};
      const countsByKey = {};
      const prevBase = Object.assign({}, _bentoSyncBase);
      settingsRes.data.forEach(item => {
        if (item.key) {
          presentKeys[item.key] = true;
          countsByKey[item.key] = (countsByKey[item.key] || 0) + 1;
          if (item.value != null) latestByKey[item.key] = item.value;
        }
      });
      const baseParsedOf = (k) => { try { return prevBase[k] ? JSON.parse(prevBase[k]) : null; } catch(e) { return null; } };

      _bentoDbStateKnown = true;
      // 重複行は全行を同じ値に揃える（updateは該当全行に効く）
      keysToFetch.forEach(k => {
        _bentoSyncBase[k] = latestByKey[k];
        if (countsByKey[k] > 1 && latestByKey[k] != null) {
          saveSettingToSupabase(k, latestByKey[k]).catch(()=>{});
        }
      });

      if (presentKeys['bento_master']) {
        try {
          const parsed = JSON.parse(latestByKey['bento_master'] || '[]');
          if (Array.isArray(parsed)) {
            // 空配列も正として扱う（古いマスタ・初期30品目を復活させない）
            bentoMaster = mergeBentoMaster(parsed, bentoMaster, baseParsedOf('bento_master'));
            bentoMaster.forEach(b => ensureBentoLots(b));
            localStorage.setItem('bento_master', JSON.stringify(bentoMaster));
          }
        } catch(e) { warnBentoSyncError(e); }
      }

      const _remoteMenuDate = latestByKey['bento_todays_menu_date'];
      if (_remoteMenuDate && _remoteMenuDate !== todayKeyForMenu()) {
        todaysMenuIds = [];
        localStorage.removeItem('bento_todays_menu');
      } else if (presentKeys['bento_todays_menu']) {
        try {
          const parsed = JSON.parse(latestByKey['bento_todays_menu'] || '[]');
          if (Array.isArray(parsed)) {
            const baseMenu = baseParsedOf('bento_todays_menu');
            const localChanged = baseMenu && JSON.stringify(todaysMenuIds) !== JSON.stringify(baseMenu);
            const remoteChanged = baseMenu && JSON.stringify(parsed) !== JSON.stringify(baseMenu);
            if (!(localChanged && !remoteChanged)) todaysMenuIds = parsed; // 空も正（古いメニューを復活させない）
            localStorage.setItem('bento_todays_menu', JSON.stringify(todaysMenuIds));
            localStorage.setItem('bento_todays_menu_date', todayKeyForMenu());
          }
        } catch(e) { warnBentoSyncError(e); }
      }

      if (presentKeys['bento_order_history']) {
        try {
          const parsed = JSON.parse(latestByKey['bento_order_history'] || '[]');
          if (Array.isArray(parsed)) {
            orderHistory = mergeOrderHistory(parsed, orderHistory, baseParsedOf('bento_order_history'));
            localStorage.setItem('bento_order_history', JSON.stringify(orderHistory));
          }
        } catch(e) { warnBentoSyncError(e); }
      }

      if (presentKeys['bento_daily_orders']) {
        try {
          const parsed = JSON.parse(latestByKey['bento_daily_orders'] || '{}');
          if (parsed && typeof parsed === 'object') {
            dailyOrders = mergeDailyOrders(parsed, dailyOrders, baseParsedOf('bento_daily_orders'));
            localStorage.setItem('bento_daily_orders', JSON.stringify(dailyOrders));
          }
        } catch(e) { warnBentoSyncError(e); }
      }

      const todayKey = getTodayKey();
      const bentoDate = latestByKey['bento_porte_users_date'] || localStorage.getItem('bento_porte_users_date');
      const isBentoSameDay = (bentoDate === todayKey);

      if (presentKeys['bento_porte_users']) {
        try {
          const parsed = JSON.parse(latestByKey['bento_porte_users'] || '[]');
          if (Array.isArray(parsed) && parsed.length === 0) {
            // DB側が空なら端末内の古い利用者リストを復活させない
            porteUsers = [];
            localStorage.setItem('bento_porte_users', '[]');
            localStorage.setItem('bento_porte_users_date', todayKey);
          } else if (Array.isArray(parsed) && parsed.length > 0) {
            // 前日以前のデータがSupabaseにある場合は、当日に前日のメニュー選択を引き継がないよう初期化
            if (!isBentoSameDay) {
              parsed.forEach(u => {
                u.selectedBentoId = '';
                u.selectedBentoIds = Array(u.bentoCount || 1).fill('');
                u.selectionDate = '';
              });
            }
            porteUsers = mergePorteUsers(parsed, porteUsers, baseParsedOf('bento_porte_users'));
            if (isBentoSameDay) {
              applyDailyOrdersToPorteUsers(dailyOrders, porteUsers);
            }
            localStorage.setItem('bento_porte_users', JSON.stringify(porteUsers));
            localStorage.setItem('bento_porte_users_date', todayKey);
          }
        } catch(e) { warnBentoSyncError(e); }
      }
      cleanupAutoAttOrders();
    } else {
      _bentoDbStateKnown = true;
      // フォールバック: カスタムテーブルから読み込み（件数上限対策で全件ページング）
      const masterRows = await HitotsugiAuth.fetchAllPages(function () {
        return SB.from('bento_master').select('*').order('id', { ascending: true });
      });
      if (masterRows && masterRows.length > 0) {
        bentoMaster = masterRows.map(item => ({
          id: item.id,
          name: item.name,
          category: item.category,
          icon: item.icon,
          stock: item.stock,
          desc: item.description || item.desc || '',
          lots: item.lots || []
        }));
        bentoMaster.forEach(b => ensureBentoLots(b));
        localStorage.setItem('bento_master', JSON.stringify(bentoMaster));
      }
    }

    syncOrderHistoryWithDailyOrders();
    applyAbsentFinal(porteUsers);
    renderAll();
    setBentoSyncStatus('ok', '✅ 同期済み');
  } catch (err) {
    setBentoSyncStatus('error', '⚠️ 取得失敗（この端末内の表示）');
    warnBentoSyncError(err);
  }
}

function cleanNameForMatch(n) {
  return String(n || '')
    .replace(/👔/g, '')
    .replace(/スタッフ/g, '')
    .replace(/髙/g, '高')
    .replace(/\s+/g, '')
    .trim();
}

function syncOrderHistoryWithDailyOrders() {
  if (!dailyOrders || typeof dailyOrders !== 'object') dailyOrders = {};
  if (!Array.isArray(orderHistory)) orderHistory = [];
  let changed = false;
  // dailyOrders -> orderHistory の一方向のみ。履歴から注文を復活させない。
  Object.keys(dailyOrders).forEach(dateKey => {
    const dayRecord = dailyOrders[dateKey];
    if (!dayRecord || !Array.isArray(dayRecord.orders)) return;
    if (dayRecord.confirmedAt && String(dayRecord.confirmedAt).includes('出欠連携')) return;
    const deleted = new Set(dayRecord.deletedKeys || []);
    dayRecord.orders.forEach(s => {
      if (!s || !s.bentoId) return;
      if (deleted.has(`${s.userId || s.userName}_${s.slotIndex || 0}`)) return;
      if ((s.orderId && String(s.orderId).startsWith('ord_att_')) || (s.id && String(s.id).startsWith('ord_att_'))) return;
      const exists = orderHistory.some(ord => ord.dateKey === dateKey && (ord.slotIndex||0) === (s.slotIndex||0) && (
        (ord.userId && s.userId && String(ord.userId).trim() === String(s.userId).trim()) ||
        (ord.userName && s.userName && cleanNameForMatch(ord.userName) === cleanNameForMatch(s.userName))
      ));
      if (!exists) {
        orderHistory.unshift({
          id: 'ord_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
          date: dateKey, dateKey: dateKey, userId: s.userId, userName: s.userName,
          slotIndex: s.slotIndex || 0, slotName: s.slotName || '1食目',
          bentoId: s.bentoId, bentoName: s.bentoName, category: s.category || '', price: s.price
        });
        changed = true;
      }
    });
  });
  if (changed) saveOrderHistory();
}

async function saveMasterToSupabase() {
  localStorage.setItem('bento_master', JSON.stringify(bentoMaster));
  await saveSettingToSupabase('bento_master', () => { localStorage.setItem('bento_master', JSON.stringify(bentoMaster)); return JSON.stringify(bentoMaster); });

  try {
    const SB = await getAuthenticatedSupabaseClient();
    if (!SB) return;
    const rows = bentoMaster.map(b => ({
      id: b.id,
      name: b.name,
      category: b.category,
      icon: b.icon,
      stock: b.stock,
      description: b.desc || '',
      lots: b.lots || []
    }));
    var _r1 = await SB.from('bento_master').upsert(rows).select('id');
    if (_r1.error || !_r1.data || _r1.data.length !== rows.length) {
      console.warn('bento_master secondary save:', _r1.error || ('affected ' + ((_r1.data || []).length) + '/' + rows.length));
      setBentoSyncStatus('error', '⚠️ 副次保存失敗（主保存は済み）');
    }
  } catch(e) { console.warn('bento_master secondary save:', e); }
}

async function saveTodaysMenuToSupabase() {
  sortTodaysMenuIdsByExpiration();
  localStorage.setItem('bento_todays_menu', JSON.stringify(todaysMenuIds));
  localStorage.setItem('bento_todays_menu_date', getTodayKey());
  await saveSettingToSupabase('bento_todays_menu', () => JSON.stringify(todaysMenuIds));
  saveSettingToSupabase('bento_todays_menu_date', getTodayKey()).catch(()=>{});

  try {
    const SB = await getAuthenticatedSupabaseClient();
    if (!SB) return;
    var _r2 = await SB.from('bento_todays_menu').upsert({
      id: 'today',
      todays_ids: todaysMenuIds,
      updated_at: new Date().toISOString()
    }).select('id');
    if (_r2.error || !_r2.data || _r2.data.length === 0) {
      console.warn('bento_todays_menu secondary save:', _r2.error || 'affected 0');
      setBentoSyncStatus('error', '⚠️ 副次保存失敗（主保存は済み）');
    }
  } catch(e) { console.warn('bento_todays_menu secondary save:', e); }
}

async function saveOrderHistoryToSupabase() {
  localStorage.setItem('bento_order_history', JSON.stringify(orderHistory));
  await saveSettingToSupabase('bento_order_history', () => { localStorage.setItem('bento_order_history', JSON.stringify(orderHistory)); return JSON.stringify(orderHistory); });

  try {
    const SB = await getAuthenticatedSupabaseClient();
    if (!SB) return;
    if (orderHistory.length > 0) {
      const top = orderHistory[0];
      var _r3 = await SB.from('bento_orders').upsert({
        id: top.id,
        user_name: top.userName,
        bento_id: top.bentoId,
        bento_name: top.bentoName,
        category: top.category,
        order_date: top.date,
        created_at: new Date().toISOString()
      }).select('id');
      if (_r3.error || !_r3.data || _r3.data.length === 0) {
        console.warn('bento_orders secondary save:', _r3.error || 'affected 0');
        setBentoSyncStatus('error', '⚠️ 副次保存失敗（主保存は済み）');
      }
    }
  } catch(e) { console.warn('bento_orders secondary save:', e); }
}

function autoReplaceSoldOutMenu() {
  if (!bentoMaster || bentoMaster.length === 0 || !todaysMenuIds) return;

  const inStockMaster = bentoMaster.filter(b => b.stock > 0);
  if (inStockMaster.length === 0) return;

  // 在庫あり商品を賞味期限が近い順に並び替え
  inStockMaster.sort((a, b) => new Date(getBentoEarliestExpDate(a)) - new Date(getBentoEarliestExpDate(b)));

  let changed = false;
  const currentlyOrderedIds = porteUsers.flatMap(u => (u.selectedBentoIds || [u.selectedBentoId])).filter(Boolean);

  for (let i = 0; i < todaysMenuIds.length; i++) {
    const currentId = todaysMenuIds[i];
    const bento = bentoMaster.find(b => b.id === currentId);
    const isOrderedBySomeone = currentlyOrderedIds.includes(currentId);

    if (!isOrderedBySomeone && (!bento || bento.stock <= 0)) {
      const unusedInStock = inStockMaster.find(b => !todaysMenuIds.includes(b.id));
      if (unusedInStock) {
        todaysMenuIds[i] = unusedInStock.id;
        changed = true;
      }
    }
  }

  sortTodaysMenuIdsByExpiration();

  if (changed) {
    saveTodaysMenu();
  }
}

function setupTabs() {
  const tabs = document.querySelectorAll('.tab-btn');
  tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      tabs.forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
      
      tab.classList.add('active');
      const targetId = tab.getAttribute('data-tab');
      document.getElementById(targetId).classList.add('active');
    });
  });
}

function renderAll() {
  renderTodaysMenu();
  renderPorteSection();
  renderStockSection();
  renderMasterSection();
  updateHeaderStats();
  renderProgressBar();
  updateConfirmStatusUI();
  renderMonthlyMatrix();
}

function confirmDailyOrder() {
  const todayKey = getTodayKey();
  if (isTodayOrderConfirmed()) { showToast('本日の注文はすでに確定しています', 'info'); return; }
  const snapshot = [];
  porteUsers.forEach(u => {
    normalizeUserData(u);
    if (!isUserAbsent(u) && u.wantsBento !== false && u.bentoCount > 0) {
      (u.selectedBentoIds || []).forEach((bId, slotIdx) => {
        if (bId) {
          const bento = bentoMaster.find(b => b.id === bId);
          snapshot.push({ userId: u.id, userName: u.name, userKana: u.kana || '', slotIndex: slotIdx, slotName: (slotIdx + 1) + '食目', bentoId: bId, bentoName: bento ? bento.name : '不明なお弁当', bentoIcon: bento ? bento.icon : '🍱', category: bento ? bento.category : '', price: getBentoPrice(bento) });
        }
      });
    }
  });
  if (snapshot.length === 0) { showToast('確定する注文選択がありません。利用者のお弁当を選択してください。', 'info'); return; }
  // 在庫は選択時点で減算済み。確定では減算しない（二重減算防止）
  const prevDeleted = (dailyOrders[todayKey] && dailyOrders[todayKey].deletedKeys) || [];
  snapshot.forEach(o => { const prev = ((dailyOrders[todayKey] || {}).orders || []).find(x => String(x.userId || x.userName) === String(o.userId || o.userName) && (x.slotIndex || 0) === (o.slotIndex || 0)); o.updatedAt = (prev && prev.bentoId === o.bentoId) ? (prev.updatedAt || 0) : Date.now(); });
  dailyOrders[todayKey] = { status: 'CONFIRMED', confirmedAt: new Date().toLocaleString('ja-JP'), orders: snapshot, deletedKeys: prevDeleted, updatedAt: Date.now(), statusUpdatedAt: Date.now() };
  saveDailyOrders();
  syncOrderHistoryWithDailyOrders();
  renderAll();
  showToast(`🔒 本日(${todayKey})の注文【計${snapshot.length}食】を確定しました`, 'success');
}

function unlockDailyOrder() {
  const todayKey = getTodayKey();
  if (!isTodayOrderConfirmed()) { showToast('本日の注文は確定していません', 'info'); return; }
  if (confirm('本日の注文確定を解除しますか？（未確定状態に戻し編集可能にします）')) {
    // 在庫は選択時点で減算済みのため、解除では戻さない
    dailyOrders[todayKey].status = 'DRAFT';
    dailyOrders[todayKey].confirmedAt = null;
    dailyOrders[todayKey].updatedAt = Date.now();
    dailyOrders[todayKey].statusUpdatedAt = Date.now();
    saveDailyOrders();
    renderAll();
    showToast('🔓 本日注文の確定を解除しました（編集可能状態）', 'info');
  }
}

function isTodayOrderConfirmed() {
  const rec = dailyOrders[getTodayKey()];
  return !!(rec && rec.status === 'CONFIRMED' && Array.isArray(rec.orders) && rec.orders.length > 0);
}

function updateConfirmStatusUI() {
  const statusEl = document.getElementById('summaryConfirmStatus');
  if (statusEl) {
    const confirmed = isTodayOrderConfirmed();
    statusEl.textContent = confirmed ? '🔒 本日確定済み' : '✏️ 本日未確定';
    statusEl.style.color = confirmed ? '#c2255c' : '#2b8a3e';
  }
  const btn = document.getElementById('confirmOrderBtn');
  if (btn) btn.textContent = isTodayOrderConfirmed() ? '🔓 確定を解除' : '🔒 本日の注文を確定';
}
window.toggleConfirmDailyOrder = function() {
  if (isTodayOrderConfirmed()) unlockDailyOrder(); else confirmDailyOrder();
};

function initMonthlyMatrixMonthSelect() {
  const sel = document.getElementById('monthlyMatrixMonthSelect');
  if (!sel) return;
  const now = new Date();
  sel.innerHTML = '';
  
  for (let i = -5; i <= 1; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() + i, 1);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const val = `${yyyy}-${mm}`;
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = `${yyyy}年${d.getMonth() + 1}月`;
    if (i === 0) {
      opt.selected = true;
      currentSelectedMonth = val;
    }
    sel.appendChild(opt);
  }

  sel.addEventListener('change', (e) => {
    currentSelectedMonth = e.target.value;
    renderMonthlyMatrix();
  });

  const exportBtn = document.getElementById('exportMonthlyMatrixCsvBtn');
  if (exportBtn) {
    exportBtn.onclick = exportMonthlyMatrixCsv;
  }
}

let isSyncingMonthlyAttendance = false;

async function syncMonthlyAttendanceToDailyOrders(targetMonth) {
  if (isSyncingMonthlyAttendance) return;
  const { url, key } = getSupabaseCredentials();
  if (!url || !key || typeof supabase === 'undefined') return;

  isSyncingMonthlyAttendance = true;
  try {
    const SB = await getAuthenticatedSupabaseClient();
    if (!SB) {
      isSyncingMonthlyAttendance = false;
      return;
    }
    // 件数上限対策: 月分でも利用者が増えると1000件を超えるため全件ページング
    const attList = await HitotsugiAuth.fetchAllPages(function () {
      return SB.from('出欠').select('*').like('date', `${targetMonth}%`)
        .order('date', { ascending: true }).order('id', { ascending: true });
    });
    if (!attList || attList.length === 0) {
      isSyncingMonthlyAttendance = false;
      return;
    }

    let modified = false;
    const isBentoPositive = (val, mealVal) => {
      if (mealVal === true || mealVal === 'あり' || mealVal === '必要' || mealVal === '1食' || mealVal === '2食' || mealVal === '3食' || mealVal === '体験食(無料)' || mealVal === 'あり(無料)' || mealVal === '無料' || mealVal === '体験食') return true;
      const s = String(val || '').trim();
      return (
        s === 'あり' || s === '必要' || s === 'true' || s === '1' ||
        s === '1食' || s === '2食' || s === '3食' ||
        s === '2' || s === '3' || s === '1個' || s === '2個' || s === '3個' ||
        s === '体験食(無料)' || s === 'あり(無料)' || s === '無料' || s === '体験食'
      );
    };

    attList.forEach(att => {
      if (!att || !att.date) return;
      const dateKey = att.date;
      const uId = String(att.userId || att.user_id || '').trim();
      const uName = String(att.name || att.userName || '').trim();

      const isAbsent = (
        att.status === '欠席' || 
        att.status === '通院' || 
        att.status === '体調不良' || 
        att.status === '公休' || 
        att.status === '調整休' || 
        att.status === '欠勤' || 
        att.status === 'お休み' || 
        att.status === 'キャンセル' ||
        String(att.status || '').includes('欠') ||
        String(att.status || '').includes('休') ||
        String(att.status || '').includes('通院') ||
        String(att.status || '').includes('体調')
      );

      if (isAbsent) {
        if (dailyOrders[dateKey] && Array.isArray(dailyOrders[dateKey].orders)) {
          const removed = [];
          dailyOrders[dateKey].orders = dailyOrders[dateKey].orders.filter(o => {
            const hit = o && ((o.userId && uId && String(o.userId).trim() === uId) || (o.userName && uName && String(o.userName).trim() === uName));
            if (hit) removed.push(o);
            return !hit;
          });
          if (removed.length > 0) {
            const dk = new Set(dailyOrders[dateKey].deletedKeys || []);
            removed.forEach(o => dk.add(`${o.userId || o.userName}_${o.slotIndex || 0}`));
            dailyOrders[dateKey].deletedKeys = Array.from(dk);
            // 本日分だけ在庫を戻す（過去日は提供済み記録の訂正なので戻さない）
            if (dateKey === getTodayKey() && restoreStockForBentoIds(removed.map(o => o.bentoId))) saveMaster();
            modified = true;
          }
        }
        return;
      }

      const userMaster = porteUsers.find(u => (uId && String(u.id).trim() === uId) || (uName && String(u.name).trim() === uName));
      let defaultBento = '';
      if (userMaster) {
        if (typeof getUserScheduleForDate === 'function') {
          defaultBento = getUserScheduleForDate(userMaster, dateKey).bento || '';
        } else {
          defaultBento = userMaster.bento || '';
        }
      }
      const bentoVal = (att.bento !== undefined && att.bento !== null && att.bento !== '') 
        ? String(att.bento).trim() 
        : defaultBento.trim();
      const mealVal = att.meal;

      if (!isBentoPositive(bentoVal, mealVal)) return;

      const targetUserId = uId || (userMaster ? userMaster.id : uName);
      const targetUserName = uName || (userMaster ? userMaster.name : uId);

      const existingOrder = dailyOrders[dateKey] && Array.isArray(dailyOrders[dateKey].orders) && dailyOrders[dateKey].orders.find(o => 
        (o && o.userId && targetUserId && String(o.userId).trim() === String(targetUserId).trim()) ||
        (o && o.userName && targetUserName && String(o.userName).replace('👔','').trim() === String(targetUserName).replace('👔','').trim())
      );

      if (!existingOrder) {
        // 出欠で明確なお弁当ID/商品名が指定されている場合のみ自動連携（「1食」「あり」等の汎用フラグ時は勝手にお弁当を割り当てない）
        let explicitBento = null;
        if (att.bentoId) {
          explicitBento = bentoMaster.find(b => b.id === att.bentoId);
        }
        if (!explicitBento && bentoVal) {
          const genericFlags = ['あり', '必要', 'true', '1', '1食', '2食', '3食', '2', '3', '1個', '2個', '3個', '無料', '体験食', '体験食(無料)', 'あり(無料)'];
          if (!genericFlags.includes(bentoVal)) {
            explicitBento = bentoMaster.find(b => b.id === bentoVal || b.name === bentoVal);
          }
        }

        if (explicitBento) {
          if (!dailyOrders[dateKey]) {
            dailyOrders[dateKey] = {
              status: 'CONFIRMED',
              confirmedAt: `${dateKey} 12:00 (出欠連携)`,
              orders: []
            };
          }
          if (!Array.isArray(dailyOrders[dateKey].orders)) dailyOrders[dateKey].orders = [];

          dailyOrders[dateKey].orders.push({
            orderId: 'ord_att_' + dateKey + '_' + (targetUserId || Math.random().toString(36).substr(2, 5)),
            dateKey: dateKey,
            userId: targetUserId,
            userName: targetUserName,
            userKana: userMaster ? userMaster.kana : '',
            userType: userMaster ? userMaster.type : '通所',
            slotIndex: 0,
            slotName: '1食目',
            bentoId: explicitBento.id,
            bentoName: explicitBento.name,
            category: explicitBento.category || 'お弁当',
            bentoIcon: explicitBento.icon || '🍱',
            price: getBentoPrice(explicitBento)
          });
          modified = true;
        }
      }
    });

    if (modified) {
      saveDailyOrders();
      syncOrderHistoryWithDailyOrders();
      renderMonthlyMatrix();
    }
  } catch (e) {
    console.warn('syncMonthlyAttendanceToDailyOrders error:', e);
    showToast('⚠️ 出欠の取得に失敗しました。月間集計は不完全な可能性があります', 'warning');
  } finally {
    isSyncingMonthlyAttendance = false;
  }
}

function renderMonthlyMatrix() {
  const container = document.getElementById('monthlyMatrixContainer');
  if (!container) return;

  const targetMonth = currentSelectedMonth || getTodayKey().slice(0, 7);
  syncMonthlyAttendanceToDailyOrders(targetMonth);

  const [yearStr, monthStr] = targetMonth.split('-');
  const year = parseInt(yearStr, 10);
  const month = parseInt(monthStr, 10);

  const daysInMonth = new Date(year, month, 0).getDate();
  const todayKey = getTodayKey();

  const userMap = {};
  porteUsers.forEach(u => {
    const isStaff = u.type === '👔 スタッフ' || u.isStaff || String(u.name).includes('👔');
    const normKey = u.id || cleanNameForMatch(u.name);
    userMap[normKey] = { id: u.id, name: u.name, kana: u.kana || '', isStaff: isStaff };
  });

  for (let day = 1; day <= daysInMonth; day++) {
    const dayKey = `${targetMonth}-${String(day).padStart(2, '0')}`;
    const dayRecord = dailyOrders[dayKey];
    if (dayRecord && dayRecord.orders) {
      dayRecord.orders.forEach(o => {
        const normKey = o.userId || cleanNameForMatch(o.userName);
        if (!userMap[normKey]) {
          const isStaff = o.userType === '👔 スタッフ' || String(o.userName || '').includes('👔');
          userMap[normKey] = { id: o.userId, name: o.userName, kana: o.userKana || '', isStaff: isStaff };
        }
      });
    }

    orderHistory.filter(h => h.dateKey === dayKey).forEach(h => {
      const normKey = h.userId || cleanNameForMatch(h.userName);
      if (!userMap[normKey]) {
        const isStaff = String(h.userName || '').includes('👔');
        userMap[normKey] = { id: h.userId, name: h.userName, kana: '', isStaff: isStaff };
      }
    });
  }

  let userList = Object.values(userMap);
  if (!showStaffInMatrix) {
    userList = userList.filter(u => !u.isStaff);
  }
  if (userList.length === 0) {
    container.innerHTML = `<div style="padding:30px; text-align:center; color:#747d8c;">利用者データが登録されていません。</div>`;
    return;
  }

  let thHtml = `<th class="sticky-col" style="min-width:140px;">利用者名</th>`;
  for (let d = 1; d <= daysInMonth; d++) {
    const dayKey = `${targetMonth}-${String(d).padStart(2, '0')}`;
    const isToday = dayKey === todayKey;
    thHtml += `<th class="${isToday ? 'matrix-today-col' : ''}">${d}日</th>`;
  }
  thHtml += `<th style="min-width:80px;">当月食数</th>`;

  let trsHtml = '';
  userList.forEach(u => {
    let rowHtml = `<tr><td class="sticky-col"><strong>${escHtml(u.name)}</strong></td>`;
    let monthTotalCount = 0;

    for (let d = 1; d <= daysInMonth; d++) {
      const dayKey = `${targetMonth}-${String(d).padStart(2, '0')}`;
      const isToday = dayKey === todayKey;
      
      const combinedOrders = [];

      const dayRecord = dailyOrders[dayKey];
      if (dayRecord && Array.isArray(dayRecord.orders)) {
        dayRecord.orders.forEach(o => {
          if (!o) return;
          const idMatch = o.userId && u.id && String(o.userId).trim() === String(u.id).trim();
          const nameMatch = o.userName && u.name && cleanNameForMatch(o.userName) === cleanNameForMatch(u.name);
          if (idMatch || nameMatch) {
            combinedOrders.push(o);
          }
        });
      }

      orderHistory.filter(h => h.dateKey === dayKey).forEach(h => {
        const idMatch = h.userId && u.id && String(h.userId).trim() === String(u.id).trim();
        const nameMatch = h.userName && u.name && cleanNameForMatch(h.userName) === cleanNameForMatch(u.name);
        if (idMatch || nameMatch) {
          const exists = combinedOrders.some(co => co.bentoId === h.bentoId || co.bentoName === h.bentoName);
          if (!exists) {
            combinedOrders.push(h);
          }
        }
      });

      let cellContent = `<span class="matrix-cell-empty">-</span>`;

      if (combinedOrders.length > 0) {
        monthTotalCount += combinedOrders.length;
        const namesJoin = combinedOrders.map(o => `${o.slotName || '1食目'}: ${o.bentoName}`).join(', ');
        if (combinedOrders.length === 1) {
          const o0 = combinedOrders[0];
          const bento = bentoMaster.find(b => b.id === o0.bentoId);
          const icon = bento ? bento.icon : (o0.bentoIcon || '🍱');
          const shortName = (o0.bentoName || '').slice(0, 5);
          cellContent = `<span class="matrix-cell-chip" title="${escHtml(namesJoin)}">${escHtml(icon)} ${escHtml(shortName)}</span>`;
        } else {
          const firstBento = bentoMaster.find(b => b.id === combinedOrders[0].bentoId);
          const icon = firstBento ? firstBento.icon : '🍱';
          cellContent = `<span class="matrix-cell-chip" style="background:#fff3bf; color:#f59f00; border:1px solid #ffe066;" title="${escHtml(namesJoin)}">${escHtml(icon)} ×${combinedOrders.length}</span>`;
        }
      }

      rowHtml += `<td class="${isToday ? 'matrix-today-col' : ''}">${cellContent}</td>`;
    }

    rowHtml += `<td><span class="matrix-total-badge">${monthTotalCount}食</span></td></tr>`;
    trsHtml += rowHtml;
  });

  container.innerHTML = `
    <table class="monthly-matrix-table">
      <thead><tr>${thHtml}</tr></thead>
      <tbody>${trsHtml}</tbody>
    </table>
  `;
}

function exportMonthlyMatrixCsv() {
  const targetMonth = currentSelectedMonth || getTodayKey().slice(0, 7);
  const [yearStr, monthStr] = targetMonth.split('-');
  const year = parseInt(yearStr, 10);
  const month = parseInt(monthStr, 10);
  const daysInMonth = new Date(year, month, 0).getDate();

  let csv = `\uFEFF日付,利用者ID,利用者名,食数スロット,注文お弁当名,カテゴリー,単価\n`;
  let totalCount = 0;

  for (let day = 1; day <= daysInMonth; day++) {
    const dayKey = `${targetMonth}-${String(day).padStart(2, '0')}`;
    const record = dailyOrders[dayKey];
    if (record && record.orders && record.orders.length > 0) {
      record.orders.forEach(o => {
        totalCount++;
        const _mb = bentoMaster.find(b => b.id === o.bentoId);
        csv += `${csvCell(dayKey)},${csvCell(o.userId)},${csvCell(o.userName)},${csvCell(o.slotName || '1食目')},${csvCell(o.bentoName)},${csvCell(o.category || '')},${o.price || getBentoPrice(_mb)}\n`;
      });
    }
  }

  if (totalCount === 0) {
    showToast(`${targetMonth}月度の確定注文実績データがありません。`, 'info');
    return;
  }

  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `bento_monthly_matrix_${targetMonth}.csv`;
  link.click();
  showToast(`📊 ${targetMonth}月度【計${totalCount}食】の給食実績CSVを出力しました！`, 'success');
}

function renderProgressBar() {
  let totalMeals = 0;
  let orderedMeals = 0;

  porteUsers.forEach(u => {
    normalizeUserData(u);
    if (!isUserAbsent(u) && u.wantsBento === true && u.bentoCount > 0) {
      totalMeals += u.bentoCount;
      orderedMeals += (u.selectedBentoIds || []).filter(Boolean).length;
    }
  });

  const pending = totalMeals - orderedMeals;
  const percent = totalMeals > 0 ? Math.round((orderedMeals / totalMeals) * 100) : 0;

  const elText = document.getElementById('progressText');
  if (elText) elText.textContent = `${orderedMeals} / ${totalMeals} 食完了 (${percent}%)`;
  const elSubText = document.getElementById('progressSubText');
  if (elSubText) elSubText.textContent = `未選択: ${pending}食`;
  const elFill = document.getElementById('progressFill');
  if (elFill) elFill.style.width = `${percent}%`;
}

window.quickOrderBento = function(bentoId) {
  const item = bentoMaster.find(b => b.id === bentoId);
  if (!item || item.stock <= 0) {
    showToast('在庫がありません', 'info');
    return;
  }

  if (porteUsers.length === 0) {
    showToast('本日利用者のデータがありません。先にポルテデータを読み込んでください。', 'info');
    return;
  }

  openUserSelectForBentoModal(bentoId);
};

window.openStaffAllMenuModalAdmin = function() {
  const modal = document.getElementById('staffMenuModalAdmin');
  const grid = document.getElementById('staffMenuGridAdmin');
  if (!modal || !grid) {
    console.error('staffMenuModalAdmin or grid missing');
    return;
  }
  grid.innerHTML = '';

  const masterList = (bentoMaster && bentoMaster.length > 0) ? bentoMaster : DEFAULT_30_BENTO;

  masterList.forEach(item => {
    const isSoldOut = item.stock <= 0;
    const card = document.createElement('div');
    card.style.cssText = `background:#fff; border:1.5px solid ${isSoldOut ? '#e9ecef' : '#bac8ff'}; border-radius:14px; padding:12px; display:flex; flex-direction:column; justify-content:space-between; opacity:${isSoldOut ? 0.6 : 1};`;
    card.innerHTML = `
      <div>
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
          <span style="font-size:0.75rem; background:#d0ebff; color:#1864ab; padding:2px 8px; border-radius:10px; font-weight:800;">${escHtml(item.category)}</span>
          <span style="font-size:0.8rem; font-weight:700; color:#495057;">在庫: ${item.stock}</span>
        </div>
        <div style="font-weight:800; font-size:0.95rem; color:#212529; margin-bottom:4px;">${escHtml(item.icon)} ${escHtml(item.name)}</div>
        <div style="font-size:0.75rem; color:#666; margin-bottom:8px; line-height:1.3;">${escHtml(item.desc || '')}</div>
      </div>
      <button type="button" class="btn btn-sm ${isSoldOut ? 'btn-outline' : 'btn-pop'}" style="width:100%; padding:6px; font-weight:800; font-size:0.85rem;" ${isSoldOut ? 'disabled' : ''} onclick="onChooseStaffSpecialBentoAdmin('${escJsAttr(item.id)}')">
        ${isSoldOut ? '完売' : 'このお弁当を選ぶ 🍱'}
      </button>
    `;
    grid.appendChild(card);
  });

  modal.classList.add('active');
  modal.style.display = 'flex';
  modal.style.opacity = '1';
  modal.style.pointerEvents = 'auto';
};

window.closeStaffAllMenuModalAdmin = function() {
  const modal = document.getElementById('staffMenuModalAdmin');
  if (modal) {
    modal.classList.remove('active');
    modal.style.display = 'none';
    modal.style.opacity = '0';
    modal.style.pointerEvents = 'none';
  }
};

window.onChooseStaffSpecialBentoAdmin = function(bentoId) {
  const item = bentoMaster.find(b => b.id === bentoId);
  if (!item || item.stock <= 0) {
    showToast('⚠️ 在庫がない（完売）ため選択できません', 'info');
    renderAll();
    return;
  }
  closeStaffAllMenuModalAdmin();
  openStaffSelectForBentoModal(item || bentoId);
};

let currentStaffSelectingBentoId = null;

window.openStaffSelectForBentoModal = function(bentoItemOrId) {
  let bentoItem = typeof bentoItemOrId === 'string' ? bentoMaster.find(b => b.id === bentoItemOrId) : bentoItemOrId;
  if (!bentoItem) bentoItem = { id: String(bentoItemOrId), name: 'お弁当' };
  currentStaffSelectingBentoId = bentoItem.id;

  const titleEl = document.getElementById('selectStaffModalBentoTitle');
  if (titleEl) titleEl.textContent = `👔 『${escHtml(bentoItem.name)}』をどのスタッフの注文にしますか？`;

  const searchEl = document.getElementById('staffSelectModalSearch');
  if (searchEl) {
    searchEl.value = '';
    searchEl.oninput = (e) => renderStaffPickerList(e.target.value);
  }

  renderStaffPickerList('');

  const modal = document.getElementById('staffSelectForBentoModal');
  if (modal) {
    modal.classList.add('active');
    modal.style.display = 'flex';
    modal.style.opacity = '1';
    modal.style.pointerEvents = 'auto';
  }
};

window.closeStaffSelectForBentoModal = function() {
  const modal = document.getElementById('staffSelectForBentoModal');
  if (modal) {
    modal.classList.remove('active');
    modal.style.display = 'none';
    modal.style.opacity = '0';
    modal.style.pointerEvents = 'none';
  }
  currentStaffSelectingBentoId = null;
};

function renderStaffPickerList(searchQuery) {
  const listContainer = document.getElementById('staffPickerList');
  if (!listContainer) return;
  listContainer.innerHTML = '';

  const q = (searchQuery || '').toLowerCase();

  let staffList = porteUsers.filter(u => u.type === '👔 スタッフ' || u.isStaff || String(u.name).includes('👔'));

  if (staffList.length === 0 && window.porteStaffList && window.porteStaffList.length > 0) {
    staffList = window.porteStaffList.map(s => ({
      id: s.id || ('staff_' + s.name),
      name: s.name,
      type: '👔 スタッフ',
      isStaff: true,
      wantsBento: true,
      selectedBentoId: null
    }));
  }
  staffList = staffList.filter(s => {
    const sn = String(s.name || '').toLowerCase();
    const sid = String(s.id || '').toLowerCase();
    return !sn.includes('administrator') && sid !== 'administrator';
  });

  const filtered = staffList.filter(s => {
    const matchQuery = s.name.toLowerCase().includes(q) || (s.id && String(s.id).toLowerCase().includes(q));
    return matchQuery;
  });

  if (filtered.length === 0) {
    listContainer.innerHTML = `
      <div style="text-align:center; padding:24px; color:#747d8c;">
        <p style="margin-bottom:12px; font-weight:700;">スタッフの登録データが見つかりません。</p>
        <button class="btn btn-sm btn-pop" style="background:linear-gradient(135deg, #1864ab, #228be6); border:none; font-weight:800;" onclick="addNewStaffUserQuick()">👔 スタッフ名を入力して注文登録</button>
      </div>
    `;
    return;
  }

  filtered.forEach(s => {
    const isChosenThis = s.selectedBentoId === currentStaffSelectingBentoId;
    const currentChoice = s.selectedBentoId ? bentoMaster.find(b => b.id === s.selectedBentoId) : null;

    const div = document.createElement('div');
    div.className = `user-picker-item ${isChosenThis ? 'selected' : ''}`;
    div.style.cssText = 'background:#eef7ff; border:1.5px solid #91c7ff; border-radius:14px; padding:12px 16px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center; cursor:pointer;';
    div.innerHTML = `
      <div style="text-align:left;">
        <div class="user-picker-name" style="color:#1864ab; font-weight:900; font-size:1.05rem;">👔 ${escHtml(s.name.replace('👔', '').replace('スタッフ', '').trim())}</div>
        <div class="user-picker-sub" style="font-size:0.8rem; color:#495057;">${currentChoice ? `現在選択: ${escHtml(currentChoice.icon)} ${escHtml(currentChoice.name)}` : '未選択'}</div>
      </div>
      <button class="btn btn-sm btn-pop" style="background:linear-gradient(135deg, #1864ab, #228be6); border:none; font-weight:800;">
        ${isChosenThis ? '✅ 選択中' : '決定'}
      </button>
    `;
    div.onclick = () => selectStaffOrder(s.id || s.name);
    listContainer.appendChild(div);
  });
}

window.selectStaffOrder = function(staffIdOrName) {
  let userIndex = porteUsers.findIndex(u => u.id === staffIdOrName || u.name === staffIdOrName);
  if (userIndex < 0) {
    const userObj = {
      id: 'staff_' + Date.now(),
      name: String(staffIdOrName).replace('👔', '').trim(),
      type: '👔 スタッフ',
      isStaff: true,
      wantsBento: true,
      bentoCount: 1,
      selectedBentoIds: [],
      selectedBentoId: null
    };
    porteUsers.push(userObj);
    userIndex = porteUsers.length - 1;
  }

  const user = porteUsers[userIndex];
  normalizeUserData(user);
  if (user.bentoCount < 1) user.bentoCount = 1;
  user.wantsBento = true;
  user.type = '👔 スタッフ';
  user.isStaff = true;

  const bento = bentoMaster.find(b => b.id === currentStaffSelectingBentoId);
  if (!bento) return;

  const hasChosenThis = (user.selectedBentoIds || []).includes(currentStaffSelectingBentoId) || user.selectedBentoId === currentStaffSelectingBentoId;
  if (hasChosenThis) {
    const slotIdx = Math.max(0, (user.selectedBentoIds || []).indexOf(currentStaffSelectingBentoId));
    assignUserBentoSlot(userIndex, slotIdx, '');
    closeStaffSelectForBentoModal();
    showToast(`🔄 ${escHtml(user.name)} スタッフの『${bento.name}』の選択をキャンセル（解除）しました！`, 'info');
    return;
  }

  if (bento.stock <= 0) {
    showToast(`⚠️ 『${bento.name}』は完売（在庫なし）のため選択できません`, 'info');
    closeStaffSelectForBentoModal();
    renderAll();
    return;
  }

  assignUserBentoSlot(userIndex, 0, bento.id);

  closeStaffSelectForBentoModal();
  showToast(`🎉 ${escHtml(user.name)} スタッフのお弁当を『${bento.name}』に登録しました！`, 'success');
};

window.addNewStaffUserQuick = function() {
  const name = prompt('お弁当を注文するスタッフのお名前を入力してください:');
  if (!name || !name.trim()) return;
  selectStaffOrder(name.trim());
};

// 1. 本日の5品 メニュー表示（賞味期限の短い順で描画）
function renderTodaysMenu() {
  autoReplaceSoldOutMenu();
  sortTodaysMenuIdsByExpiration();

  const container = document.getElementById('todaysMenuGrid');
  container.innerHTML = '';

  const items = todaysMenuIds.map(id => bentoMaster.find(b => b.id === id)).filter(Boolean);

  if (items.length === 0) {
    container.innerHTML = `<p style="padding:20px; color:#868e96;">本日のメニューが設定されていません</p>`;
    return;
  }

  let tableHtml = `
    <div style="background:#fff; border-radius:18px; border:1.5px solid #e9ecef; overflow-x:auto; -webkit-overflow-scrolling:touch; box-shadow:0 4px 12px rgba(0,0,0,0.03); width:100%;">
      <table class="data-table admin-menu-table" style="width:100%; min-width:780px; border-collapse:collapse; font-size:0.95rem; table-layout:auto;">
        <thead>
          <tr style="background:#fff4e6; color:#d9480f; border-bottom:2px solid #ffd8a8; font-weight:800;">
            <th style="padding:12px 14px; width:90px; min-width:90px; text-align:center; white-space:nowrap !important; word-break:keep-all !important;">枠</th>
            <th style="padding:12px 14px; width:130px; min-width:130px; text-align:center; white-space:nowrap !important; word-break:keep-all !important;">カテゴリ</th>
            <th style="padding:12px 14px; min-width:220px; white-space:nowrap !important; word-break:keep-all !important;">お弁当名</th>
            <th style="padding:12px 14px; width:100px; min-width:100px; text-align:center; white-space:nowrap !important; word-break:keep-all !important;">残在庫</th>
            <th style="padding:12px 14px; min-width:180px;">本日選択された方</th>
            <th style="padding:12px 14px; width:130px; min-width:130px; text-align:center; white-space:nowrap !important; word-break:keep-all !important;">操作</th>
          </tr>
        </thead>
        <tbody>
  `;

  const isConfirmedToday = isTodayOrderConfirmed();

  items.forEach((item, index) => {
    const isSoldOut = item.stock <= 0;
    const chosenUsers = porteUsers.filter(u => {
      normalizeUserData(u);
      const ids = (u.selectedBentoIds && u.selectedBentoIds.length > 0) ? u.selectedBentoIds : (u.selectedBentoId ? [u.selectedBentoId] : []);
      return ids.includes(item.id);
    });
    let userNamesHtml = chosenUsers.map(u => {
      normalizeUserData(u);
      const ids = (u.selectedBentoIds && u.selectedBentoIds.length > 0) ? u.selectedBentoIds : (u.selectedBentoId ? [u.selectedBentoId] : []);
      const count = ids.filter(id => id === item.id).length;
      const countBadge = count > 1 ? ` ×${count}` : '';
      return `<span style="background:#fff0f6; border:1px solid #ffdeeb; color:#c2255c; padding:2px 8px; border-radius:12px; font-size:0.85rem; font-weight:700; display:inline-block; margin:2px; white-space:nowrap !important; word-break:keep-all !important;">${escHtml(u.name)}${countBadge}</span>`;
    }).join(' ');
    if (!userNamesHtml) userNamesHtml = '<span style="color:#adb5bd; font-size:0.85rem; white-space:nowrap !important;">(未選択)</span>';

    const orderBtnHtml = isSoldOut 
      ? `<button type="button" class="btn btn-sm btn-outline" style="padding:6px 14px; font-size:0.85rem; font-weight:800; white-space:nowrap !important;" disabled>完売</button>`
      : `<button type="button" class="btn btn-sm btn-pop" style="padding:6px 14px; font-size:0.85rem; font-weight:800; white-space:nowrap !important;" onclick="quickOrderBento('${escJsAttr(item.id)}')">注文登録 🍱</button>`;

    tableHtml += `
      <tr style="border-bottom:1px solid #f1f3f5; background:${index % 2 === 0 ? '#fff' : '#fafafa'};">
        <td style="padding:12px 14px; text-align:center; font-weight:800; color:#d9480f; white-space:nowrap !important; word-break:keep-all !important;">第${index + 1}案</td>
        <td style="padding:12px 14px; text-align:center; white-space:nowrap !important; word-break:keep-all !important;"><span style="background:#e7f5ff; color:#1971c2; padding:4px 12px; border-radius:14px; font-size:0.8rem; font-weight:800; display:inline-block; white-space:nowrap !important; word-break:keep-all !important;">${escHtml(item.category)}</span></td>
        <td style="padding:12px 14px; font-weight:800; color:#212529; white-space:nowrap !important; word-break:keep-all !important;">${escHtml(item.icon)} ${escHtml(item.name)}</td>
        <td style="padding:12px 14px; text-align:center; white-space:nowrap !important; word-break:keep-all !important;">
          ${isSoldOut ? '<span style="color:#ff4757; font-weight:900;">完売</span>' : `<span style="font-weight:900; color:#2b8a3e;">${item.stock} 食</span>`}
        </td>
        <td style="padding:12px 14px;">${userNamesHtml}</td>
        <td style="padding:12px 14px; text-align:center; white-space:nowrap !important; word-break:keep-all !important;">
          ${orderBtnHtml}
        </td>
      </tr>
    `;
  });

  tableHtml += `
        </tbody>
      </table>
    </div>
  `;

  container.innerHTML = tableHtml;
}

window.quickOrderBento = function(bentoId) {
  const item = bentoMaster.find(b => b.id === bentoId);
  if (!item || item.stock <= 0) {
    showToast('在庫がありません', 'info');
    return;
  }

  if (porteUsers.length === 0) {
    showToast('本日利用者のデータがありません。先にポルテデータを読み込んでください。', 'info');
    return;
  }

  currentSelectingBentoId = bentoId;
  openUserSelectForBentoModal(item);
};

function openUserSelectForBentoModal(bentoItemOrId) {
  let bentoItem = typeof bentoItemOrId === 'string' ? bentoMaster.find(b => b.id === bentoItemOrId) : bentoItemOrId;
  if (!bentoItem) bentoItem = { id: String(bentoItemOrId), name: 'お弁当' };
  currentSelectedBentoId = bentoItem.id;

  const titleEl = document.getElementById('selectUserModalBentoTitle');
  if (titleEl) titleEl.textContent = `🍱 『${escHtml(bentoItem.name)}』を誰の注文にしますか？`;
  
  const searchEl = document.getElementById('userSelectModalSearch');
  if (searchEl) {
    searchEl.value = '';
    searchEl.oninput = (e) => renderUserPickerList(e.target.value);
  }
  
  renderUserPickerList('');
  const modal = document.getElementById('userSelectForBentoModal');
  if (modal) {
    modal.classList.add('active');
    modal.style.display = 'flex';
    modal.style.opacity = '1';
    modal.style.pointerEvents = 'auto';
  }
}

let adminModalFilterMode = 'bentoOnly';

window.setAdminModalFilterMode = function(mode) {
  adminModalFilterMode = mode;
  modalShowAll = (mode === 'showAll');

  const bentoBtn = document.getElementById('modalFilterBentoOnlyBtn');
  const allBtn = document.getElementById('modalFilterShowAllBtn');
  const staffBtn = document.getElementById('modalFilterStaffBtn');

  const activeCss = 'padding:8px 16px; border-radius:20px; border:2px solid #ff7e67; background:#fff5eb; color:#d9480f; font-weight:800; font-size:0.95rem; cursor:pointer;';
  const staffActiveCss = 'padding:8px 16px; border-radius:20px; border:2px solid #91c7ff; background:#eef7ff; color:#1864ab; font-weight:800; font-size:0.95rem; cursor:pointer;';
  const inactiveCss = 'padding:8px 16px; border-radius:20px; border:2px solid #ced4da; background:#fff; color:#495057; font-weight:800; font-size:0.95rem; cursor:pointer;';

  if (bentoBtn) bentoBtn.style.cssText = (mode === 'bentoOnly' ? activeCss : inactiveCss);
  if (allBtn) allBtn.style.cssText = (mode === 'showAll' ? activeCss : inactiveCss);
  if (staffBtn) staffBtn.style.cssText = (mode === 'staff' ? staffActiveCss : inactiveCss);

  renderUserPickerList('');
};

window.toggleModalShowAll = function(showAll) {
  setAdminModalFilterMode(showAll ? 'showAll' : 'bentoOnly');
};

function renderUserPickerList(searchQuery) {
  const listContainer = document.getElementById('userPickerList');
  if (!listContainer) return;
  listContainer.innerHTML = '';

  const q = (searchQuery || '').toLowerCase();

  let targetList = [];

  if (adminModalFilterMode === 'staff') {
    targetList = porteUsers.filter(u => u.type === '👔 スタッフ' || u.isStaff || String(u.name).includes('👔'));
    if (targetList.length === 0 && window.porteStaffList && window.porteStaffList.length > 0) {
      targetList = window.porteStaffList.map(s => ({
        id: s.id || ('staff_' + s.name),
        name: s.name,
        type: '👔 スタッフ',
        isStaff: true,
        wantsBento: true,
        selectedBentoId: null
      }));
    }
    targetList = targetList.filter(s => {
      const sn = String(s.name || '').toLowerCase();
      const sid = String(s.id || '').toLowerCase();
      return !sn.includes('administrator') && sid !== 'administrator';
    });
  } else if (adminModalFilterMode === 'showAll') {
    targetList = porteUsers.filter(u => u.type !== '👔 スタッフ' && !String(u.name).includes('👔'));
  } else {
    // bentoOnly
    targetList = porteUsers.filter(u => (u.type !== '👔 スタッフ' && !String(u.name).includes('👔')) && !isUserAbsent(u) && u.wantsBento === true && u.bentoCount > 0);
  }

  const filtered = targetList.filter(u => {
    const matchQuery = u.name.toLowerCase().includes(q) || (u.kana && u.kana.toLowerCase().includes(q)) || String(u.id).toLowerCase().includes(q);
    return matchQuery;
  });

  if (filtered.length === 0) {
    if (adminModalFilterMode === 'staff') {
      listContainer.innerHTML = `
        <div style="grid-column:1/-1; width:100%; text-align:center; padding:30px 10px; color:#1864ab;">
          <p style="margin-bottom:12px; font-weight:700; font-size:1.05rem;">登録されているスタッフデータが見つかりません。</p>
          <button class="btn btn-sm btn-pop" style="background:linear-gradient(135deg, #1864ab, #228be6); border:none; font-weight:800; padding:8px 20px;" onclick="addNewStaffUserQuick()">👔 スタッフ名を入力して注文登録</button>
        </div>
      `;
    } else {
      listContainer.innerHTML = `
        <div style="grid-column:1/-1; width:100%; text-align:center; padding:30px 10px; color:#868e96;">
          <p style="font-weight:700; font-size:1rem; line-height:1.7; margin:0;">本日利用のご利用者様データが登録されていません。上部の「👥 全ご利用者様から選択」または「👔 スタッフから選択」ボタンをお試しください。</p>
        </div>
      `;
    }
    return;
  }

  filtered.forEach(u => {
    normalizeUserData(u);
    const hasChosenThis = (u.selectedBentoIds || []).includes(currentSelectingBentoId);
    const orderedCount = getUserOrderedCount(u);
    const targetCount = u.bentoCount || 1;
    const isStaff = u.type === '👔 スタッフ' || u.isStaff || String(u.name).includes('👔');

    const cleanName = u.name.replace('👔', '').replace('スタッフ', '').trim();
    const displayName = isStaff ? `👔 ${cleanName}` : `👤 ${cleanName} 様`;

    let subText = '';
    if (targetCount > 1) {
      subText = `<span style="font-size:0.8rem; font-weight:800; margin-left:6px; color:#d9480f;">(${orderedCount}/${targetCount}食決定)</span>`;
    }

    const btn = document.createElement('button');
    btn.className = `user-btn ${hasChosenThis ? 'chosen' : ''}`;
    btn.style.cssText = `
      padding: 16px 20px;
      border-radius: 20px;
      font-size: 1.05rem;
      font-weight: 900;
      cursor: pointer;
      display: flex;
      justify-content: space-between;
      align-items: center;
      transition: all 0.2s ease;
      ${isStaff 
        ? (hasChosenThis ? 'background:#e6fcf5; border:2px solid #63e6be; color:#0ca678;' : 'background:#eef7ff; border:2px solid #91c7ff; color:#1864ab;')
        : (hasChosenThis ? 'background:#d3f9d8; border:2px solid #63e6be; color:#2b8a3e;' : 'background:#fff0f6; border:2px solid #ffdeeb; color:#c2255c;')
      }
    `;
    btn.innerHTML = `
      <div style="text-align:left; width:100%; display:flex; justify-content:space-between; align-items:center;">
        <span style="font-weight:900; font-size:1.05rem;">${escHtml(displayName)} ${subText}</span>
        ${hasChosenThis ? '<span style="font-size:0.85rem; font-weight:800; color:#2b8a3e; background:#ffffff; padding:3px 10px; border-radius:10px;">✅ 選択中</span>' : (orderedCount > 0 ? `<span style="font-size:0.8rem; opacity:0.8;">(${orderedCount}/${targetCount}食済)</span>` : '')}
      </div>
    `;
    btn.onclick = () => confirmAssignUserForBento(u.id || u.name);
    listContainer.appendChild(btn);
  });
}

window.confirmAssignUserForBento = function(userId) {
  let userIndex = porteUsers.findIndex(u => u.id === userId || u.name === userId);
  if (userIndex < 0) {
    const userObj = {
      id: 'staff_' + Date.now(),
      name: String(userId).replace('👔', '').trim(),
      type: '👔 スタッフ',
      isStaff: true,
      wantsBento: true,
      bentoCount: 1,
      selectedBentoIds: [],
      selectedBentoId: null
    };
    porteUsers.push(userObj);
    userIndex = porteUsers.length - 1;
  }
  if (!currentSelectingBentoId) return;

  const bentoItem = bentoMaster.find(b => b.id === currentSelectingBentoId);

  const user = porteUsers[userIndex];
  normalizeUserData(user);
  if (isUserAbsent(user)) { showToast('⚠️ 本日お休み・利用曜日外のため注文できません', 'warning'); return; }

  const hasChosenThis = (user.selectedBentoIds || []).includes(currentSelectingBentoId);
  if (hasChosenThis) {
    const slotIdx = user.selectedBentoIds.indexOf(currentSelectingBentoId);
    if (slotIdx >= 0) {
      assignUserBentoSlot(userIndex, slotIdx, '');
      closeUserSelectForBentoModal();
      showToast(`🔄 ${escHtml(user.name)} 様の『${bentoItem ? bentoItem.name : ''}』の選択をキャンセル（解除）しました！`, 'info');
      return;
    }
  }

  if (!bentoItem || bentoItem.stock <= 0) {
    showToast(`⚠️ 『${bentoItem ? bentoItem.name : 'お弁当'}』は完売（在庫なし）のため選択できません`, 'info');
    closeUserSelectForBentoModal();
    renderAll();
    return;
  }

  if (user.wantsBento === false || user.bentoCount < 1) {
    user.wantsBento = true;
    user.bentoCount = 1;
    user.bentoManualOverride = true;
    normalizeUserData(user);
    showToast(`⚡ ${escHtml(user.name)} 様のお弁当希望を追加しました！`, 'info');
  }

  let targetSlot = user.selectedBentoIds.findIndex(id => !id);
  if (targetSlot < 0) targetSlot = 0;

  assignUserBentoSlot(userIndex, targetSlot, currentSelectingBentoId);

  closeUserSelectForBentoModal();

  const slotLabel = user.bentoCount > 1 ? ` (${targetSlot + 1}食目)` : '';
  showToast(`🎉 ${escHtml(user.name)} 様のお弁当${slotLabel}を『${bentoItem ? bentoItem.name : ''}』に登録しました！`, 'success');
};

window.closeUserSelectForBentoModal = function() {
  const modal = document.getElementById('userSelectForBentoModal');
  if (modal) {
    modal.classList.remove('active');
    modal.style.display = 'none';
    modal.style.opacity = '0';
    modal.style.pointerEvents = 'none';
  }
  currentSelectingBentoId = null;
  currentSelectedBentoId = null;
};

// 2. ポルテデータ＆注文受付レンダー
function renderPorteSection() {
  let totalTargetMeals = 0;
  let orderedMeals = 0;

  porteUsers.forEach(u => {
    normalizeUserData(u);
    if (!isUserAbsent(u) && u.wantsBento === true && u.bentoCount > 0) {
      totalTargetMeals += u.bentoCount;
      orderedMeals += (u.selectedBentoIds || []).filter(Boolean).length;
    }
  });

  const bentoTargetUsers = porteUsers.filter(u => !isUserAbsent(u) && u.wantsBento === true && u.bentoCount > 0);
  const pendingMeals = totalTargetMeals - orderedMeals;

  const elTotal = document.getElementById('summaryTotalUsers');
  if (elTotal) elTotal.textContent = `${totalTargetMeals}食 (${bentoTargetUsers.length}名/全員:${porteUsers.length})`;
  const elOrdered = document.getElementById('summaryOrderedUsers');
  if (elOrdered) elOrdered.textContent = `${orderedMeals}食`;
  const elPending = document.getElementById('summaryPendingUsers');
  if (elPending) elPending.textContent = `${pendingMeals}食`;

  const elTabBadge = document.getElementById('porteTabBadge');
  if (elTabBadge) elTabBadge.textContent = `未受付 ${pendingMeals}食`;

  const tbody = document.getElementById('porteUserTableBody');
  tbody.innerHTML = '';

  if (porteUsers.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; padding:30px; color:#747d8c;">ポルテのDBから自動読込するか、CSVファイルを読み込んでください。</td></tr>`;
  } else {
    const todaysBentoList = todaysMenuIds.map(id => bentoMaster.find(b => b.id === id)).filter(Boolean);
    const displayList = porteUsers.filter(u => {
      normalizeUserData(u);
      return tableShowAll || (!isUserAbsent(u) && u.wantsBento === true && u.bentoCount > 0);
    });
    const isConfirmedToday = isTodayOrderConfirmed();

    displayList.forEach((u) => {
      normalizeUserData(u);
      const realIndex = porteUsers.findIndex(item => item.id === u.id);
      const orderedCount = getUserOrderedCount(u);
      const targetCount = u.bentoCount;
      const isFullyDone = isUserFullyOrdered(u);
      const tr = document.createElement('tr');

      // 食数変更ドロップダウン
      const countSelectHtml = `
        <select style="padding:4px 8px; border-radius:10px; border:1.5px solid #ffc078; font-weight:800; font-size:0.85rem; background:#fff5eb; color:#d9480f; cursor:pointer;" onchange="changeUserBentoCount(${realIndex}, this.value)">
          <option value="0" ${u.wantsBento === false || targetCount === 0 ? 'selected' : ''}>⚪ 注文なし</option>
          <option value="1" ${u.wantsBento !== false && targetCount === 1 ? 'selected' : ''}>🍱 1食分</option>
          <option value="2" ${u.wantsBento !== false && targetCount === 2 ? 'selected' : ''}>🍱 2食分</option>
          <option value="3" ${u.wantsBento !== false && targetCount === 3 ? 'selected' : ''}>🍱 3食分</option>
        </select>
      `;

      let slotsHtml = '';
      if (u.wantsBento === false || targetCount === 0) {
        slotsHtml = `<span style="color:#adb5bd; font-size:0.85rem;">(注文なし)</span>`;
      } else {
        slotsHtml = `<div style="display:flex; flex-direction:column; gap:6px;">`;
        for (let slotIdx = 0; slotIdx < targetCount; slotIdx++) {
          const currentBentoId = u.selectedBentoIds[slotIdx] || '';
          
          let userBentoOptions = [...todaysBentoList];
          if (currentBentoId && !userBentoOptions.some(b => b.id === currentBentoId)) {
            const chosenItem = bentoMaster.find(b => b.id === currentBentoId);
            if (chosenItem) userBentoOptions.push(chosenItem);
          }

          let optionsHtml = `<option value="">-- ${targetCount > 1 ? (slotIdx + 1) + '食目' : 'お弁当'}を選択 --</option>`;
          userBentoOptions.forEach(b => {
            const isSoldOut = b.stock <= 0 && currentBentoId !== b.id;
            const isSelected = currentBentoId === b.id;
            optionsHtml += `<option value="${escHtml(b.id)}" ${isSelected ? 'selected' : ''} ${isSoldOut ? 'disabled' : ''}>
              ${escHtml(b.icon)} ${escHtml(b.name)} ${isSoldOut ? '(完売)' : ''}
            </option>`;
          });

          const labelPrefix = targetCount > 1 ? `<span style="font-size:0.75rem; font-weight:800; color:#d9480f; min-width:40px;">${slotIdx + 1}食目:</span>` : '';

          slotsHtml += `
            <div style="display:flex; align-items:center; gap:6px;">
              ${labelPrefix}
              <select class="bento-select-dropdown" style="flex:1;" onchange="assignUserBentoSlot(${realIndex}, ${slotIdx}, this.value)">
                ${optionsHtml}
              </select>
            </div>
          `;
        }
        slotsHtml += `</div>`;
      }

      let statusBadgeHtml = '';
      if (u.wantsBento === false || targetCount === 0) {
        statusBadgeHtml = `<span class="badge-status pending" style="background:#f1f3f5; color:#868e96; border-color:#ced4da;">なし</span>`;
      } else if (isFullyDone) {
        statusBadgeHtml = `<span class="badge-status done">決定 (${orderedCount}/${targetCount}食)</span>`;
      } else if (orderedCount > 0) {
        statusBadgeHtml = `<span class="badge-status pending" style="background:#fff3bf; color:#f59f00; border-color:#ffe066;">一部 (${orderedCount}/${targetCount}食)</span>`;
      } else {
        statusBadgeHtml = `<span class="badge-status pending">未選択 (0/${targetCount}食)</span>`;
      }

      const kanaHtml = u.kana ? `<span style="font-size:0.75rem; color:#868e96; margin-left:4px;">(${escHtml(u.kana)})</span>` : '';
      tr.innerHTML = `
        <td style="width: 160px;"><strong>${escHtml(u.name)}</strong> ${kanaHtml}</td>
        <td style="width: 140px; text-align: center;">
          ${countSelectHtml}
        </td>
        <td style="min-width: 160px;"><span style="color:#e64980; font-size:0.85rem; font-weight:700;">${escHtml(u.note || '-')}</span></td>
        <td style="width: 280px; padding:8px;">
          ${slotsHtml}
        </td>
        <td style="width: 120px; text-align: center;">
          ${statusBadgeHtml}
        </td>
      `;
      tbody.appendChild(tr);
    });
  }

  renderCateringOrderTally();
}

window.toggleUserBentoWant = function(userIndex) {
  const user = porteUsers[userIndex];
  if (!user) return;
  normalizeUserData(user);

  if (user.wantsBento !== false && user.bentoCount > 0) {
    changeUserBentoCount(userIndex, 0);
  } else {
    changeUserBentoCount(userIndex, 1);
  }
};

window.changeUserBentoCount = function(userIndex, countVal) {
  if (isTodayOrderConfirmed()) { showToast('🔒 本日の注文は確定済みです。変更する場合は確定を解除してください', 'warning'); renderAll(); return; }
  const user = porteUsers[userIndex];
  if (!user) return;
  // normalizeで欠席者の選択が消える前に控える（在庫返却のため）
  const beforeIds = (Array.isArray(user.selectedBentoIds) ? user.selectedBentoIds : [user.selectedBentoId]).filter(Boolean);
  const wasTarget = user.wantsBento !== false && (user.bentoCount || 0) > 0 && !isUserAbsent(user);
  normalizeUserData(user);

  const newCount = Math.max(0, parseInt(countVal, 10) || 0);
  if (newCount > 0 && isUserAbsent(user)) { showToast('⚠️ 本日お休み・利用曜日外のため対象にできません。出欠を先に直してください', 'warning'); renderAll(); return; }

  if (newCount <= 0) {
    user.wantsBento = false;
    user.bentoCount = 0;
    user.selectedBentoIds = [];
    user.selectedBentoId = '';
    user.selectionDate = '';
    user.bentoManualOverride = false;
  } else {
    user.wantsBento = true;
    if (!wasTarget) user.bentoManualOverride = true; // 対象外だった人を明示的に対象にした（出欠の「不要」で消さない）
    if (newCount < user.bentoCount) {
      user.selectedBentoIds = user.selectedBentoIds.slice(0, newCount);
    } else {
      while (user.selectedBentoIds.length < newCount) {
        user.selectedBentoIds.push('');
      }
    }
    user.bentoCount = newCount;
    user.selectedBentoId = user.selectedBentoIds[0] || '';
    if (!user.selectedBentoIds.some(Boolean)) user.selectionDate = '';
  }
  user.bentoUpdatedAt = Date.now();
  // 食数減・注文なしで外れた選択分は在庫を戻す（選択時点で減算済み）
  const removedIds = bentoIdsRemoved(beforeIds, user.selectedBentoIds);
  if (removedIds.length > 0 && restoreStockForBentoIds(removedIds)) saveMaster();

  savePorteUsers();
  renderAll();
  showToast(`${escHtml(user.name)} 様の希望食数を「${newCount > 0 ? newCount + '食' : '注文なし'}」に変更しました`, 'info');
};

window.assignUserBentoSlot = function(userIndex, slotIndex, newBentoId) {
  if (isTodayOrderConfirmed()) { showToast('🔒 本日の注文は確定済みです。変更する場合は確定を解除してください', 'warning'); renderAll(); return; }
  const user = porteUsers[userIndex];
  if (!user) return;
  normalizeUserData(user);

  if (slotIndex < 0 || slotIndex >= user.bentoCount) return;

  const oldBentoId = user.selectedBentoIds[slotIndex];
  if (oldBentoId === newBentoId) return;

  if (newBentoId) {
    const newBento = bentoMaster.find(b => b.id === newBentoId);
    if (newBento) {
      if (newBento.stock <= 0) {
        showToast(`⚠️ 『${newBento.name}』は完売（在庫なし）のため選択できません`, 'info');
        renderAll();
        return;
      }
      user.wantsBento = true;

      if (!todaysMenuIds.includes(newBento.id)) {
        const replaceableIndex = todaysMenuIds.findIndex(id => {
          return !porteUsers.some(u => (u.selectedBentoIds || []).includes(id));
        });
        if (replaceableIndex >= 0) {
          todaysMenuIds[replaceableIndex] = newBento.id;
        } else {
          todaysMenuIds[0] = newBento.id;
        }
        saveTodaysMenu();
      }
    }
  }

  // 在庫の自動連動：旧選択の在庫を復元し、新選択の在庫を減算(FIFO)
  if (oldBentoId) {
    const oldBento = bentoMaster.find(b => b.id === oldBentoId);
    if (oldBento) {
      restoreBentoStock(oldBento, 1);
    }
  }
  if (newBentoId) {
    const newBento = bentoMaster.find(b => b.id === newBentoId);
    if (newBento) {
      deductBentoStockFIFO(newBento, 1);
    }
  }
  saveMaster();

  user.selectedBentoIds[slotIndex] = newBentoId;
  user.selectedBentoId = user.selectedBentoIds[0] || '';
  user.bentoUpdatedAt = Date.now();
  if (user.selectedBentoIds.some(Boolean)) {
    user.selectionDate = getTodayKey();
  } else {
    user.selectionDate = '';
  }

  savePorteUsers();
  renderAll();
};

window.assignUserBento = function(userIndex, newBentoId) {
  assignUserBentoSlot(userIndex, 0, newBentoId);
};

function renderCateringOrderTally() {
  const container = document.getElementById('cateringOrderTally');
  if (!container) return;
  container.innerHTML = '';

  const tally = {};
  porteUsers.forEach(u => {
    normalizeUserData(u);
    if (!isUserAbsent(u) && u.wantsBento === true) {
      (u.selectedBentoIds || []).forEach(bId => {
        if (bId) {
          const b = bentoMaster.find(item => item.id === bId);
          const name = b ? b.name : '不明なお弁当';
          tally[name] = (tally[name] || 0) + 1;
        }
      });
    }
  });

  const keys = Object.keys(tally);
  if (keys.length === 0) {
    container.innerHTML = `<p style="color:#747d8c; text-align:center; padding:10px;">本日の注文決定分はまだありません。</p>`;
    return;
  }

  let totalCount = 0;
  keys.forEach(bentoName => {
    const count = tally[bentoName];
    totalCount += count;
    const itemEl = document.createElement('div');
    itemEl.className = 'tally-item';
    itemEl.innerHTML = `
      <span class="tally-name">${escHtml(bentoName)}</span>
      <span class="tally-count">${count} 食</span>
    `;
    container.appendChild(itemEl);
  });

  const totalEl = document.createElement('div');
  totalEl.style.cssText = 'display:flex; justify-space-between; font-weight:800; font-size:1.1rem; margin-top:10px; padding-top:10px; border-top:2px solid #ffd8a8; color:#d9480f;';
  totalEl.innerHTML = `<span>発注合計</span><span>${totalCount} 食</span>`;
  container.appendChild(totalEl);
}

function renderStockSection() {
  const quickList = document.getElementById('quickStockAdjustList');
  if (quickList) {
    quickList.innerHTML = '';
    todaysMenuIds.map(id => bentoMaster.find(b => b.id === id)).filter(Boolean).forEach(item => {
      const div = document.createElement('div');
      div.className = 'quick-stock-item';
      div.innerHTML = `
        <div>
          <strong>${escHtml(item.icon)} ${escHtml(item.name)}</strong>
          <div style="font-size:0.75rem; color:#747d8c;">${escHtml(item.category)}</div>
        </div>
        <div class="stock-control">
          <button class="btn-qty" onclick="adjustStock('${escJsAttr(item.id)}', -1)">-</button>
          <strong style="font-size:1.1rem; color:#d9480f; min-width:32px; text-align:center;">${item.stock}</strong>
          <button class="btn-qty" onclick="adjustStock('${escJsAttr(item.id)}', 1)">+</button>
        </div>
      `;
      quickList.appendChild(div);
    });
  }

  const tbody = document.getElementById('orderHistoryTableBody');
  if (tbody) {
    tbody.innerHTML = '';

    if (orderHistory.length === 0) {
      tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; padding:20px; color:#747d8c;">注文履歴はありません。</td></tr>`;
      const expandContainer = document.getElementById('orderHistoryExpandContainer');
      if (expandContainer) expandContainer.style.display = 'none';
    } else {
      // 日付順（新しい順）に厳密ソート
      orderHistory.sort((a, b) => {
        const keyA = a.dateKey || '';
        const keyB = b.dateKey || '';
        if (keyA && keyB && keyA !== keyB) {
          return keyB.localeCompare(keyA);
        }
        const tsA = a.id ? parseInt(String(a.id).replace('ord_', ''), 10) || 0 : 0;
        const tsB = b.id ? parseInt(String(b.id).replace('ord_', ''), 10) || 0 : 0;
        return tsB - tsA;
      });

      // 最新日付のデータのみ表示、折りたたみ・展開表示コントロール
      const latestDateKey = (orderHistory.find(ord => ord.dateKey) || {}).dateKey || '';
      const displayItems = isOrderHistoryExpanded
        ? orderHistory.slice(0, 200)
        : (latestDateKey ? orderHistory.filter(ord => ord.dateKey === latestDateKey) : orderHistory.slice(0, 10));

      displayItems.forEach((ord) => {
        let dateDisp = ord.date || '';
        if (dateDisp && dateDisp.indexOf('/') < 0 && dateDisp.indexOf('-') < 0 && ord.id) {
          const ts = parseInt(String(ord.id).replace('ord_', ''), 10);
          if (!isNaN(ts) && ts > 1000000000000) {
            const d = new Date(ts);
            dateDisp = `${d.getMonth() + 1}/${d.getDate()} ${escHtml(ord.date)}`;
          }
        }
        const tr = document.createElement('tr');
        tr.innerHTML = `
          <td style="font-size:0.85rem; font-weight:700; color:#495057;">${escHtml(dateDisp)}</td>
          <td><strong>${escHtml(ord.userName)}</strong></td>
          <td>${escHtml(ord.bentoName)}</td>
          <td><span class="pill-btn" style="font-size:0.75rem;">${escHtml(ord.category || '')}</span></td>
        `;
        tbody.appendChild(tr);
      });

      // 折りたたみ / 展開 ボタン表示コントロール
      const expandContainer = document.getElementById('orderHistoryExpandContainer');
      if (expandContainer) {
        const hiddenCount = orderHistory.length - displayItems.length;
        if (hiddenCount > 0 && !isOrderHistoryExpanded) {
          expandContainer.style.display = 'block';
          expandContainer.innerHTML = `<button type="button" class="btn btn-sm btn-outline" style="font-weight:800; border-radius:20px; padding:6px 22px; color:#1864ab; border-color:#91c7ff; background:#eef7ff; cursor:pointer;" onclick="toggleOrderHistoryExpand()">▼ 過去の履歴を表示する (過去 ${hiddenCount}件)</button>`;
        } else if (isOrderHistoryExpanded) {
          expandContainer.style.display = 'block';
          expandContainer.innerHTML = `<button type="button" class="btn btn-sm btn-outline" style="font-weight:800; border-radius:20px; padding:6px 22px; color:#495057; border-color:#ced4da; background:#ffffff; cursor:pointer;" onclick="toggleOrderHistoryExpand()">▲ 最新データのみに折りたたむ</button>`;
        } else {
          expandContainer.style.display = 'none';
        }
      }
    }
  }
}

window.adjustStock = function(bentoId, delta) {
  const item = bentoMaster.find(b => b.id === bentoId);
  if (item) {
    if (delta < 0) {
      deductBentoStockFIFO(item, Math.abs(delta));
    } else if (item.lots && item.lots.some(l => l.qty > 0)) {
      restoreBentoStock(item, delta);
    } else {
      showToast('⚠️ 賞味期限が未登録のため、編集画面からロット（期限付き）で追加してください', 'warning');
      return;
    }
    saveMaster();
    renderAll();
  }
};

window.setStockDirect = function(bentoId, val) {
  const item = bentoMaster.find(b => b.id === bentoId);
  if (item) {
    const newQty = Math.max(0, parseInt(val, 10) || 0);
    const diff = newQty - item.stock;
    if (diff < 0) {
      deductBentoStockFIFO(item, Math.abs(diff));
    } else if (diff > 0) {
      if (item.lots && item.lots.some(l => l.qty > 0)) restoreBentoStock(item, diff);
      else { showToast('⚠️ 賞味期限が未登録のため、編集画面からロット（期限付き）で追加してください', 'warning'); renderAll(); return; }
    }
    saveMaster();
    renderAll();
  }
};

window.adjustMasterStock = function(bentoId, delta) {
  adjustStock(bentoId, delta);
};

window.cancelOrderHistory = function(index) {
  const removed = orderHistory.splice(index, 1)[0];
  if (removed) {
    const _dk = removed.dateKey || getTodayKey();
    if (dailyOrders[_dk] && Array.isArray(dailyOrders[_dk].orders)) {
      dailyOrders[_dk].orders = dailyOrders[_dk].orders.filter(o => !(String(o.userId||'') === String(removed.userId||'') && (o.slotIndex||0) === (removed.slotIndex||0)));
      dailyOrders[_dk].deletedKeys = Array.from(new Set([].concat(dailyOrders[_dk].deletedKeys || [], [`${removed.userId || removed.userName}_${removed.slotIndex || 0}`])));
      if (dailyOrders[_dk].orders.length === 0) { dailyOrders[_dk].status = 'DRAFT'; dailyOrders[_dk].confirmedAt = null; dailyOrders[_dk].statusUpdatedAt = Date.now(); }
      saveDailyOrders();
    }
    const item = bentoMaster.find(b => b.id === removed.bentoId);
    if (item) {
      restoreBentoStock(item, 1);
    }
    if (removed.userId) {
      const user = porteUsers.find(u => u.id === removed.userId || u.name === removed.userName);
      if (user && Array.isArray(user.selectedBentoIds)) {
        const slotIdx = removed.slotIndex !== undefined ? removed.slotIndex : user.selectedBentoIds.indexOf(removed.bentoId);
        if (slotIdx >= 0 && slotIdx < user.selectedBentoIds.length && user.selectedBentoIds[slotIdx] === removed.bentoId) {
          user.selectedBentoIds[slotIdx] = '';
          user.selectedBentoId = user.selectedBentoIds[0] || '';
          if (!user.selectedBentoIds.some(Boolean)) user.selectionDate = '';
          user.bentoUpdatedAt = Date.now();
          savePorteUsers();
        }
      }
    }
  }
  saveMaster();
  saveOrderHistory();
  showToast('注文取消を完了しました', 'info');
  renderAll();
};

let currentMasterSortKey = 'default';
let currentMasterSortOrder = 'asc';

window.setMasterSort = function(key) {
  if (currentMasterSortKey === key) {
    currentMasterSortOrder = (currentMasterSortOrder === 'asc') ? 'desc' : 'asc';
  } else {
    currentMasterSortKey = key;
    currentMasterSortOrder = (key === 'expDate' || key === 'stock' || key === 'isToday') ? 'desc' : 'asc';
    if (key === 'expDate') currentMasterSortOrder = 'asc';
  }
  renderMasterSection();
};

window.filterCategory = function(catKey) {
  currentCategoryFilter = catKey;
  renderMasterSection();
};

function toKatakana(str) {
  return (str || '').replace(/[\u3041-\u3096]/g, ch =>
    String.fromCharCode(ch.charCodeAt(0) + 0x60)
  );
}

function toHiragana(str) {
  return (str || '').replace(/[\u30a1-\u30f6]/g, ch =>
    String.fromCharCode(ch.charCodeAt(0) - 0x60)
  );
}

function renderMasterSection() {
  const container = document.getElementById('masterItemsGrid');
  if (!container) return;
  container.innerHTML = '';

  const searchInput = document.getElementById('masterSearchInput');
  const rawSearch = (searchInput ? searchInput.value || '' : '').trim().toLowerCase();
  const searchKana = toKatakana(rawSearch);
  const searchHira = toHiragana(rawSearch);

  // 各カテゴリーの件数を集計＆ピルボタン表示更新
  const catCounts = { ALL: bentoMaster.length, '魚': 0, '豚肉': 0, '牛肉': 0, '鶏肉': 0, '和食・その他': 0 };
  bentoMaster.forEach(b => {
    const cat = (b.category || '').trim();
    if (cat.includes('魚')) catCounts['魚']++;
    else if (cat.includes('豚')) catCounts['豚肉']++;
    else if (cat.includes('牛')) catCounts['牛肉']++;
    else if (cat.includes('鶏')) catCounts['鶏肉']++;
    else catCounts['和食・その他']++;
  });

  const iconLabels = {
    'ALL': 'すべて',
    '魚': '🐟 魚料理',
    '豚肉': '🐖 豚肉',
    '牛肉': '🐂 牛肉',
    '鶏肉': '🐓 鶏肉',
    '和食・その他': '🍲 和食・中華・その他'
  };

  document.querySelectorAll('#categoryFilterPills .pill-btn').forEach(btn => {
    const catKey = btn.getAttribute('data-category');
    const label = iconLabels[catKey] || catKey;
    const count = catCounts[catKey] !== undefined ? catCounts[catKey] : 0;
    btn.textContent = `${label} (${count})`;

    if (catKey === currentCategoryFilter) {
      btn.classList.add('active');
    } else {
      btn.classList.remove('active');
    }
  });

function matchCategoryItem(itemCategory, filterCategory) {
  if (!filterCategory || filterCategory === 'ALL') return true;
  if (!itemCategory) return false;

  const itemCat = itemCategory.trim();
  const filterCat = filterCategory.trim();

  if (itemCat === filterCat) return true;

  if (filterCat.includes('魚') && itemCat.includes('魚')) return true;
  if (filterCat.includes('豚') && itemCat.includes('豚')) return true;
  if (filterCat.includes('牛') && itemCat.includes('牛')) return true;
  if (filterCat.includes('鶏') && itemCat.includes('鶏')) return true;
  
  if ((filterCat.includes('和食') || filterCat.includes('その他') || filterCat.includes('中華')) &&
      (itemCat.includes('和食') || itemCat.includes('その他') || itemCat.includes('中華') || itemCat.includes('エビ') || itemCat.includes('海老') || itemCat.includes('カレー'))) {
    return true;
  }

  return false;
}

  let filtered = bentoMaster.filter(item => {
    ensureBentoLots(item);
    
    if (!showHiddenItems && item.isHidden) {
      return false;
    }

    if (rawSearch.length > 0) {
      const nameLower = (item.name || '').toLowerCase();
      const nameKana = toKatakana(nameLower);
      const nameHira = toHiragana(nameLower);
      const descLower = (item.desc || '').toLowerCase();
      const descKana = toKatakana(descLower);
      const descHira = toHiragana(descLower);
      const catLower = (item.category || '').toLowerCase();

      return nameLower.includes(rawSearch) || 
             nameKana.includes(searchKana) || 
             nameHira.includes(searchHira) || 
             descLower.includes(rawSearch) || 
             descKana.includes(searchKana) ||
             descHira.includes(searchHira) ||
             catLower.includes(rawSearch);
    }

    return matchCategoryItem(item.category, currentCategoryFilter);
  });

  if (currentMasterSortKey !== 'default') {
    filtered.sort((a, b) => {
      let valA, valB;
      if (currentMasterSortKey === 'category') {
        valA = a.category || '';
        valB = b.category || '';
      } else if (currentMasterSortKey === 'name') {
        valA = a.name || '';
        valB = b.name || '';
      } else if (currentMasterSortKey === 'stock') {
        valA = a.stock || 0;
        valB = b.stock || 0;
      } else if (currentMasterSortKey === 'expDate') {
        valA = getBentoEarliestExpDate(a);
        valB = getBentoEarliestExpDate(b);
      } else if (currentMasterSortKey === 'isToday') {
        valA = todaysMenuIds.includes(a.id) ? 1 : 0;
        valB = todaysMenuIds.includes(b.id) ? 1 : 0;
      }

      if (valA < valB) return currentMasterSortOrder === 'asc' ? -1 : 1;
      if (valA > valB) return currentMasterSortOrder === 'asc' ? 1 : -1;
      return 0;
    });
  }

  const activeMaster = bentoMaster.filter(b => !b.isHidden);
  document.getElementById('masterTotalCount').textContent = activeMaster.length;
  const countBadge = document.getElementById('masterCountBadge');
  if (countBadge) countBadge.textContent = `${activeMaster.length}品目`;

  if (filtered.length === 0) {
    container.innerHTML = `<div style="text-align:center; padding:40px; color:#747d8c; font-weight:700;">該当する商品が見つかりません。</div>`;
    return;
  }

  const table = document.createElement('table');
  table.className = 'master-list-table';
  
  let rowsHtml = '';
  filtered.forEach(item => {
    const isToday = todaysMenuIds.includes(item.id);
    const isHidden = !!item.isHidden;

    let lotBadgesHtml = '';
    if (item.lots && item.lots.length > 0) {
      item.lots.forEach((lot) => {
        if (lot.qty > 0) {
          const daysLeft = Math.ceil((new Date(lot.expDate) - new Date().setHours(0,0,0,0)) / (1000 * 60 * 60 * 24));
          
          let statusClass = 'exp-normal';
          if (daysLeft <= 0) statusClass = 'exp-expired';
          else if (daysLeft <= 3) statusClass = 'exp-warning';

          lotBadgesHtml += `
            <div class="lot-badge ${statusClass}">
              <span>📅 ${escHtml(lot.expDate)}</span>
              <strong style="margin-left:6px; font-size:0.88rem; color:#d9480f;">${lot.qty}食</strong>
            </div>
          `;
        }
      });
    }

    if (!lotBadgesHtml) {
      lotBadgesHtml = `<span style="color:#adb5bd; font-size:0.85rem;">(在庫・入荷ロットなし)</span>`;
    }

    const nameHtml = isHidden 
      ? `<strong style="font-size:1.05rem; color:#868e96; text-decoration:line-through;">${escHtml(item.name)}</strong> <span class="badge-status pending" style="background:#fff0f6; color:#e64980; border-color:#ffdeeb; font-size:0.75rem; padding:2px 6px; margin-left:4px;">🙈 非表示中</span>`
      : `<strong style="font-size:1.05rem; color:#212529;">${escHtml(item.name)}</strong>`;

    rowsHtml += `
      <tr style="${isHidden ? 'background:#f8f9fa; opacity:0.75;' : ''}">
        <td style="width: 120px;">
          <span class="cat-pill">${escHtml(item.category)}</span>
        </td>
        <td style="width: 240px;">
          ${nameHtml}
        </td>
        <td style="width: 120px; text-align:center;">
          <div style="display:flex; align-items:center; justify-content:center; gap:2px;">
            <strong style="font-size:1.2rem; color:#d9480f;">${item.stock}</strong>
            <span style="font-size:0.85rem; font-weight:800; color:#495057; margin-left:2px;">食</span>
          </div>
        </td>
        <td>
          <div style="display:flex; align-items:center; justify-space-between; flex-wrap:wrap; gap:8px;">
            <div class="lot-badge-container">
              ${lotBadgesHtml}
            </div>
          </div>
        </td>
        <td style="width: 100px; text-align:center;">
          ${isToday ? '<span class="badge-status done">本日5品</span>' : '<span style="color:#adb5bd; font-size:0.85rem;">-</span>'}
        </td>
        <td style="width: 100px; text-align:center; white-space:nowrap;">
          <button class="btn btn-sm btn-outline" style="font-weight:700; white-space:nowrap; padding:4px 10px;" onclick="openEditBentoModal('${escJsAttr(item.id)}')">✏️ 編集</button>
        </td>
      </tr>
    `;
  });

  const getSortIcon = (key) => {
    if (currentMasterSortKey !== key) return '<span style="color:#adb5bd; font-size:0.75rem; margin-left:4px;">⇅</span>';
    return currentMasterSortOrder === 'asc' 
      ? '<span style="color:#d9480f; font-size:0.85rem; margin-left:4px; font-weight:900;">▲</span>' 
      : '<span style="color:#d9480f; font-size:0.85rem; margin-left:4px; font-weight:900;">▼</span>';
  };

  table.innerHTML = `
    <thead>
      <tr>
        <th style="width: 120px; cursor:pointer; user-select:none;" onclick="setMasterSort('category')" title="カテゴリーで並び替え">
          カテゴリー ${getSortIcon('category')}
        </th>
        <th style="width: 240px; cursor:pointer; user-select:none;" onclick="setMasterSort('name')" title="商品名で並び替え">
          商品名 ${getSortIcon('name')}
        </th>
        <th style="width: 140px; text-align:center; cursor:pointer; user-select:none;" onclick="setMasterSort('stock')" title="合計在庫数で並び替え">
          合計在庫数 ${getSortIcon('stock')}
        </th>
        <th style="cursor:pointer; user-select:none;" onclick="setMasterSort('expDate')" title="賞味期限の近い順で並び替え">
          既存在庫 ＆ 入荷分 ロット明細一覧 ${getSortIcon('expDate')}
        </th>
        <th style="width: 110px; text-align:center; cursor:pointer; user-select:none;" onclick="setMasterSort('isToday')" title="本日の5品で並び替え">
          本日の5品 ${getSortIcon('isToday')}
        </th>
        <th style="width: 110px; text-align:center;">操作</th>
      </tr>
    </thead>
    <tbody>
      ${rowsHtml}
    </tbody>
  `;

  container.appendChild(table);
}

window.addModalLotRow = function(type = 'STOCK', defaultQty = 5) {
  tempModalLots.push({
    id: 'lot_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
    type: type,
    qty: defaultQty,
    expDate: getOffsetDateStr(7)
  });
  renderModalLotRows();
  setTimeout(() => {
    const container = document.getElementById('modalLotRowsContainer');
    if (container) container.scrollTop = container.scrollHeight;
  }, 50);
};

window.quickAddModalStock = function(amount) {
  addModalLotRow('STOCK', amount);
};

window.adjustModalLotQty = function(index, delta) {
  if (!tempModalLots[index]) return;
  const current = parseInt(tempModalLots[index].qty, 10) || 0;
  tempModalLots[index].qty = Math.max(0, current + delta);
  renderModalLotRows();
};

window.removeModalLotRow = function(index) {
  tempModalLots.splice(index, 1);
  renderModalLotRows();
};

window.addDaysToModalLot = function(idx, daysToAdd) {
  if (!tempModalLots[idx]) return;
  const cur = tempModalLots[idx].expDate || getOffsetDateStr(7);
  const parts = cur.split('-');
  const curY = parseInt(parts[0], 10) || new Date().getFullYear();
  const curM = (parseInt(parts[1], 10) || 1) - 1;
  const curD = parseInt(parts[2], 10) || 1;

  const dateObj = new Date(curY, curM, curD);
  dateObj.setDate(dateObj.getDate() + parseInt(daysToAdd, 10));

  const yyyy = dateObj.getFullYear();
  const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
  const dd = String(dateObj.getDate()).padStart(2, '0');

  tempModalLots[idx].expDate = `${yyyy}-${mm}-${dd}`;
  renderModalLotRows();
};

window.resetModalLotToToday = function(idx) {
  if (!tempModalLots[idx]) return;
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  tempModalLots[idx].expDate = `${yyyy}-${mm}-${dd}`;
  renderModalLotRows();
};

window.addMonthsToModalLot = function(idx, monthsToAdd) {
  if (!tempModalLots[idx]) return;
  const cur = tempModalLots[idx].expDate || getOffsetDateStr(7);
  const parts = cur.split('-');
  const curY = parseInt(parts[0], 10) || new Date().getFullYear();
  const curM = (parseInt(parts[1], 10) || 1) - 1;
  const curD = parseInt(parts[2], 10) || 1;

  const dateObj = new Date(curY, curM, curD);
  dateObj.setMonth(dateObj.getMonth() + parseInt(monthsToAdd, 10));

  const yyyy = dateObj.getFullYear();
  const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
  const dd = String(dateObj.getDate()).padStart(2, '0');

  tempModalLots[idx].expDate = `${yyyy}-${mm}-${dd}`;
  renderModalLotRows();
};

window.setModalLotYear = function(idx, newYearVal) {
  if (!tempModalLots[idx]) return;
  const cur = tempModalLots[idx].expDate || getOffsetDateStr(7);
  const parts = cur.split('-');
  const mm = parts[1] || '01';
  const dd = parts[2] || '01';
  tempModalLots[idx].expDate = `${newYearVal}-${mm}-${dd}`;
  renderModalLotRows();
};

window.setModalLotMonth = function(idx, newMonthVal) {
  if (!tempModalLots[idx]) return;
  const cur = tempModalLots[idx].expDate || getOffsetDateStr(7);
  const parts = cur.split('-');
  const yyyy = parts[0] || new Date().getFullYear();
  const mm = String(newMonthVal).padStart(2, '0');
  const dd = parts[2] || '01';

  const daysInMonth = new Date(parseInt(yyyy, 10), parseInt(newMonthVal, 10), 0).getDate();
  const validDd = String(Math.min(parseInt(dd, 10), daysInMonth)).padStart(2, '0');

  tempModalLots[idx].expDate = `${yyyy}-${mm}-${validDd}`;
  renderModalLotRows();
};

window.setModalLotYearMonth = function(idx, ymVal) {
  if (!tempModalLots[idx] || !ymVal) return;
  const cur = tempModalLots[idx].expDate || getOffsetDateStr(7);
  const parts = cur.split('-');
  const dd = parts[2] || '01';

  const ymParts = ymVal.split('-');
  const yyyy = ymParts[0];
  const mm = ymParts[1];

  const daysInMonth = new Date(parseInt(yyyy, 10), parseInt(mm, 10), 0).getDate();
  const validDd = String(Math.min(parseInt(dd, 10), daysInMonth)).padStart(2, '0');

  tempModalLots[idx].expDate = `${yyyy}-${mm}-${validDd}`;
  renderModalLotRows();
};

window.updateModalLotField = function(index, field, val) {
  if (!tempModalLots[index]) return;
  if (field === 'qty') {
    tempModalLots[index].qty = Math.max(0, parseInt(val, 10) || 0);
  } else if (field === 'expDate') {
    tempModalLots[index].expDate = val;
  } else if (field === 'type') {
    tempModalLots[index].type = val;
  }
  updateModalTotalStockText();
};

function updateModalTotalStockText() {
  const total = tempModalLots.reduce((sum, l) => sum + (parseInt(l.qty, 10) || 0), 0);
  const textEl = document.getElementById('modalTotalStockText');
  if (textEl) textEl.textContent = total;
  const inputEl = document.getElementById('bentoStockInput');
  if (inputEl) inputEl.value = total;
}

function renderModalLotRows() {
  const container = document.getElementById('modalLotRowsContainer');
  if (!container) return;

  container.innerHTML = '';

  if (tempModalLots.length === 0) {
    container.innerHTML = `<div style="text-align:center; padding:16px; color:#868e96; font-size:0.9rem;">登録されている既存在庫・入荷ロットはありません。「ワンタップ在庫追加」または「在庫ロットを追加」から登録してください。</div>`;
    updateModalTotalStockText();
    return;
  }

  tempModalLots.forEach((lot, idx) => {
    const curExp = lot.expDate || getOffsetDateStr(7);

    const row = document.createElement('div');
    row.className = 'modal-lot-row';
    row.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; width:100%; margin-bottom:10px; padding-bottom:8px; border-bottom:1px dashed #ffd8a8;">
        <span style="font-weight:900; color:#d9480f; font-size:1.05rem; white-space:nowrap;">📦 ロット${idx + 1}</span>
        <button type="button" class="btn btn-sm btn-outline-danger" style="padding:4px 12px; font-size:0.85rem; font-weight:800; border-radius:8px; white-space:nowrap;" onclick="removeModalLotRow(${idx})" title="このロットを削除">🗑️ 削除</button>
      </div>

      <div style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px; width:100%; box-sizing:border-box;">
        <div style="display:flex; align-items:center; gap:6px; white-space:nowrap;">
          <span style="font-size:0.9rem; font-weight:900; color:#495057; white-space:nowrap;">数量:</span>
          <button type="button" class="btn-qty" style="width:32px; height:32px; border-radius:8px; border:1.5px solid #ffd8a8; background:#fff5eb; color:#d9480f; font-weight:900; font-size:1.1rem; cursor:pointer;" onclick="adjustModalLotQty(${idx}, -1)">-</button>
          <input type="number" value="${lot.qty}" min="0" style="width:52px; text-align:center; font-weight:900; font-size:1.05rem; padding:4px; border-radius:8px; border:1.5px solid #ffd8a8;" onchange="updateModalLotField(${idx}, 'qty', this.value)">
          <button type="button" class="btn-qty" style="width:32px; height:32px; border-radius:8px; border:1.5px solid #ffd8a8; background:#fff5eb; color:#d9480f; font-weight:900; font-size:1.1rem; cursor:pointer;" onclick="adjustModalLotQty(${idx}, 1)">+</button>
          <span style="font-size:0.9rem; font-weight:800; color:#495057;">食</span>
        </div>

        <div style="background:#fff4e6; border:1.5px solid #ff922b; border-radius:12px; padding:6px 12px; display:flex; align-items:center; gap:6px; white-space:nowrap;">
          <span style="font-size:0.9rem; font-weight:900; color:#d9480f; white-space:nowrap;">📅 賞味期限:</span>
          <input type="date" value="${escHtml(lot.expDate)}" style="font-weight:800; font-size:0.9rem; padding:4px 8px; border-radius:8px; border:1.5px solid #ff922b; background:#ffffff; color:#d9480f; cursor:pointer; width:145px;" onchange="updateModalLotField(${idx}, 'expDate', this.value)">
        </div>
      </div>
    `;
    container.appendChild(row);
  });

  updateModalTotalStockText();
}

window.openAddLotModal = function(bentoId) {
  const item = bentoMaster.find(b => b.id === bentoId);
  if (!item) return;

  ensureBentoLots(item);

  const idEl = document.getElementById('addLotBentoId');
  if (idEl) idEl.value = item.id;
  const nameEl = document.getElementById('addLotBentoName');
  if (nameEl) nameEl.textContent = item.name;
  const qtyEl = document.getElementById('lotQtyInput');
  if (qtyEl) qtyEl.value = 5;
  const expEl = document.getElementById('lotExpDateInput');
  if (expEl) expEl.value = getOffsetDateStr(7);

  const listEl = document.getElementById('existingLotsList');
  if (listEl) listEl.innerHTML = '';
  if (item.lots && item.lots.length > 0) {
    item.lots.forEach((l, idx) => {
      const isArrived = l.type === 'ARRIVED';
      const label = isArrived ? '🚚 新規入荷' : '📦 既存在庫';

      const div = document.createElement('div');
      div.style.cssText = 'display:flex; justify-content:space-between; align-items:center; padding:4px 0; border-bottom:1px dashed #dee2e6; font-size:0.9rem;';
      div.innerHTML = `
        <span><strong>${label}</strong>: 📅 <strong>${escHtml(l.expDate)}</strong> (${l.qty}食)</span>
        <button type="button" class="btn btn-sm btn-outline-danger" style="padding:2px 8px; font-size:0.75rem;" onclick="deleteBentoLot('${escJsAttr(item.id)}', ${idx})">削除</button>
      `;
      listEl.appendChild(div);
    });
  } else {
    listEl.innerHTML = `<span style="color:#868e96; font-size:0.85rem;">登録されているロットはありません</span>`;
  }

  document.getElementById('addLotModal').classList.add('active');
};

window.closeAddLotModal = function() {
  document.getElementById('addLotModal').classList.remove('active');
};

window.deleteBentoLot = function(bentoId, lotIndex) {
  const item = bentoMaster.find(b => b.id === bentoId);
  if (!item || !item.lots || !item.lots[lotIndex]) return;

  item.lots.splice(lotIndex, 1);
  recalculateBentoTotalStock(item);

  saveMaster();
  renderAll();

  const openModalId = document.getElementById('addLotBentoId').value;
  if (openModalId === bentoId && document.getElementById('addLotModal').classList.contains('active')) {
    openAddLotModal(bentoId);
  }

  showToast('ロット明細を削除しました', 'info');
};

function updateHeaderStats() {
  applyAbsentFinal(porteUsers);
  const bentoUsers = porteUsers.filter(u => !isUserAbsent(u) && u.wantsBento === true && u.bentoCount > 0);
  const orderedMeals = bentoUsers.reduce((s,u)=>s+(u.selectedBentoIds||[]).filter(Boolean).length,0);
  const userCountEl = document.getElementById('headerUserCount');
  if (userCountEl) userCountEl.textContent = `${bentoUsers.length}名 (登録${porteUsers.length}名)`;
  const orderedCountEl = document.getElementById('headerOrderedCount');
  if (orderedCountEl) orderedCountEl.textContent = `${orderedMeals}食`;

  const totalStock = bentoMaster.reduce((sum, item) => sum + (parseInt(item.stock, 10) || 0), 0);
  const stockEl = document.getElementById('headerTotalStockCount');
  if (stockEl) {
    stockEl.textContent = `${totalStock}食`;
  }
  const masterStockEl = document.getElementById('masterTotalStockText');
  if (masterStockEl) {
    masterStockEl.textContent = totalStock;
  }
}

function getSupabaseCredentials() {
  // 接続先は config.js 固定。端末内の保存値で別DBへ向けられないようにする
  const url = String(window.SUPABASE_URL || '').trim();
  const key = String(window.SUPABASE_KEY || '').trim();
  return { url, key };
}

let _bentoSbClient = null;
let _bentoSbClientKey = '';
let _bentoSbAuthPromise = null;

async function getAuthenticatedSupabaseClient() {
  const { url, key } = getSupabaseCredentials();
  if (!url || !key || typeof supabase === 'undefined') return null;

  const cacheKey = `${url}|${key}`;
  if (!_bentoSbClient || _bentoSbClientKey !== cacheKey) {
    _bentoSbClient = (window.HitotsugiAuth && window.HITOTSUGI_AUTH_CONFIG && url === HITOTSUGI_AUTH_CONFIG.supabaseUrl && HitotsugiAuth.getClient()) || supabase.createClient(url, key);
    _bentoSbClientKey = cacheKey;
    _bentoSbAuthPromise = null;
  }

  if (_bentoSbClient.auth) {
    try {
      const res = await _bentoSbClient.auth.getSession();
    } catch (e) {
      console.warn('getAuthenticatedSupabaseClient auth error:', e);
    }
  }

  return _bentoSbClient;
}

// Porte Supabase DB から直接本日利用者＆本日の出欠（お弁当要不要）を自動取得
async function fetchPorteDbAttendance(isAutoLoad = false) {
  const { url, key } = getSupabaseCredentials();

  if (!url || !key) {
    if (!isAutoLoad) {
      showToast('⚠️ 接続設定が読み込めていません。再読み込みしてください。', 'warning');
    }
    return;
  }

  if (typeof supabase === 'undefined') {
    if (!isAutoLoad) showToast('⚠️ Supabase SDKの読み込みに失敗しました。インターネット接続をご確認ください。', 'warning');
    return;
  }

  if (!isAutoLoad) {
    showToast('⚡ Porteデータベースから最新利用者を読み込み中...', 'info');
  }

  try {
    const SB = await getAuthenticatedSupabaseClient();
    if (!SB) return;
    
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const todayKey = getTodayKey();

    const [userRows, attRes, staffRes, staffAttRes] = await Promise.all([
      // 件数上限対策: 利用者は全件ページング（当日分は人数分に収まる）
      HitotsugiAuth.fetchAllPages(function () {
        return SB.from('利用者').select('*').order('id', { ascending: true });
      }),
      SB.from('出欠').select('*').eq('date', todayStr),
      SB.rpc('list_staff_names'),
      SB.from('スタッフ出欠').select('*').eq('date', todayStr)
    ]);
    if (attRes && attRes.error) throw attRes.error;
    if (staffAttRes && staffAttRes.error) throw staffAttRes.error;
    const userRes = { data: userRows };

    const attMap = {};
    if (attRes && attRes.data) {
      attRes.data.forEach(a => {
        if (a) {
          if (a.userId) attMap[String(a.userId).trim()] = a;
          if (a.user_id) attMap[String(a.user_id).trim()] = a;
          if (a.name) attMap[String(a.name).trim()] = a;
          if (a.userName) attMap[String(a.userName).trim()] = a;
        }
      });
    }

    const staffAttMap = {};
    if (staffAttRes && staffAttRes.data) {
      staffAttRes.data.forEach(a => {
        if (a) {
          if (a.staffId) staffAttMap[String(a.staffId).trim()] = a;
          if (a.staff_id) staffAttMap[String(a.staff_id).trim()] = a;
          if (a.name) staffAttMap[String(a.name).trim()] = a;
        }
      });
    }

    const isBentoPositive = (val, mealVal) => {
      if (mealVal === true || mealVal === 'あり' || mealVal === '必要' || mealVal === '1食' || mealVal === '2食' || mealVal === '3食' || mealVal === '体験食(無料)' || mealVal === 'あり(無料)' || mealVal === '無料' || mealVal === '体験食') return true;
      const s = String(val || '').trim();
      return (
        s === 'あり' || s === '必要' || s === 'true' || s === '1' ||
        s === '1食' || s === '2食' || s === '3食' ||
        s === '2' || s === '3' || s === '1個' || s === '2個' || s === '3個' ||
        s === '体験食(無料)' || s === 'あり(無料)' || s === '無料' || s === '体験食'
      );
    };

    let loadedUsers = [];
    // 欠席・不要・曜日外・退所で対象外になる人の本日注文は、在庫を戻してから消す
    const stockRestoreIds = [];
    const removeTodayOrdersFor = (uid, uname) => {
      const rec = dailyOrders[todayKey];
      if (!rec || !Array.isArray(rec.orders)) return;
      const removed = [];
      rec.orders = rec.orders.filter(o => {
        const hit = o && ((uid && o.userId && String(o.userId).trim() === uid) ||
                          (uname && o.userName && String(o.userName).trim() === uname));
        if (hit) removed.push(o);
        return !hit;
      });
      if (removed.length > 0) {
        const dk = new Set(rec.deletedKeys || []);
        removed.forEach(o => { dk.add(`${o.userId || o.userName}_${o.slotIndex || 0}`); if (o.bentoId) stockRestoreIds.push(o.bentoId); });
        rec.deletedKeys = Array.from(dk);
        if (rec.orders.length === 0 && rec.status === 'CONFIRMED') {
          rec.status = 'DRAFT'; rec.confirmedAt = null; rec.statusUpdatedAt = Date.now();
        }
      }
    };
    if (userRes.data && userRes.data.length > 0) {
      userRes.data.forEach((u, idx) => {
        // Porte本体の判定に合わせる: 終了日が未来なら在籍、終了日当日も含む。終了日なしで利用終了なら除外
        if (u.enrollDate && u.enrollDate > todayStr) return;
        if (u.endDate && String(u.endDate).slice(0,10) < todayStr) return;
        if (!u.endDate && (u.userStatus === '利用終了' || u.userStatus === '退所' || u.status === '利用終了' || u.status === '退所')) return;

        const daysJp = ['日', '月', '火', '水', '木', '金', '土'];
        const todayDayJp = daysJp[now.getDay()];

        const uId = String(u.id || '').trim();
        const uName = String(u.name || u.氏名 || '').trim();
        const r = attMap[uId] || attMap[uName];
        
        // 利用曜日のチェック
        const sc = getUserScheduleForDate(u, todayStr);
        const scheduleDays = (sc.scheduleDays || '').split(',').map(s => s.trim()).filter(Boolean);
        const isScheduledToday = scheduleDays.includes(todayDayJp);

        // 欠席・お休み判定
        let isAbsent = false;
        if (r) {
          isAbsent = (
            r.status === '欠席' || 
            r.status === '通院' || 
            r.status === '体調不良' || 
            r.status === '公休' || 
            r.status === '調整休' || 
            r.status === '欠勤' || 
            r.status === 'お休み' || 
            r.status === 'キャンセル' ||
            String(r.status || '').includes('欠') ||
            String(r.status || '').includes('休') ||
            String(r.status || '').includes('通院') ||
            String(r.status || '').includes('体調')
          );
        } else {
          // 出欠レコードがない場合、利用曜日（未設定含む）に入っていなければ対象外
          if (!isScheduledToday) {
            isAbsent = true;
          }
        }

        const curB = (r && r.bento !== undefined && r.bento !== null && r.bento !== '') ? String(r.bento).trim() : (sc.bento ? String(sc.bento).trim() : '');
        const curMeal = (r && r.meal !== undefined && r.meal !== null) ? r.meal : u.meal;

        // お弁当要否は明示的に「あり/必要/○食」の場合のみ対象。未設定は対象外（要確認）
        let wantsBento = false;
        if (!isAbsent && isBentoPositive(curB, curMeal)) {
          wantsBento = true;
        }

        const noteText = (r && r.notes) ? r.notes : (u.note || u.特記事項 || '');
        let fullNote = '';
        if (isAbsent) {
          if (r && (r.status === '通院' || String(r.status).includes('通院'))) {
            fullNote = noteText ? `【通院】${noteText}` : '【通院】';
          } else if (r && (r.status === '体調不良' || String(r.status).includes('体調'))) {
            fullNote = noteText ? `【体調不良】${noteText}` : '【体調不良】';
          } else if (!r && !isScheduledToday) {
            fullNote = noteText ? `【利用曜日外】${noteText}` : (scheduleDays.length === 0 ? '【利用曜日未設定・要確認】' : '【利用曜日外(本日お休み)】');
          } else {
            fullNote = noteText ? `【本日お休み】${noteText}` : '【本日お休み】';
          }
        } else {
          fullNote = wantsBento ? noteText : (noteText ? `【お弁当不要】${noteText}` : '【お弁当不要】');
        }

        // 既存の選択中のお弁当IDを保護・マージ (dailyOrders からも復元)
        let savedBentoIds = [];
        let savedBentoCount = undefined;
        let userSelectionDate = '';

        const existingUser = porteUsers.find(item => String(item.id).trim() === uId || String(item.name).trim() === String(u.name || u.氏名).trim());
        const manualOverride = !!(existingUser && existingUser.bentoManualOverride);
        if (isAbsent) {
          wantsBento = false;
          savedBentoCount = 0;
          savedBentoIds = [];
          removeTodayOrdersFor(uId, uName);
        } else if (!wantsBento && !manualOverride) {
          // お弁当不要: 古い選択・注文で対象に復活させず、在庫を戻す
          savedBentoCount = 0;
          savedBentoIds = [];
          removeTodayOrdersFor(uId, uName);
        } else {
          if (!wantsBento && manualOverride) wantsBento = true; // この画面で明示追加した人は対象のまま
          if (existingUser && existingUser.selectionDate === todayKey) {
            savedBentoIds = Array.isArray(existingUser.selectedBentoIds) ? [...existingUser.selectedBentoIds] : (existingUser.selectedBentoId ? [existingUser.selectedBentoId] : []);
            savedBentoCount = existingUser.bentoCount;
            userSelectionDate = todayKey;
          }

          const todayOrders = (dailyOrders[todayKey] && Array.isArray(dailyOrders[todayKey].orders)) ? dailyOrders[todayKey].orders : [];
          const userTodayOrders = todayOrders.filter(o => 
            (o.userId && String(o.userId).trim() === uId) || 
            (o.userName && String(o.userName).trim() === uName)
          );

          if (userTodayOrders.length > 0) {
            userTodayOrders.forEach(o => {
              const slotIdx = o.slotIndex !== undefined ? Number(o.slotIndex) : 0;
              while (savedBentoIds.length <= slotIdx) savedBentoIds.push('');
              if (o.bentoId) savedBentoIds[slotIdx] = o.bentoId;
            });
            userSelectionDate = todayKey;
          }

          // 選択が残っていることだけでは対象に戻さない（要否は出欠・手動追加で決まる）
        }

        const savedBentoId = savedBentoIds[0] || '';

        loadedUsers.push({
          id: u.id || `P${idx+1}`,
          name: u.name || u.氏名 || '利用者',
          kana: u.kana || u.フリガナ || '',
          type: u.type || u.区分 || '通所',
          note: fullNote,
          status: r ? (r.status || '出席') : (isAbsent ? '利用曜日外' : '出席'),
          wantsBento: wantsBento,
          bentoVal: curB,
          bentoCount: savedBentoCount,
          selectedBentoId: savedBentoId,
          selectedBentoIds: savedBentoIds,
          selectionDate: userSelectionDate,
          bentoManualOverride: manualOverride && wantsBento,
          bentoUpdatedAt: (existingUser && existingUser.bentoUpdatedAt) || 0,
          bento: u.bento || 'なし',
          scheduleHistory: u.scheduleHistory || null
        });
      });
    }

    // スタッフの統合（退職済スタッフを除外し在職者のみ追加）
    if (staffRes && staffRes.data && staffRes.data.length > 0) {
      staffRes.data.forEach((s, idx) => {
        const sLid = String(s.loginId || '').toLowerCase();
        const sNameLower = String(s.name || s.氏名 || '').toLowerCase();
        if (sLid === 'administrator' || sNameLower === 'administrator') return;

        // 退職・離職・非表示スタッフは除外
        const _st = String(s.status || s.userStatus || '').trim();
        const isStaffResigned = (
          ['無効','非表示','削除'].includes(_st) || s.isArchived === true || s.active === false ||
          (s.startDate && String(s.startDate).slice(0,10) > todayStr) ||
          (s.endDate && String(s.endDate).slice(0,10) < todayStr) ||
          (!s.endDate && (['退職','退職済','離職','利用終了','退所'].includes(_st) || s.isRetired === true))
        );
        if (isStaffResigned) return;

        const sId = String(s.id || '').trim();
        const sName = String(s.name || s.氏名 || '').trim();
        const r = staffAttMap[sId] || staffAttMap[sName];

        const curB = (r && r.bento !== undefined && r.bento !== null && r.bento !== '') ? String(r.bento).trim() : (s.bento ? String(s.bento).trim() : '');
        let wantsBento = false;
        if (isBentoPositive(curB, null)) {
          wantsBento = true;
        }

        const existingUser = porteUsers.find(item => String(item.id).trim() === sId || String(item.name).trim() === (`👔 ${sName}`));
        const savedBentoId = (existingUser && existingUser.selectionDate === todayKey) ? (existingUser.selectedBentoId || '') : '';
        const savedBentoIds = (existingUser && existingUser.selectionDate === todayKey && Array.isArray(existingUser.selectedBentoIds)) ? [...existingUser.selectedBentoIds] : (savedBentoId ? [savedBentoId] : []);
        const savedBentoCount = existingUser && existingUser.bentoCount !== undefined ? existingUser.bentoCount : undefined;

        loadedUsers.push({
          id: sId || `ST${idx+1}`,
          name: `👔 ${sName}`,
          kana: s.kana || s.furigana || '',
          type: '👔 スタッフ',
          note: wantsBento ? '【スタッフ用お弁当】' : '【お弁当不要】',
          status: r ? '出勤' : '未出勤',
          wantsBento: wantsBento || savedBentoIds.some(Boolean),
          bentoCount: savedBentoCount,
          selectedBentoId: savedBentoId,
          selectedBentoIds: savedBentoIds,
          selectionDate: savedBentoIds.some(Boolean) ? todayKey : '',
          bentoManualOverride: !!(existingUser && existingUser.bentoManualOverride),
          bentoUpdatedAt: (existingUser && existingUser.bentoUpdatedAt) || 0
        });
      });
    }

    (porteUsers || []).forEach(oldUser => {
      const stillThere = loadedUsers.some(nu =>
        String(nu.id).trim() === String(oldUser.id).trim() ||
        String(nu.name).trim() === String(oldUser.name).trim());
      if (!stillThere) removeTodayOrdersFor(String(oldUser.id || '').trim(), String(oldUser.name || '').trim());
    });

    // DB取得成功時はDBを正とする。0人なら0人と表示する（古いリストを残さない）
    applyDailyOrdersToPorteUsers(dailyOrders, loadedUsers);
    porteUsers = applyAbsentFinal(mergePorteUsers(loadedUsers, porteUsers));
    if (stockRestoreIds.length > 0 && restoreStockForBentoIds(stockRestoreIds)) saveMaster();

    savePorteUsers();
    const bentoCount = porteUsers.filter(u => !isUserAbsent(u) && u.wantsBento === true && u.bentoCount > 0).length;
    showToast(`⚡ Porte DBから${porteUsers.length}名の利用者データを読み込みました！（お弁当対象: ${bentoCount}名）`, 'success');
    renderAll();
  } catch (err) {
    console.error('Porte DB read error:', err);
    setBentoSyncStatus('error', '⚠️ 最新取得失敗（古い表示の可能性）');
    showToast(`❌ 最新の利用者取得に失敗しました（表示は古い可能性があります）: ${err.message || ''}`, 'warning');
  }
}

// イベント処理（イベントリスナー登録）
function setupEventListeners() {
  const bentoOnlyBtn = document.getElementById('filterBentoUsersOnlyBtn');
  const allUsersBtn = document.getElementById('filterAllUsersBtn');
  if (bentoOnlyBtn && allUsersBtn) {
    bentoOnlyBtn.addEventListener('click', () => {
      tableShowAll = false;
      bentoOnlyBtn.classList.add('active');
      allUsersBtn.classList.remove('active');
      renderPorteSection();
    });
    allUsersBtn.addEventListener('click', () => {
      tableShowAll = true;
      allUsersBtn.classList.add('active');
      bentoOnlyBtn.classList.remove('active');
      renderPorteSection();
    });
  }

  const modalBentoBtn = document.getElementById('modalFilterBentoOnlyBtn');
  const modalAllBtn = document.getElementById('modalFilterShowAllBtn');
  if (modalBentoBtn && modalAllBtn) {
    modalBentoBtn.addEventListener('click', () => toggleModalShowAll(false));
    modalAllBtn.addEventListener('click', () => toggleModalShowAll(true));
  }

  const bulkBtn = document.getElementById('bulkSet10StockBtn');
  if (bulkBtn) {
    bulkBtn.addEventListener('click', () => {
      if (confirm('全商品の在庫数を一律10食に更新しますか？現在の在庫・賞味期限は上書きされます。') && confirm('本当に実行しますか？（実行前の状態はバックアップされ、undoBulkStock() で戻せます）')) {
        localStorage.setItem('bento_master_backup_bulk', JSON.stringify(bentoMaster));
        bentoMaster.forEach(item => {
          const exp = (item.lots && item.lots.length > 0) ? item.lots.slice().sort((a,b)=>new Date(a.expDate)-new Date(b.expDate))[0].expDate : getOffsetDateStr(7);
          item.lots = [{ id: 'lot_' + Date.now() + '_' + item.id, type: 'STOCK', qty: 10, expDate: exp }];
          recalculateBentoTotalStock(item);
        });
        saveMaster();
        renderAll();
        showToast('📦 全商品の在庫を一律10食に更新しました！（戻す場合は undoBulkStock）', 'success');
      }
    });
  }

  const fetchBtn = document.getElementById('fetchPorteDbBtn');
  if (fetchBtn) fetchBtn.addEventListener('click', fetchPorteDbAttendance);

  const refreshHeaderBtn = document.getElementById('refreshUsersHeaderBtn');
  if (refreshHeaderBtn) refreshHeaderBtn.addEventListener('click', fetchPorteDbAttendance);

  const staffSpecialBtn = document.getElementById('staffSpecialMenuBtn');
  if (staffSpecialBtn) staffSpecialBtn.addEventListener('click', openStaffAllMenuModalAdmin);

  const userSearch = document.getElementById('userSelectModalSearch');
  if (userSearch) {
    userSearch.addEventListener('input', (e) => renderUserPickerList(e.target.value));
  }

  const closeUserModalBtn = document.getElementById('closeUserSelectForBentoModal');
  if (closeUserModalBtn) closeUserModalBtn.addEventListener('click', closeUserSelectForBentoModal);

  const cancelUserModalBtn = document.getElementById('cancelUserSelectForBentoBtn');
  if (cancelUserModalBtn) cancelUserModalBtn.addEventListener('click', closeUserSelectForBentoModal);

// 賞味期限の短さを最重視しつつ、同等期限内でのゆらぎ選出 ＆ 肉・魚・その他カテゴリーバランス調整
function pickBalancedTodaysMenu(preferStockOnly = true) {
  let pool = preferStockOnly ? bentoMaster.filter(b => b.stock > 0) : bentoMaster;
  if (!pool || pool.length === 0) pool = [...bentoMaster];

  // 1. 賞味期限（日数）に0〜2.5日のランダムゆらぎ（Jitter）を加算してスコア化
  // 賞味期限が短いものが最優先されつつ、近い期限の商品同士で毎回ランダムな変化が出ます
  const scored = pool.map(item => {
    const earliestExp = getBentoEarliestExpDate(item);
    const expTime = earliestExp !== '9999-12-31' ? new Date(earliestExp).getTime() : (Date.now() + 30 * 86400000);
    return { item, score: expTime };
  });

  scored.sort((a, b) => (a.score - b.score) || String(a.item.id).localeCompare(String(b.item.id)));
  const candidates = scored.map(s => s.item);

  // 2. カテゴリーバランス調整（魚・肉・その他をバランスよく抽出）
  const selected = [];
  const getCatType = (cat) => {
    if (cat === '魚') return 'FISH';
    if (cat === '豚肉' || cat === '牛肉' || cat === '鶏肉') return 'MEAT';
    return 'OTHER';
  };

  // 魚、肉、その他からそれぞれ1品ずつ優先ピック
  const fishItem = candidates.find(b => getCatType(b.category) === 'FISH');
  if (fishItem) selected.push(fishItem);

  const meatItem = candidates.find(b => getCatType(b.category) === 'MEAT' && !selected.includes(b));
  if (meatItem) selected.push(meatItem);

  const otherItem = candidates.find(b => getCatType(b.category) === 'OTHER' && !selected.includes(b));
  if (otherItem) selected.push(otherItem);

  // 残りの枠（計5品になるまで）をスコア（期限重視＋ゆらぎ）順で補充
  for (let i = 0; i < candidates.length && selected.length < 5; i++) {
    if (!selected.includes(candidates[i])) {
      selected.push(candidates[i]);
    }
  }

  // 万が一足りない場合はマスター全体から補填
  if (selected.length < 5) {
    for (let i = 0; i < bentoMaster.length && selected.length < 5; i++) {
      if (!selected.includes(bentoMaster[i])) {
        selected.push(bentoMaster[i]);
      }
    }
  }

  return selected.slice(0, 5).map(b => b.id);
}

// 5品カスタム手動選択モーダル機能
let tempPickFiveIds = [];

window.openPickFiveModal = function() {
  // 在庫がある商品のみを優先取得して初期選択セット
  const inStockIds = todaysMenuIds.filter(id => {
    const b = bentoMaster.find(item => item.id === id);
    return b && b.stock > 0;
  });

  const availableInStock = bentoMaster.filter(b => b.stock > 0);
  availableInStock.forEach(b => {
    if (inStockIds.length < 5 && !inStockIds.includes(b.id)) {
      inStockIds.push(b.id);
    }
  });

  tempPickFiveIds = [...inStockIds];
  renderPickFiveGrid();
  const modal = document.getElementById('pickFiveModal');
  if (modal) modal.classList.add('active');
};

window.closePickFiveModal = function() {
  const modal = document.getElementById('pickFiveModal');
  if (modal) modal.classList.remove('active');
};

window.renderPickFiveGrid = function() {
  const countEl = document.getElementById('selectedFiveCount');
  if (countEl) countEl.textContent = tempPickFiveIds.length;

  const container = document.getElementById('pickFiveItemsList');
  if (!container) return;
  container.innerHTML = '';

  // 在庫がある商品を最優先して上にソート表示
  const sortedMaster = [...bentoMaster].sort((a, b) => {
    if (a.stock > 0 && b.stock <= 0) return -1;
    if (a.stock <= 0 && b.stock > 0) return 1;
    return 0;
  });

  sortedMaster.forEach(item => {
    ensureBentoLots(item);
    const isSelected = tempPickFiveIds.includes(item.id);
    const isSoldOut = item.stock <= 0;
    const earliestExp = getBentoEarliestExpDate(item);
    const expText = earliestExp !== '9999-12-31' ? earliestExp : '未設定';

    const card = document.createElement('div');
    card.className = `pick-five-item-card ${isSelected ? 'selected' : ''} ${isSoldOut ? 'disabled-card' : ''}`;
    card.style.cssText = `
      border: 2px solid ${isSoldOut ? '#e9ecef' : (isSelected ? '#ff7e67' : '#e9ecef')};
      background: ${isSoldOut ? '#f8f9fa' : (isSelected ? '#fff5eb' : '#ffffff')};
      border-radius: 14px;
      padding: 12px 14px;
      cursor: ${isSoldOut ? 'not-allowed' : 'pointer'};
      opacity: ${isSoldOut ? 0.45 : 1};
      display: flex;
      align-items: center;
      justify-content: space-between;
      transition: all 0.2s ease;
      box-shadow: ${isSelected && !isSoldOut ? '0 4px 12px rgba(255, 126, 103, 0.18)' : 'none'};
    `;

    if (isSoldOut) {
      card.onclick = () => showToast(`⚠️ 『${escHtml(item.name)}』は在庫切れ（0食）のため選択できません。`, 'warning');
    } else {
      card.onclick = () => togglePickFiveItem(item.id);
    }

    card.innerHTML = `
      <div style="display:flex; align-items:center; gap:10px;">
        <span style="font-size:1.6rem; opacity:${isSoldOut ? 0.5 : 1};">${escHtml(item.icon || '🍱')}</span>
        <div>
          <div style="font-weight:800; font-size:0.95rem; color:${isSoldOut ? '#868e96' : '#212529'};">${escHtml(item.name)}</div>
          <div style="font-size:0.78rem; color:#747d8c; margin-top:2px;">
            <span class="cat-pill" style="font-size:0.7rem; padding:1px 6px;">${escHtml(item.category)}</span>
            <span style="margin-left:6px;">在庫: <strong style="color:${isSoldOut ? '#e03131' : '#d9480f'};">${item.stock}食</strong></span>
            ${isSoldOut ? '<span style="color:#e03131; font-weight:800; font-size:0.75rem; background:#ffe3e3; padding:2px 6px; border-radius:6px; margin-left:6px;">在庫切れ(選択不可)</span>' : `<span style="margin-left:6px;">賞味期限: 📅 ${escHtml(expText)}</span>`}
          </div>
        </div>
      </div>
      <div>
        <input type="checkbox" ${isSelected ? 'checked' : ''} ${isSoldOut ? 'disabled' : ''} style="width:20px; height:20px; accent-color:#ff7e67; pointer-events:none;">
      </div>
    `;

    container.appendChild(card);
  });
};

window.togglePickFiveItem = function(bentoId) {
  const item = bentoMaster.find(b => b.id === bentoId);
  if (item && item.stock <= 0) {
    showToast(`⚠️ 『${escHtml(item.name)}』は在庫切れ（0食）のため選択できません。在庫があるお弁当をお選びください。`, 'warning');
    return;
  }

  const index = tempPickFiveIds.indexOf(bentoId);
  if (index >= 0) {
    tempPickFiveIds.splice(index, 1);
  } else {
    if (tempPickFiveIds.length >= 5) {
      showToast('⚠️ 本日のメニューは5品までしか選べません。先に別の商品の選択を解除してください。', 'warning');
      return;
    }
    tempPickFiveIds.push(bentoId);
  }
  renderPickFiveGrid();
};

window.savePickFiveSelection = function() {
  const soldOutSelected = tempPickFiveIds.map(id => bentoMaster.find(b => b.id === id)).filter(b => !b || b.stock <= 0);
  if (soldOutSelected.length > 0) {
    showToast(`⚠️ 在庫切れのお弁当（『${soldOutSelected[0].name}』等）が含まれています。在庫があるお弁当（1食以上）のみ選択してください。`, 'warning');
    return;
  }

  if (tempPickFiveIds.length !== 5) {
    showToast(`⚠️ 本日のメニューはちょうど5品選んでください（現在: ${tempPickFiveIds.length}品選択中）`, 'warning');
    return;
  }

  todaysMenuIds = [...tempPickFiveIds];
  saveTodaysMenu();
  closePickFiveModal();
  renderAll();
  showToast('✨ 在庫があるお弁当5品を本日のメニューに設定しました！', 'success');
};

  const randomBtn = document.getElementById('randomSelectBtn');
  if (randomBtn) {
    randomBtn.addEventListener('click', () => {
      const cards = document.querySelectorAll('.bento-card');
      cards.forEach(c => c.classList.add('shuffling'));

      setTimeout(() => {
        todaysMenuIds = pickBalancedTodaysMenu(true);
        saveTodaysMenu();
        renderAll();
        showToast('🍱 賞味期限の短い商品を優先し、魚・お肉のバランスよく本日の5品を選出しました！（同じ条件では同じ結果になります）', 'success');
      }, 400);
    });
  }

  const autoStockPickBtn = document.getElementById('autoStockPickBtn');
  if (autoStockPickBtn) {
    autoStockPickBtn.addEventListener('click', () => {
      const available = bentoMaster.filter(b => b.stock > 0);
      if (available.length === 0) {
        showToast('⚠️ 在庫がある商品がありません。商品マスターで在庫を補充してください。', 'warning');
        return;
      }

      // 賞味期限関係なく、在庫あり商品からランダムに並び替え（シャッフル）
      const shuffledAvailable = [...available].sort(() => Math.random() - 0.5);

      let chosenIds = [];
      if (shuffledAvailable.length >= 5) {
        chosenIds = shuffledAvailable.slice(0, 5).map(b => b.id);
      } else {
        const chosenAvailable = [...shuffledAvailable];
        const remainingMaster = bentoMaster.filter(b => !chosenAvailable.some(a => a.id === b.id)).sort(() => Math.random() - 0.5);
        const chosenRemaining = remainingMaster.slice(0, 5 - chosenAvailable.length);
        chosenIds = [...chosenAvailable, ...chosenRemaining].map(b => b.id);
      }

      todaysMenuIds = chosenIds;
      saveTodaysMenu();
      renderAll();
      showToast('🎲 在庫のある商品の中から賞味期限関係なくランダムに5品を選出しました！', 'success');
    });
  }

  const customPickBtn = document.getElementById('customPickBtn');
  if (customPickBtn) customPickBtn.addEventListener('click', openPickFiveModal);
  
  const closePickModalBtn = document.getElementById('closePickFiveModal');
  if (closePickModalBtn) closePickModalBtn.addEventListener('click', closePickFiveModal);
  
  const cancelPickModalBtn = document.getElementById('cancelPickFiveBtn');
  if (cancelPickModalBtn) cancelPickModalBtn.addEventListener('click', closePickFiveModal);
  
  const savePickModalBtn = document.getElementById('savePickFiveBtn');
  if (savePickModalBtn) savePickModalBtn.addEventListener('click', savePickFiveSelection);

  const csvInput = document.getElementById('porteCsvInput');
  if (csvInput) csvInput.addEventListener('change', handlePorteCsvUpload);

  const dropZone = document.getElementById('csvDropZone');
  if (dropZone) {
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('dragover');
    });
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
    dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropZone.classList.remove('dragover');
      if (e.dataTransfer.files.length > 0) {
        parsePorteCsvFile(e.dataTransfer.files[0]);
      }
    });
  }

function copyCateringOrderTally() {
  const tally = {};
  porteUsers.forEach(u => {
    if (u.selectedBentoId) {
      const b = bentoMaster.find(item => item.id === u.selectedBentoId);
      const name = b ? b.name : '不明なお弁当';
      tally[name] = (tally[name] || 0) + 1;
    }
  });

  const keys = Object.keys(tally);
  if (keys.length === 0) {
    showToast('コピーする発注内容がありません', 'info');
    return;
  }

  let text = `【本日(${getTodayKey()})のお弁当発注集計】\n`;
  let total = 0;
  keys.forEach(k => {
    text += `・${k}: ${tally[k]}食\n`;
    total += tally[k];
  });
  text += `合計: ${total}食`;

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => {
      showToast('📋 発注リストをクリップボードにコピーしました！', 'success');
    }).catch(() => {
      showToast('コピーに失敗しました', 'warning');
    });
  } else {
    showToast(text, 'info');
  }
}

function exportHistoryCsv() {
  if (!orderHistory || orderHistory.length === 0) {
    showToast('出力する注文履歴データがありません', 'info');
    return;
  }
  let csv = '日時,利用者名,注文お弁当,カテゴリ\n';
  orderHistory.forEach(ord => {
    csv += `${csvCell(ord.date)},${csvCell(ord.userName)},${csvCell(ord.bentoName)},${csvCell(ord.category)}\n`;
  });
  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `bento_orders_${getTodayKey()}.csv`;
  a.click();
  showToast('📥 注文履歴CSVを出力しました', 'success');
}

function handlePorteCsvUpload(e) {
  if (e.target.files && e.target.files.length > 0) {
    parsePorteCsvFile(e.target.files[0]);
  }
}

function parsePorteCsvFile(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (e) => {
    showToast('⚠️ CSV読み込みは現在使えません。利用者は「利用者更新」でPorte DBから読み込んでください', 'warning');
  };
  reader.readAsText(file);
}

  const copySummaryBtn = document.getElementById('copyOrderSummaryBtn');
  if (copySummaryBtn) copySummaryBtn.addEventListener('click', copyCateringOrderTally);


  const exportCsvBtn = document.getElementById('exportHistoryCsvBtn');
  if (exportCsvBtn) exportCsvBtn.addEventListener('click', exportHistoryCsv);

  const searchInput = document.getElementById('masterSearchInput');
  if (searchInput) {
    ['input', 'keyup', 'change', 'search', 'compositionend', 'compositionupdate'].forEach(evtType => {
      searchInput.addEventListener(evtType, () => {
        renderMasterSection();
      });
    });
  }

  const categoryPillsContainer = document.getElementById('categoryFilterPills');
  if (categoryPillsContainer) {
    categoryPillsContainer.addEventListener('click', (e) => {
      const btn = e.target.closest('.pill-btn');
      if (btn) {
        const catKey = btn.getAttribute('data-category');
        if (catKey) {
          currentCategoryFilter = catKey;
          renderMasterSection();
        }
      }
    });
  }

  const addBentoBtn = document.getElementById('addNewBentoBtn');
  if (addBentoBtn) addBentoBtn.addEventListener('click', () => openEditBentoModal(null));
  const resetBtn = document.getElementById('resetMasterBtn');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      if (confirm('商品マスターを初期30品目にリセットしますか？\n現在の商品・在庫ロット・本日のメニューは上書きされます。')) {
        bentoMaster = JSON.parse(JSON.stringify(DEFAULT_30_BENTO));
        bentoMaster.forEach(b => ensureBentoLots(b));
        todaysMenuIds = bentoMaster.slice(0, 5).map(b => b.id);
        saveMaster();
        saveTodaysMenu();
        renderAll();
        showToast('30品目のデフォルトデータにリセットしました', 'success');
      }
    });
  }

  document.getElementById('closeBentoEditModal').addEventListener('click', closeEditBentoModal);
  document.getElementById('cancelBentoEditBtn').addEventListener('click', closeEditBentoModal);
  document.getElementById('bentoForm').addEventListener('submit', handleSaveBentoForm);

  const closeLotBtn = document.getElementById('closeAddLotModalBtn');
  const cancelLotBtn = document.getElementById('cancelAddLotModalBtn');
  if (closeLotBtn) closeLotBtn.addEventListener('click', closeAddLotModal);
  if (cancelLotBtn) cancelLotBtn.addEventListener('click', closeAddLotModal);

  const addLotForm = document.getElementById('addLotForm');
  if (addLotForm) {
    addLotForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const bentoId = document.getElementById('addLotBentoId').value;
      const qty = parseInt(document.getElementById('lotQtyInput').value, 10) || 0;
      const expDate = document.getElementById('lotExpDateInput').value;

      if (!bentoId || !Number.isInteger(qty) || qty <= 0 || qty > 10000 ||
          !/^\d{4}-\d{2}-\d{2}$/.test(expDate || '') || isNaN(new Date(expDate + 'T00:00:00').getTime())) {
        alert('数量と賞味期限を正しく入力してください');
        return;
      }

      const item = bentoMaster.find(b => b.id === bentoId);
      if (item) {
        addBentoStockLot(item, qty, expDate, 'ARRIVED');
        
        // 入荷によって在庫が復活した場合、本日の5品に未登録であれば自動追加・復元
        if (!todaysMenuIds.includes(item.id)) {
          if (todaysMenuIds.length < 5) {
            todaysMenuIds.push(item.id);
          } else {
            const zeroStockIdx = todaysMenuIds.findIndex(id => {
              const b = bentoMaster.find(x => x.id === id);
              return !b || b.stock <= 0;
            });
            if (zeroStockIdx >= 0) {
              todaysMenuIds[zeroStockIdx] = item.id;
            }
          }
          saveTodaysMenu();
        }

        saveMaster();
        renderAll();
        closeAddLotModal();
        showToast(`🚚 『${escHtml(item.name)}』に ${expDate} 期限 ${qty}食 の新規入荷分を追加・保存しました！`, 'success');
      }
    });
  }

  // Escapeキー押下でモーダルを閉じる（誤タップ防止のため背景クリックでは閉じない）

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      document.querySelectorAll('.modal-overlay.active').forEach(m => m.classList.remove('active'));
    }
  });
}

function openEditBentoModal(id) {
  const modal = document.getElementById('bentoEditModal');
  const title = document.getElementById('bentoModalTitle');
  const deleteBtn = document.getElementById('deleteCurrentBentoBtn');

  if (id) {
    const item = bentoMaster.find(b => b.id === id);
    if (item) {
      ensureBentoLots(item);
      title.textContent = 'お弁当・在庫・入荷管理';
      document.getElementById('editBentoId').value = item.id;
      document.getElementById('bentoNameInput').value = item.name;
      document.getElementById('bentoCategoryInput').value = item.category;
      document.getElementById('bentoIconInput').value = item.icon || '🍱';
      document.getElementById('bentoDescInput').value = item.desc || '';
      const _pe = document.getElementById('bentoPriceInput'); if (_pe) _pe.value = getBentoPrice(item);

      tempModalLots = JSON.parse(JSON.stringify(item.lots || []));

      deleteBtn.style.display = 'inline-flex';
      if (item.isHidden) {
        deleteBtn.textContent = '👁️ 非表示を解除して再表示';
        deleteBtn.className = 'btn btn-outline';
        deleteBtn.style.borderColor = '#10b981';
        deleteBtn.style.color = '#059669';
      } else {
        deleteBtn.textContent = '🙈 このお弁当を非表示にする';
        deleteBtn.className = 'btn btn-outline-danger';
        deleteBtn.style.borderColor = '#ffc9c9';
        deleteBtn.style.color = '#e03131';
      }
      deleteBtn.onclick = () => toggleBentoHidden(item.id);
    }
  } else {
    title.textContent = '新しいお弁当の追加';
    document.getElementById('editBentoId').value = '';
    document.getElementById('bentoForm').reset();
    document.getElementById('bentoIconInput').value = '🍱';
    const _pe2 = document.getElementById('bentoPriceInput'); if (_pe2) _pe2.value = 500;

    tempModalLots = [
      { id: 'lot_init_1', type: 'STOCK', qty: 5, expDate: getOffsetDateStr(7) }
    ];

    deleteBtn.style.display = 'none';
    deleteBtn.onclick = null;
  }

  renderModalLotRows();
  modal.classList.add('active');
}

window.closeEditBentoModal = function() {
  const modal = document.getElementById('bentoEditModal');
  if (modal) modal.classList.remove('active');
};

let _savingBentoForm = false;
function handleSaveBentoForm(e) {
  e.preventDefault();
  if (_savingBentoForm) return;
  _savingBentoForm = true;
  try { handleSaveBentoFormInner(); } finally { setTimeout(() => { _savingBentoForm = false; }, 500); }
}
function handleSaveBentoFormInner() {
  const id = document.getElementById('editBentoId').value;
  const name = document.getElementById('bentoNameInput').value.trim();
  const category = document.getElementById('bentoCategoryInput').value;
  const icon = document.getElementById('bentoIconInput').value.trim() || '🍱';
  const desc = document.getElementById('bentoDescInput').value.trim();
  const priceVal = parseInt((document.getElementById('bentoPriceInput') || {}).value, 10);
  if (!name) { alert('お弁当名を入力してください'); return; }
  if (!Number.isInteger(priceVal) || priceVal <= 0 || priceVal > 100000) {
    alert('単価を正しく入力してください');
    return;
  }
  const price = priceVal;
  if (bentoMaster.some(b => String(b.id) !== String(id) && String(b.name).trim() === name)) {
    if (!confirm('同じ名前のお弁当が既にあります。このまま保存しますか？')) return;
  }
  const badLot = tempModalLots.find(l => l.qty > 0 && (!Number.isInteger(Number(l.qty)) || Number(l.qty) > 10000 ||
    !/^\d{4}-\d{2}-\d{2}$/.test(l.expDate || '') || isNaN(new Date(l.expDate + 'T00:00:00').getTime())));
  if (badLot) { alert('在庫ロットの数量・賞味期限を確認してください'); return; }

  const validLots = tempModalLots.filter(l => l.qty > 0 && l.expDate);
  validLots.sort((a, b) => new Date(a.expDate) - new Date(b.expDate));
  const newTotalStock = validLots.reduce((sum, l) => sum + (parseInt(l.qty, 10) || 0), 0);

  if (id) {
    const item = bentoMaster.find(b => b.id === id);
    if (item) {
      item.name = name;
      item.category = category;
      item.icon = icon;
      item.desc = desc;
      item.price = price;
      item.lots = validLots;
      item.stock = newTotalStock;
    }
  } else {
    const newId = 'b' + (Date.now());
    const newItem = {
      id: newId,
      name,
      category,
      icon,
      desc,
      price,
      lots: validLots,
      stock: newTotalStock
    };
    bentoMaster.push(newItem);
  }

  saveMaster();
  closeEditBentoModal();
  renderAll();
  showToast('お弁当・在庫明細を保存しました！', 'success');
}

window.toggleShowHiddenItems = function() {
  showHiddenItems = !showHiddenItems;
  const btn = document.getElementById('toggleShowHiddenBtn');
  if (btn) {
    if (showHiddenItems) {
      btn.textContent = '👁️ 非表示商品を含める: ON';
      btn.style.background = '#e6fcf5';
      btn.style.borderColor = '#20c997';
      btn.style.color = '#0ca678';
    } else {
      btn.textContent = '👁️ 非表示商品を含める: OFF';
      btn.style.background = '#ffffff';
      btn.style.borderColor = '#ced4da';
      btn.style.color = '#495057';
    }
  }
  renderMasterSection();
  showToast(showHiddenItems ? '👁️ 非表示商品を含めて全件表示します' : '🙈 非表示商品をリストから隠します', 'info');
};

window.toggleBentoHidden = function(id) {
  const item = bentoMaster.find(b => b.id === id);
  if (!item) return;

  item.isHidden = !item.isHidden;

  if (item.isHidden) {
    todaysMenuIds = todaysMenuIds.filter(tId => tId !== id);
    autoReplaceSoldOutMenu();
    saveTodaysMenu();
  }

  saveMaster();
  closeEditBentoModal();
  renderAll();

  if (item.isHidden) {
    showToast(`🙈 『${escHtml(item.name)}』を非表示に設定しました`, 'info');
  } else {
    showToast(`👁️ 『${escHtml(item.name)}』の非表示を解除し、通常表示に戻しました`, 'success');
  }
};

function showToast(message, type = 'info') {
  const container = document.getElementById('toastContainer');
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.textContent = message;

  container.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    setTimeout(() => toast.remove(), 300);
  }, 2600);
}

// ─── 端末間同期（ページ開いた時・フォーカス切替時・Supabase Realtime変更検知時） ───
let bentoRealtimeChannel = null;

async function initSupabaseRealtime() {
  try {
    const SB = await getAuthenticatedSupabaseClient();
    if (!SB) return;
    if (bentoRealtimeChannel) {
      SB.removeChannel(bentoRealtimeChannel);
    }
    bentoRealtimeChannel = SB.channel('bento_sync_channel')
      .on('postgres_changes', { event: '*', schema: 'public', table: '設定' }, () => {
        syncFromSupabase();
      })
      .subscribe();
  } catch(e) {}
}

initSupabaseRealtime();

// 画面再表示・フォーカス時に最新情報を取得
window.addEventListener('focus', function() {
  syncFromSupabase();
});

document.addEventListener('visibilitychange', function() {
  if (!document.hidden) syncFromSupabase();
});

// ─── 過去の注文履歴手動登録モーダル ───
window.openAddPastOrderModal = function() {
  const modal = document.getElementById('addPastOrderModal');
  if (!modal) return;

  const dateInput = document.getElementById('pastOrderDateInput');
  const userSelect = document.getElementById('pastOrderUserSelect');
  const bentoSelect = document.getElementById('pastOrderBentoSelect');

  // 日付の初期値を前日に設定
  const yest = new Date();
  yest.setDate(yest.getDate() - 1);
  const yestStr = `${yest.getFullYear()}-${String(yest.getMonth() + 1).padStart(2, '0')}-${String(yest.getDate()).padStart(2, '0')}`;
  if (dateInput) dateInput.value = yestStr;

  // 利用者セレクトボックスを生成
  if (userSelect) {
    userSelect.innerHTML = '<option value="">-- 対象者を選択してください --</option>';
    porteUsers.forEach(u => {
      const opt = document.createElement('option');
      opt.value = u.id;
      opt.textContent = `${u.name} (${u.type || '通所'})`;
      userSelect.appendChild(opt);
    });
  }

  // お弁当セレクトボックスを生成（カテゴリごとにグループ化）
  if (bentoSelect) {
    bentoSelect.innerHTML = '<option value="">-- 注文したお弁当を選択してください --</option>';
    bentoMaster.forEach(b => {
      const opt = document.createElement('option');
      opt.value = b.id;
      opt.textContent = `${b.icon || '🍱'} ${b.name} (${b.category || '一般'})`;
      bentoSelect.appendChild(opt);
    });
  }

  modal.classList.add('active');
};

window.closeAddPastOrderModal = function() {
  const modal = document.getElementById('addPastOrderModal');
  if (modal) modal.classList.remove('active');
};

let _savingPastOrder = false;
window.savePastOrder = async function() {
  if (_savingPastOrder) { showToast('⏳ 保存中です。終わるまでお待ちください', 'info'); return; }
  _savingPastOrder = true;
  try { await savePastOrderInner(); } finally { _savingPastOrder = false; }
};
async function savePastOrderInner() {
  const dateInput = document.getElementById('pastOrderDateInput');
  const userSelect = document.getElementById('pastOrderUserSelect');
  const bentoSelect = document.getElementById('pastOrderBentoSelect');

  const dateVal = dateInput ? dateInput.value : '';
  const userId = userSelect ? userSelect.value : '';
  const bentoId = bentoSelect ? bentoSelect.value : '';

  if (!dateVal || !/^\d{4}-\d{2}-\d{2}$/.test(dateVal) || isNaN(new Date(dateVal + 'T00:00:00').getTime())) {
    showToast('⚠️ 注文日を正しく選択してください。', 'warning');
    return;
  }
  if (dateVal > getTodayKey()) {
    showToast('⚠️ 未来の日付には登録できません。', 'warning');
    return;
  }
  if (!userId) {
    showToast('⚠️ ご利用者様・スタッフを選択してください。', 'warning');
    return;
  }
  if (!bentoId) {
    showToast('⚠️ お弁当を選択してください。', 'warning');
    return;
  }

  const user = porteUsers.find(u => String(u.id).trim() === String(userId).trim());
  const bento = bentoMaster.find(b => String(b.id) === String(bentoId));

  if (!user || !bento) {
    showToast('⚠️ 選択データが見つかりませんでした。', 'warning');
    return;
  }

  const existingDay = dailyOrders[dateVal];
  if (existingDay && Array.isArray(existingDay.orders) &&
      existingDay.orders.some(o => String(o.userId) === String(user.id) && (o.slotIndex || 0) === 0)) {
    showToast('⚠️ この日・この人の注文は既に登録されています（二重登録はしていません）。', 'warning');
    return;
  }
  if (!bento.stock || bento.stock <= 0) {
    if (!confirm('このお弁当の在庫がありません。在庫を減らさずに注文だけ登録しますか？')) return;
  }
  const parts = dateVal.split('-');
  const dateLabel = (parts.length === 3) ? `${parseInt(parts[1], 10)}/${parseInt(parts[2], 10)} 12:00` : dateVal;

  // 1. orderHistory に追加（重複がなければ先頭に追加）
  const newHistId = 'ord_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4);
  orderHistory.unshift({
    id: newHistId,
    date: dateLabel,
    dateKey: dateVal,
    userId: user.id,
    userName: user.name,
    slotIndex: 0,
    slotName: '1食目',
    bentoId: bento.id,
    bentoName: bento.name,
    category: bento.category
  });

  // 2. dailyOrders[dateVal] に反映
  if (!dailyOrders[dateVal]) {
    dailyOrders[dateVal] = {
      status: 'CONFIRMED',
      confirmedAt: `${dateVal} 12:00 (過去分手動登録)`,
      orders: []
    };
  }
  if (!Array.isArray(dailyOrders[dateVal].orders)) {
    dailyOrders[dateVal].orders = [];
  }
  dailyOrders[dateVal].orders.push({
    userId: user.id,
    userName: user.name,
    slotIndex: 0,
    slotName: '1食目',
    bentoId: bento.id,
    bentoName: bento.name,
    category: bento.category
  });
  dailyOrders[dateVal].status = 'CONFIRMED';

  // 3. 在庫のFIFO減算
  deductBentoStockFIFO(bento, 1);

  // 4. Supabaseおよびローカルに即座に同期保存
  saveOrderHistory();
  saveDailyOrders();
  saveMaster();

  closeAddPastOrderModal();
  renderAll();
  showToast(`🎉 ${dateVal} の注文（${escHtml(user.name)}様：${bento.name}）を履歴に登録・共有しました！`, 'success');
};
