// ═══════════════════════════════════════════════════════
// supabase-adapter.js — GAS互換アダプター
// google.script.run.XXX() を Supabase REST API に変換
// ═══════════════════════════════════════════════════════

// ── REST ヘルパー ─────────────────────────────────────

async function sbFetch(path, opts) {
  opts = opts || {};
  var url = SUPABASE_URL + '/rest/v1/' + path;
  var method = opts.method || 'GET';
  // Authorizationはログインセッションのトークン（anonキーはapikeyのみ）。
  // セッションが無ければ sessionHeaders が例外にし、anon送信には落とさない。
  if (!window.HitotsugiAuth || !window.HitotsugiAuth.sessionHeaders) {
    throw new Error('ログイン情報が取得できません。再度ログインしてください');
  }
  var baseHeaders = await window.HitotsugiAuth.sessionHeaders({
    'Content-Type':  'application/json',
    'Prefer':        opts.prefer || 'return=representation'
  });
  function doFetch(headers) {
    return fetch(url, {
      method:  method,
      headers: headers,
      body:    opts.body    || undefined
    }).then(function(r) {
      if (r.status === 204) return null;
      return r.json().then(function(d) {
        if (!r.ok) throw new Error(sbErrorMessage(d));
        return d;
      }, function() {
        if (!r.ok) throw new Error('通信エラー（HTTP ' + r.status + '）');
        return null;
      });
    });
  }
  if (method !== 'GET') return doFetch(baseHeaders);

  // 件数上限対策: Supabase RESTは既定で最大1000件しか返さないため、
  // Rangeヘッダーで1000件ずつ全件取得する（途中失敗時は部分結果を返さず例外）。
  // URLに limit=1000以下 が明示されている取得（1件確認等）は1回だけ。
  // limit が1000超の場合はその件数までページングする。offset指定は使わない前提。
  var limitMatch = String(path).match(/[?&]limit=(\d+)/);
  var explicitLimit = limitMatch ? parseInt(limitMatch[1], 10) : null;
  if (explicitLimit !== null && explicitLimit <= 1000) {
    var h1 = Object.assign({}, baseHeaders, { 'Range-Unit': 'items', 'Range': '0-999' });
    return doFetch(h1);
  }
  var PAGE = 1000, MAX_ROWS = 100000;
  var all = [], offset = 0;
  function nextPage() {
    var headers = Object.assign({}, baseHeaders, {
      'Range-Unit': 'items',
      'Range': offset + '-' + (offset + PAGE - 1)
    });
    return doFetch(headers).then(function(rows) {
      if (!Array.isArray(rows)) return rows; // 配列でない応答はそのまま返す
      all = all.concat(rows);
      if (explicitLimit !== null && all.length >= explicitLimit) {
        return all.slice(0, explicitLimit);
      }
      if (rows.length < PAGE) return all;
      offset += PAGE;
      if (all.length > MAX_ROWS) {
        throw new Error('件数が多すぎるため取得を中止しました（' + all.length + '件）');
      }
      return nextPage();
    });
  }
  return nextPage();
}

// RLS・権限エラーを「ログイン期限切れ」と誤誘導しないための文言変換
function sbErrorMessage(d) {
  var msg = (d && (d.message || d.hint || d.details)) || '';
  var code = (d && d.code) || '';
  if (code === '42501' || /row-level security|permission denied/i.test(msg)) {
    return '権限がないため保存できませんでした（この操作は管理者だけができます）';
  }
  if (/JWT|invalid token|token.*expired/i.test(msg)) {
    return 'ログインの有効期限が切れています。再度ログインしてください';
  }
  if (msg) return code ? msg + '（' + code + '）' : msg;
  return JSON.stringify(d);
}

// 更新・削除・登録の影響件数確認。RLSで0件になった場合に成功扱いしない。
function sbAssertAffected(rows) {
  if (Array.isArray(rows) && rows.length === 0) {
    throw new Error('権限がないため保存できませんでした（対象が見つからないか、更新・削除の権限がありません）');
  }
  return rows;
}

function sbGet(table, query)   { return sbFetch(table + (query ? '?' + query : '')); }
function sbPost(table, body)   {
  return sbFetch(table, { method:'POST', body:JSON.stringify(body) }).then(function(rows) {
    var sent = Array.isArray(body) ? body.length : 1;
    if (sent > 0) sbAssertAffected(rows);
    return rows;
  });
}
// opts.allowZero=true のときだけ0件を許す（関連データ削除など、無いのが正常な場合）
function sbPatch(table, query, body, opts) {
  return sbFetch(table + '?' + query, { method:'PATCH', body:JSON.stringify(body), prefer:'return=representation' })
    .then(function(rows) { return (opts && opts.allowZero) ? rows : sbAssertAffected(rows); });
}
function sbDelete(table, query, opts) {
  return sbFetch(table + '?' + query, { method:'DELETE', prefer:'return=representation' })
    .then(function(rows) { return (opts && opts.allowZero) ? rows : sbAssertAffected(rows); });
}
// settings の upsert（merge-duplicates）。0件なら権限不足として失敗にする
function sbUpsertSetting(key, value) {
  return sbFetch('settings', {
    method: 'POST',
    body: JSON.stringify({ key: key, value: value }),
    prefer: 'resolution=merge-duplicates,return=representation'
  }).then(sbAssertAffected);
}

// ── JST日付ユーティリティ ─────────────────────────────

function todayJST() {
  var d = new Date();
  var jst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
  return jst.toISOString().split('T')[0];
}

function nowJST() {
  var d = new Date();
  var jst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
  return jst.toISOString().replace('Z', '+09:00');
}

// レジ保存分の日時をISO（JST壁時計＋09:00）に統一する。
// 旧形式 'YYYY/MM/DD HH:mm:ss'（送信キューに残っている分）もここで変換する。
function normalizeRegiTimestamp(ts) {
  if (!ts) return nowJST();
  var str = String(ts).trim();
  var m = str.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (m) {
    var pad = function(n) { return String(n).padStart(2, '0'); };
    return m[1] + '-' + pad(m[2]) + '-' + pad(m[3]) + 'T' + pad(m[4]) + ':' + m[5] + ':' + (m[6] || '00') + '+09:00';
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(str)) return str;
  var d = new Date(str);
  if (!isNaN(d.getTime())) {
    var jst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
    return jst.toISOString().replace('Z', '+09:00');
  }
  return nowJST();
}

// 既存行の読み取り互換: ISO形式（YYYY-MM-DD...）と旧形式（YYYY/MM/DD...）の両方を拾う
function orderItemsDateQuery(dateStr, select) {
  var d = String(dateStr).replace(/\//g, '-');
  var slash = d.replace(/-/g, '/');
  var orCond = '(ts.like.' + d + '*,ts.like.' + slash + '*)';
  return 'select=' + select + '&or=' + encodeURIComponent(orCond) + '&order=id.asc';
}

// ── run1 / run2 互換 ──────────────────────────────────
// Page.html の run1('funcName', arg) / run2('funcName', a, b) を
// そのまま置き換えられるよう同名インターフェースを提供

function run1(fn, a) {
  try {
    if (!GAS || typeof GAS[fn] !== 'function') {
      return Promise.reject(new Error('GAS.' + fn + ' が定義されていません。ブラウザのキャッシュをクリアして再読み込みしてください。'));
    }
    return GAS[fn](a);
  } catch (e) {
    return Promise.reject(e);
  }
}
function run2(fn, a, b) {
  try {
    if (!GAS || typeof GAS[fn] !== 'function') {
      return Promise.reject(new Error('GAS.' + fn + ' が定義されていません。ブラウザのキャッシュをクリアして再読み込みしてください。'));
    }
    return GAS[fn](a, b);
  } catch (e) {
    return Promise.reject(e);
  }
}

// google.script.run 互換オブジェクト（admin.html / regi.html用）
var gas_successHandler = null;
var gas_failureHandler = function(e) { console.error('GAS error:', e); };

// ── GasProxy クラス定義 ──────────────────────────────
function GasProxy() {
  this._success = null;
  this._failure = function(e) { console.error(e); };
}
GasProxy.prototype.withSuccessHandler = function(fn) {
  this._success = fn; return this;
};
GasProxy.prototype.withFailureHandler = function(fn) {
  this._failure = fn; return this;
};
(function() {
  var fns = [
    'getAllData','updateProduct','addProduct','updateStock',
    'addRestock','applyRestock','saveImageData','updateImg','updateImgUrl',
    'saveSortOrder','getSuppliers','addSupplier','updateSupplier',
    'deleteSupplier','getOrders','saveOrder','deleteOrder',
    'receiveOrderItem','revertOrderItem','sendFaxEmail','getSettings','saveSettings',
    'saveRegiDefaults','getTodaySalesData','saveOrderFromRegi',
    'getSummaryData','saveClosingData','getDetailByDate','getLatestOrderDate',
    'invalidateDetailRow','invalidateOrderCode','updateDetailRow','getSavingsData',
    'addSavingsRow','updateSavingsRow','deleteSavingsRow','testConnection','getProductsForBarcode','updateProductBarcode',
    'getCategories','saveCategory','deleteCategory',
    'getMakers','saveMakers',
    'getShoppingList','saveShoppingList',
    'getPettyCashData','addPettyCashRow','deletePettyCashRow',
    'getProductSuppliers','saveProductSupplier','deleteProductSupplier','getAllProductSuppliers',
    'updateRestock','updateRestockStatus','deleteRestock','setAllStockToTen','deleteProduct'
  ];
  fns.forEach(function(name) {
    GasProxy.prototype[name] = function(arg1, arg2) {
      var self = this;
      GAS[name](arg1, arg2)
        .then(function(res) { if (self._success) self._success(res); })
        .catch(function(e)  { if (self._failure) self._failure(e);  });
    };
  });
})();

// google.script.run 互換オブジェクト
// google.script.run.withSuccessHandler(fn).someFunc(arg) の形で使える
var google = {
  script: {
    get run() { return new GasProxy(); }
  }
};

// ── GAS関数の実体（全て Promise を返す） ─────────────

var GAS = {};

// ─ testConnection ─
GAS.testConnection = function() {
  return sbGet('products', 'select=id&limit=1')
    .then(function() { return { ok: true, message: 'Supabase接続OK' }; });
};

// ─ getAllData ─
GAS.getAllData = function() {
  return Promise.all([
    sbGet('products', 'select=id,name,name_kana,cat,stock,min,price,sell_price,unit,exp,buy_price,buy_qty,memo,status,sort_order,maker,barcode,img_url&order=sort_order.asc,id.asc'),
    sbGet('restock',  'select=*&order=id.desc'),
    sbGet('suppliers', 'select=*&order=id.asc'),
    sbGet('product_suppliers', 'select=*&order=id.asc'),
    sbGet('settings', 'key=eq.supplierColors&select=value'),
    sbGet('settings', 'key=eq.shoppingList&select=value')
  ]).then(function(results) {
    var products = (results[0] || []).map(function(p) {
      return {
        id:        p.id,
        name:      p.name      || '',
        name_kana: p.name_kana || '',
        maker:     p.maker     || '',
        barcode:   p.barcode   || '',
        cat:       p.cat       || 'その他',
        stock:     p.stock     || 0,
        min:       p.min       || 5,
        price:      p.price      || 0,
        sell_price: p.sell_price || 0,
        unit:      p.unit      || '個',
        exp:       p.exp       || '',
        img:       p.img       || null,
        img_url:   p.img_url   || null,
        buy_price: p.buy_price || 0,
        buy_qty:   p.buy_qty   || 0,
        memo:      p.memo      || '',
        status:    p.status    || 'active'
      };
    });
    var restock = (results[1] || []).map(function(r) {
      return {
        id:         r.id,
        nm:         r.nm         || '',
        iri:        r.iri        || 0,
        price:      r.buy_price  || 0,
        tanka:      r.tanka      || 0,
        sell:       r.sell       || 0,
        d:          r.d          || '',
        status:     r.status     || 'done',
        productId:  r.product_id || 0,
        applied_at: r.applied_at || '',
        date:       r.applied_at ? String(r.applied_at).slice(0, 10) : ''
      };
    });
    var colMap = {};
    try {
      if (results[4] && results[4][0] && results[4][0].value) {
        colMap = JSON.parse(results[4][0].value);
      }
    } catch(e) {}
    var suppliers = (results[2] || []).map(function(r) {
      var c = colMap[String(r.id)] || colMap[r.name] || '';
      return { id:r.id, name:r.name||'', fax:r.fax||'', tel:r.tel||'', address:r.address||'', memo:r.memo||'', color:c };
    });
    var productSuppliers = results[3] || [];
    var shoppingList = null;
    try {
      if (results[5] && results[5][0] && results[5][0].value !== undefined && results[5][0].value !== null) {
        var parsedShop = JSON.parse(results[5][0].value);
        shoppingList = Array.isArray(parsedShop) ? parsedShop : [];
      }
    } catch(e) { shoppingList = []; }
    return { products: products, restock: restock, suppliers: suppliers, productSuppliers: productSuppliers, shoppingList: shoppingList };
  });
};

// ─ updateProduct ─
GAS.updateProduct = function(p) {
  var body = {};
  if (p.name      !== undefined) body.name      = p.name;
  if (p.name_kana !== undefined) body.name_kana = p.name_kana;
  if (p.maker     !== undefined) body.maker      = p.maker;
  if (p.barcode   !== undefined) body.barcode   = p.barcode;
  if (p.cat       !== undefined) body.cat        = p.cat;
  if (p.stock      !== undefined) body.stock      = Number(p.stock);
  if (p.min       !== undefined) body.min        = Number(p.min);
  if (p.price      !== undefined) body.price      = Number(p.price);
  if (p.sell_price !== undefined) body.sell_price = Number(p.sell_price);
  if (p.unit      !== undefined) body.unit       = p.unit;
  if (p.exp       !== undefined) body.exp        = p.exp || null;
  if (p.buy_price !== undefined) body.buy_price  = Number(p.buy_price);
  if (p.buy_qty   !== undefined) body.buy_qty    = Number(p.buy_qty);
  if (p.memo      !== undefined) body.memo       = p.memo;
  if (p.status    !== undefined) body.status     = p.status;
  if (p.img_url   !== undefined) body.img_url    = p.img_url || null;
  if (p.img       !== undefined) body.img        = p.img || null;
  return sbPatch('products', 'id=eq.' + p.id, body)
    .then(function() { return { ok: true }; });
};

// ─ addProduct ─
GAS.addProduct = function(p) {
  var body = {
    name:      p.name      || '',
    name_kana: p.name_kana || '',
    maker:     p.maker     || '',
    barcode:   p.barcode   || '',
    cat:       p.cat       || 'その他',
    stock:     Number(p.stock)     || 0,
    min:       Number(p.min)       || 5,
    price:     Number(p.price)      || 0,
    sell_price:Number(p.sell_price) || Number(p.price) || 0,
    unit:      p.unit      || '個',
    exp:       p.exp       || null,
    buy_price: Number(p.buy_price) || 0,
    buy_qty:   Number(p.buy_qty)   || 0,
    memo:      p.memo      || '',
    status:    p.status    || 'active',
    sort_order: 9999
  };
  return sbPost('products', body).then(function(res) {
    var row = Array.isArray(res) ? res[0] : res;
    return { ok: true, id: row.id };
  });
};

// ─ updateStock ─
GAS.updateStock = function(id, stock) {
  return sbPatch('products', 'id=eq.' + id, { stock: Number(stock) })
    .then(function() { return { ok: true }; });
};

// ─ setAllStockToTen ─
GAS.setAllStockToTen = function() {
  return sbPatch('products', 'id=gt.0', { stock: 10 })
    .then(function() { return { ok: true }; });
};

// ─ addRestock ─
// ロット（restock）を先に保存し、商品マスタ更新は後から行う。
// 商品マスタ更新が権限等で失敗してもロットは残し、productUpdateError で
// 呼び出し側へ伝える（失敗扱いにして再保存させるとロットが二重になるため）。
// r.iri / r.buy_price … ロットの総個数 / 総額
// r.buy_qty / r.buy_price_per_pack … 商品マスタ用の1箱あたり入数 / 1箱分金額
GAS.addRestock = function(r) {
  var restockBody = {
    product_id: Number(r.productId),
    nm:         r.nm        || '',
    iri:        Number(r.iri)       || 0,
    buy_price:  Number(r.buy_price) || 0,
    tanka:      Number(r.tanka)     || 0,
    sell:       Number(r.sell)      || 0,
    d:          (r.d !== undefined && r.d !== null && r.d !== '') ? r.d : null,
    applied_at: r.applied_at || r.date || null,
    status:     'pending'
  };

  return sbPost('restock', restockBody)
    .then(function(res) {
      var created = Array.isArray(res) ? res[0] : res;
      var pUpdate = {};
      var perPackPrice = (r.buy_price_per_pack !== undefined && r.buy_price_per_pack !== null)
        ? Number(r.buy_price_per_pack) : Number(r.buy_price);
      var perPackQty = (r.buy_qty !== undefined && r.buy_qty !== null)
        ? Number(r.buy_qty) : Number(r.iri);
      if (perPackPrice > 0) pUpdate.buy_price = perPackPrice;
      if (perPackQty > 0)   pUpdate.buy_qty   = perPackQty;
      if (r.sell && Number(r.sell) > 0) {
        pUpdate.sell_price = Number(r.sell);
        pUpdate.price      = Number(r.sell);
      }
      var updatePromise = Object.keys(pUpdate).length > 0
        ? sbPatch('products', 'id=eq.' + r.productId, pUpdate)
        : Promise.resolve();
      return updatePromise
        .then(function() {
          // candidate → active 昇格チェック（失敗してもロット保存は成功扱い）
          return sbGet('products', 'id=eq.' + r.productId + '&select=status')
            .then(function(rows) {
              if (rows && rows[0] && rows[0].status === 'candidate') {
                return sbPatch('products', 'id=eq.' + r.productId, { status: 'active' });
              }
            });
        })
        .then(function() { return { ok: true, data: created }; })
        .catch(function(err) {
          return { ok: true, data: created, productUpdateError: (err && err.message) || String(err) };
        });
    });
};

// ─ applyRestock ─
GAS.applyRestock = function(restockId) {
  return sbGet('restock', 'id=eq.' + restockId + '&select=*')
    .then(function(rows) {
      if (!rows || !rows[0]) throw new Error('仕入れ履歴が見つかりません');
      var r = rows[0];
      // 在庫加算・価格情報更新
      return sbGet('products', 'id=eq.' + r.product_id + '&select=stock,status')
        .then(function(prows) {
          var p = prows && prows[0];
          if (!p) throw new Error('商品が見つかりません');
          var newStock  = (p.stock || 0) + (r.iri || 0);
          var pUpdate   = { stock: newStock };
          if (p.status === 'hidden' || p.status === 'candidate') pUpdate.status = 'active';
          if (r.d) pUpdate.exp = r.d;
          // ロットの総額・総個数を商品マスタの1箱分金額・入数として書き戻さない
          if (r.sell) {
            pUpdate.sell_price = Number(r.sell);
            pUpdate.price      = Number(r.sell);
          }
          return sbPatch('products', 'id=eq.' + r.product_id, pUpdate);
        })
        .then(function() {
          return sbPatch('restock', 'id=eq.' + restockId, {
            status:     'done',
            applied_at: nowJST()
          });
        })
        .then(function() { return { ok: true }; });
    });
};

// ─ updateRestock ─
GAS.updateRestock = function(r) {
  var bp = Number(r.buy_price !== undefined ? r.buy_price : r.price) || 0;
  var iri = Number(r.iri) || 0;
  var tanka = (bp > 0 && iri > 0) ? bp / iri : 0;
  var body = {
    nm:        r.nm,
    iri:       iri,
    buy_price: bp,
    tanka:     tanka,
    sell:      Number(r.sell) || 0,
    d:         r.d || null
  };
  var dateVal = r.applied_at || r.date;
  if (dateVal) {
    body.applied_at = dateVal;
  }

  return sbPatch('restock', 'id=eq.' + r.id, body)
    .catch(function(err) {
      if (err && err.message && err.message.includes('PGRST204')) {
        delete body.applied_at;
        return sbPatch('restock', 'id=eq.' + r.id, body);
      }
      throw err;
    })
    .then(function() { return { ok: true }; });
};

// ─ updateRestockStatus ─
GAS.updateRestockStatus = function(id, status) {
  return sbPatch('restock', 'id=eq.' + id, { status: status })
    .then(function() { return { ok: true }; });
};

// ─ deleteRestock ─
GAS.deleteRestock = function(id) {
  return sbDelete('restock', 'id=eq.' + id).then(function() { return { ok: true }; });
};



// ─ getProductImgs（バッチ取得・ページ単位） ─
GAS.getProductImgsBatch = function(ids) {
  var idStr = 'id=in.(' + ids.join(',') + ')';
  return sbGet('products', idStr + '&select=id,img_url').then(function(rows) {
    var map = {};
    (rows || []).forEach(function(r) { map[r.id] = r.img_url || null; });
    return map;
  });
};
// ─ getProductImg（詳細表示時に個別取得） ─
GAS.getProductImg = function(id) {
  return sbGet('products', 'id=eq.' + id + '&select=img_url').then(function(rows) {
    return rows && rows[0] ? rows[0].img_url : null;
  });
};
// ─ saveImageData / updateImg ─
GAS.saveImageData = function(base64data, productId) {
  // Base64 → Blob に変換してStorageにアップロード
  var mime = 'image/jpeg';
  var b64 = base64data.replace(/^data:[^;]+;base64,/, '');
  try {
    var byteStr = atob(b64);
    var arr = new Uint8Array(byteStr.length);
    for (var i = 0; i < byteStr.length; i++) arr[i] = byteStr.charCodeAt(i);
    var blob = new Blob([arr], { type: mime });
  } catch(e) {
    return Promise.reject(new Error('画像変換エラー: ' + e.message));
  }
  var filename = productId + '.jpg';
  var storageUrl = SUPABASE_URL + '/storage/v1/object/product-images/' + encodeURIComponent(filename);
  // アップロードはログインセッションのトークンで送る（anonキー送信では
  // Storageポリシーで弾かれる）。セッションが無ければ例外→画面にエラー表示。
  if (!window.HitotsugiAuth || !window.HitotsugiAuth.sessionHeaders) {
    return Promise.reject(new Error('ログイン情報が取得できません。再度ログインしてください'));
  }
  return window.HitotsugiAuth.sessionHeaders({
    'Content-Type': mime,
    'x-upsert': 'true'
  }).then(function(headers) {
    return fetch(storageUrl, {
      method: 'POST',
      headers: headers,
      body: blob
    });
  }).then(function(res) {
    if (!res.ok) {
      return res.text().then(function(t) {
        var detail = t;
        try {
          var d = JSON.parse(t);
          detail = d.message || d.error || t;
        } catch (e) { /* JSONでなければ本文のまま */ }
        if (res.status === 401 || res.status === 403) {
          throw new Error('画像の保存権限がありません（職員以上でログインしてください）: ' + detail);
        }
        throw new Error('画像の保存に失敗しました（HTTP ' + res.status + '）: ' + detail);
      });
    }
    var publicUrl = SUPABASE_URL + '/storage/v1/object/public/product-images/' + encodeURIComponent(filename);
    return sbPatch('products', 'id=eq.' + productId, { img_url: publicUrl })
      .then(function() { return { ok: true, url: publicUrl }; })
      .catch(function(e) {
        // 画像ファイルは上がっているが img_url 保存で止まった場合。
        // 成功表示にはせず、再保存が必要なことを伝える。
        throw new Error('画像は保存できましたが、商品への紐付けに失敗しました。もう一度保存してください: '
          + (e && e.message ? e.message : e));
      });
  });
};
GAS.updateImg = function(id, img) {
  return sbPatch('products', 'id=eq.' + id, { img: img || null })
    .then(function() { return { ok: true }; });
};
GAS.updateImgUrl = function(data) {
  return sbPatch('products', 'id=eq.' + data.id, { img_url: data.img_url || null })
    .then(function() { return { ok: true }; });
};

// ─ saveSortOrder ─
GAS.saveSortOrder = function(orderArr) {
  var promises = orderArr.map(function(id, idx) {
    return sbPatch('products', 'id=eq.' + id, { sort_order: idx });
  });
  return Promise.all(promises).then(function() { return { ok: true }; });
};

// ─ getSupplierColors ─
GAS.getSupplierColors = function() {
  return sbGet('settings', 'key=eq.supplierColors&select=value').then(function(rows) {
    if (rows && rows.length > 0 && rows[0].value) {
      try { return JSON.parse(rows[0].value); } catch(e) { return {}; }
    }
    return {};
  });
};

// ─ saveSupplierColor ─
GAS.saveSupplierColor = function(supplierIdOrName, colorHex) {
  return GAS.getSupplierColors().then(function(map) {
    if (colorHex) {
      map[String(supplierIdOrName)] = colorHex;
    } else {
      delete map[String(supplierIdOrName)];
    }
    return sbUpsertSetting('supplierColors', JSON.stringify(map))
      .then(function() { return map; });
  });
};

// ─ getSuppliers ─
GAS.getSuppliers = function() {
  return Promise.all([
    sbGet('suppliers', 'select=*&order=id.asc'),
    sbGet('settings', 'key=eq.supplierColors&select=value')
  ]).then(function(res) {
    var rows = res[0] || [];
    var colMap = {};
    try {
      if (res[1] && res[1][0] && res[1][0].value) {
        colMap = JSON.parse(res[1][0].value);
      }
    } catch(e) {}
    return rows.map(function(r) {
      var c = colMap[String(r.id)] || colMap[r.name] || '';
      return { id:r.id, name:r.name||'', fax:r.fax||'', tel:r.tel||'', address:r.address||'', memo:r.memo||'', color:c };
    });
  });
};

// ─ addSupplier ─
GAS.addSupplier = function(s) {
  return sbPost('suppliers', { name:s.name||'', fax:s.fax||'', tel:s.tel||'', address:s.address||'', memo:s.memo||'' })
    .then(function(res) {
      var r = Array.isArray(res)?res[0]:res;
      if (s.color) {
        var colorSaves = [GAS.saveSupplierColor(r.id, s.color)];
        if (s.name) colorSaves.push(GAS.saveSupplierColor(s.name, s.color));
        return Promise.all(colorSaves).then(function() { return { ok:true, id:r.id }; })
          .catch(function(e) { throw new Error('仕入れ先は登録しましたが、色の保存に失敗しました: ' + (e.message || e)); });
      }
      return { ok:true, id:r.id };
    });
};

// ─ updateSupplier ─
GAS.updateSupplier = function(s) {
  return sbPatch('suppliers', 'id=eq.' + s.id, { name:s.name, fax:s.fax, tel:s.tel, address:s.address, memo:s.memo })
    .then(function() {
      if (s.color !== undefined) {
        var colorSaves = [GAS.saveSupplierColor(s.id, s.color)];
        if (s.name) colorSaves.push(GAS.saveSupplierColor(s.name, s.color));
        return Promise.all(colorSaves).then(function() { return { ok:true }; })
          .catch(function(e) { throw new Error('仕入れ先は更新しましたが、色の保存に失敗しました: ' + (e.message || e)); });
      }
      return { ok:true };
    });
};

// ─ deleteSupplier ─
GAS.deleteSupplier = function(id) {
  return sbDelete('suppliers', 'id=eq.' + id).then(function() { return { ok:true }; });
};

// ─ getOrders ─
GAS.getOrders = function() {
  return sbGet('purchase_orders', 'select=*&order=id.desc').then(function(rows) {
    return (rows || []).map(function(r) {
      return {
        id:            r.id,
        order_id:      r.order_id,
        date:          r.date          || '',
        supplier_name: r.supplier_name || '',
        product_id:    r.product_id    || 0,
        product_name:  r.product_name  || '',
        buy_price:     r.buy_price     || 0,
        buy_qty:       r.buy_qty       || 0,
        order_qty:     r.order_qty     || 0,
        unit:          r.unit          || '個',
        status:        r.status        || 'pending',
        memo:          r.memo          || ''
      };
    });
  });
};

// ─ saveOrder ─
GAS.saveOrder = function(data) {
  // order_id はmax+1で採番
  return sbGet('purchase_orders', 'select=order_id&order=order_id.desc&limit=1')
    .then(function(rows) {
      var nextOrderId = rows && rows[0] ? (rows[0].order_id + 1) : 1;
      var items = data.items || [];
      var bodies = items.map(function(item) {
        return {
          order_id:      nextOrderId,
          date:          data.date          || todayJST(),
          supplier_name: data.supplier_name || '',
          product_id:    Number(item.product_id)  || null,
          product_name:  item.product_name  || '',
          buy_price:     Number(item.buy_price)    || 0,
          buy_qty:       Number(item.buy_qty)      || 0,
          order_qty:     Number(item.order_qty)    || 0,
          unit:          item.unit          || '個',
          status:        'pending',
          memo:          item.memo          || ''
        };
      });
      return sbPost('purchase_orders', bodies);
    })
    .then(function(res) {
      var r = Array.isArray(res) ? res[0] : res;
      return { ok:true, order_id: r ? r.order_id : 1 };
    });
};

// ─ deleteOrder ─
GAS.deleteOrder = function(orderId) {
  return sbDelete('purchase_orders', 'order_id=eq.' + orderId)
    .then(function() { return { ok:true }; });
};

// ─ revertOrderItem ─
GAS.revertOrderItem = function(itemId) {
  return sbPatch('purchase_orders', 'id=eq.' + itemId, { status: 'pending' })
    .then(function() { return { ok: true }; });
};

// ─ receiveOrderItem ─
GAS.receiveOrderItem = function(arg) {
  var itemId, opts;
  if (Array.isArray(arg)) { itemId = arg[0]; opts = arg[1] || {}; }
  else { itemId = arg; opts = {}; }

  return sbGet('purchase_orders', 'id=eq.' + itemId + '&select=*')
    .then(function(rows) {
      if (!rows || !rows[0]) throw new Error('見つかりません');
      var r = rows[0];
      if (r.status === 'received') throw new Error('既に入荷済みです');

      var buyPrice  = opts.buy_price  !== undefined ? Number(opts.buy_price)  : r.buy_price;
      var buyQty    = opts.buy_qty    !== undefined ? Number(opts.buy_qty)     : r.buy_qty;
      var orderQty  = opts.order_qty  !== undefined ? Number(opts.order_qty)   : r.order_qty;
      var exp       = opts.exp || '';
      var iri       = buyQty * orderQty;
      var tanka     = (buyPrice > 0 && buyQty > 0) ? buyPrice / buyQty : 0;
      var productId = r.product_id;

      // 発注をreceivedに
      return sbPatch('purchase_orders', 'id=eq.' + itemId, { status:'received' })
        .then(function() {
          if (!productId) return;
          var pUpd = {};
          if (buyPrice) pUpd.buy_price = buyPrice;
          if (buyQty)   pUpd.buy_qty   = buyQty;
          return sbGet('products', 'id=eq.' + productId + '&select=status,price')
            .then(function(prows) {
              var p = prows && prows[0];
              if (p && p.status === 'candidate') pUpd.status = 'active';
              if (Object.keys(pUpd).length) return sbPatch('products','id=eq.'+productId,pUpd);
            });
        })
        .then(function() {
          if (!productId) return;
          // 1ロットずつ仕入れ履歴に追加（pending状態）
          var rows = [];
          var restockName = r.product_name;
          if (r.supplier_name) {
            restockName += ' (' + r.supplier_name + ')';
          }
          for (var i = 0; i < orderQty; i++) {
            rows.push({
              product_id: productId,
              nm:         restockName,
              iri:        buyQty,
              buy_price:  buyPrice,
              tanka:      tanka,
              sell:       r.sell || 0,
              d:          exp || null,
              status:     'pending'
            });
          }
          return sbPost('restock', rows);
        })
        .then(function() { return { ok:true, nm:r.product_name, iri:iri }; });
    });
};

// ─ sendFaxEmail（未対応。送信していないことを失敗として返す） ─
GAS.sendFaxEmail = function(data) {
  return Promise.reject(new Error('FAX直接送信は未対応です。送信されていません。印刷してFAXしてください'));
};

// ─ getSettings ─
GAS.getSettings = function() {
  return sbGet('settings', 'select=*&order=key.asc').then(function(rows) {
    var map = {};
    (rows || []).forEach(function(r) { map[r.key] = r.value; });
    return {
      customButtons:    JSON.parse(map['customButtons']    || '[]'),
      customDiscounts:  JSON.parse(map['customDiscounts']  || '[]'),
      customCategories: JSON.parse(map['customCategories'] || 'null'),
      regiDefaults:     JSON.parse(map['regiDefaults']     || '{}')
    };
  });
};

// ─ saveSettings ─
GAS.saveSettings = function(customButtonsJson, customDiscountsJson, customCategoriesJson) {
  var btnStr      = typeof customButtonsJson   === 'string' ? customButtonsJson   : JSON.stringify(customButtonsJson);
  var discountStr = typeof customDiscountsJson  === 'string' ? customDiscountsJson  : JSON.stringify(customDiscountsJson);
  var promises = [
    sbUpsertSetting('customButtons', btnStr),
    sbUpsertSetting('customDiscounts', discountStr)
  ];
  if (customCategoriesJson !== undefined && customCategoriesJson !== null) {
    var catStr = typeof customCategoriesJson === 'string' ? customCategoriesJson : JSON.stringify(customCategoriesJson);
    promises.push(sbUpsertSetting('customCategories', catStr));
  }
  return Promise.all(promises).then(function() { return 'OK'; });
};

// ─ saveCategories ─
GAS.saveCategories = function(customCategoriesJson) {
  var catStr = typeof customCategoriesJson === 'string' ? customCategoriesJson : JSON.stringify(customCategoriesJson);
  return sbUpsertSetting('customCategories', catStr)
    .then(function() { return 'OK'; });
};

// ─ saveRegiDefaults ─
GAS.saveRegiDefaults = function(jsonStr) {
  return sbUpsertSetting('regiDefaults', jsonStr)
    .then(function() { return 'OK'; });
};

// ─ getCategories ─
GAS.getCategories = function() {
  return sbGet('categories', 'select=*&order=sort_order.asc,id.asc');
};

// ─ saveCategory ─
GAS.saveCategory = function(data) {
  if (data.id) {
    return sbPatch('categories', 'id=eq.' + data.id, { name: data.name, sort_order: data.sort_order })
      .then(function() { return { ok: true }; });
  } else {
    return sbPost('categories', [{ name: data.name, sort_order: data.sort_order }])
      .then(function() { return { ok: true }; });
  }
};

// ─ deleteCategory ─
GAS.deleteCategory = function(id) {
  return sbDelete('categories', 'id=eq.' + id)
    .then(function() { return { ok: true }; });
};

// ─ getMakers ─
GAS.getMakers = function() {
  return sbGet('settings', 'key=eq.makers&select=value').then(function(rows) {
    if (rows && rows[0] && rows[0].value) {
      try {
        return JSON.parse(rows[0].value);
      } catch(e) { return null; }
    }
    return null;
  });
};

// ─ saveMakers ─
GAS.saveMakers = function(makersArray) {
  var str = typeof makersArray === 'string' ? makersArray : JSON.stringify(makersArray);
  return sbUpsertSetting('makers', str).then(function() { return { ok: true }; });
};

// ─ getShoppingList ─
GAS.getShoppingList = function() {
  return sbGet('settings', 'key=eq.shoppingList&select=value').then(function(rows) {
    if (rows && rows[0] && rows[0].value !== undefined && rows[0].value !== null) {
      try {
        var parsed = JSON.parse(rows[0].value);
        return Array.isArray(parsed) ? parsed : [];
      } catch(e) { return []; }
    }
    return null;
  });
};

// ─ saveShoppingList ─
GAS.saveShoppingList = function(list) {
  var str = typeof list === 'string' ? list : JSON.stringify(Array.isArray(list) ? list : []);
  return sbUpsertSetting('shoppingList', str).then(function() { return { ok: true }; });
};

// ─ getProductsForBarcode ─
GAS.getProductsForBarcode = function() {
  return sbGet('products', 'select=id,name,barcode,price,sell_price&status=eq.active&order=id.asc')
    .then(function(rows) { return rows || []; });
};

// ─ updateProductBarcode ─
GAS.updateProductBarcode = function(productId, barcode) {
  return sbPatch('products', 'id=eq.' + productId, { barcode: barcode })
    .then(function() { return { ok: true }; });
};

// ─ getTodaySalesData ─
GAS.getTodaySalesData = function() {
  var today = todayJST();
  return sbGet('order_items',
    orderItemsDateQuery(today, 'order_code,label,qty,subtotal,status')
  ).then(function(rows) {
    var orderIds = {};
    var itemMap  = {};
    var total    = 0;
    (rows || []).forEach(function(r) {
      if (r.status === '無効') return;
      if ((r.label || '').indexOf('無料') >= 0) return;
      orderIds[r.order_code] = true;
      total += r.subtotal || 0;
      if (!itemMap[r.label]) itemMap[r.label] = { qty:0, subtotal:0 };
      itemMap[r.label].qty      += r.qty || 1;
      itemMap[r.label].subtotal += r.subtotal || 0;
    });
    var items = Object.keys(itemMap).map(function(k) {
      return { name:k, qty:itemMap[k].qty, subtotal:itemMap[k].subtotal };
    }).sort(function(a,b){ return b.subtotal - a.subtotal; });
    return { total:total, count:Object.keys(orderIds).length, items:items };
  });
};

// ─ saveOrderFromRegi ─
GAS.saveOrderFromRegi = function(jsonStr) {
  var payload = typeof jsonStr === 'string' ? JSON.parse(jsonStr) : jsonStr;
  var jst     = new Date(new Date().getTime() + 9*60*60*1000);
  var orderCode = jst.toISOString().replace(/[-:T]/g,'').slice(0,14) + '_' + Math.floor(Math.random()*1000);
  var ts        = normalizeRegiTimestamp(payload.timestamp);
  var deposit   = payload.received  || 0;
  var change    = payload.change    || 0;
  var items     = [
    ...(payload.orders    || []),
    ...(payload.free      || []),
    ...(payload.discounts || [])
  ];
  if (!items.length) {
    // 当たり券・割引券のみで商品なし（0円決済）の場合も1レコード保存
    items = [{ label: '（0円決済）', price: 0, qty: 1, subtotal: 0 }];
  }
  var bodies = items.map(function(item) {
    return {
      order_code: 'ID:' + orderCode,
      ts:         ts,
      label:      item.label,
      price:      item.price,
      qty:        item.qty || 1,
      subtotal:   item.subtotal !== undefined ? item.subtotal : item.price,
      deposit:    deposit,
      change:     change,
      status:     '有効'
    };
  });
  return sbPost('order_items', bodies).then(function() { return '保存完了'; });
};

// ─ getSummaryData ─
GAS.getSummaryData = function() {
  return sbGet('daily_summary', 'select=*&order=date.desc,id.desc').then(function(rows) {
    return (rows || []).map(function(r) {
      var fixed   = Number(r.fixed_cash)  || 0;
      var sales   = Number(r.sales_total) || 0;
      var actual  = Number(r.actual_cash) || 0;
      var diff    = Number(r.diff)        || 0;
      // レジにあるべき現金 = 固定準備金 + 売上合計
      var should  = fixed + sales;
      return {
        '日付':             r.date        || '',
        '販売場所':         r.location    || '',
        '今日の売上合計':   sales,
        '固定準備金':       fixed,
        'レジ内現金残高':   actual,
        'レジにあるべき現金': should,
        '銀行入金額':       0,
        '過不足':           diff,
        '備考':             r.memo        || '',
        '最終更新時刻':     r.closed_at   || '',
        rowNumber:          r.id
      };
    });
  });
};

// ─ saveClosingData ─
GAS.saveClosingData = function(payload) {
  var fixed  = Number(payload.fixedCash)   || 0;
  var sales  = Number(payload.salesTotal)  || 0;
  var actual = Number(payload.actualCash)  || 0;
  var diff   = actual - (fixed + sales);
  var body = {
    location:    payload.location   || '',
    sales_total: sales,
    actual_cash: actual,
    diff:        diff,
    memo:        payload.memo       || '',
    closed_at:   nowJST()
  };
  if (payload.fixedCash !== undefined) body.fixed_cash = fixed;

  if (payload.rowNumber) {
    return sbPatch('daily_summary', 'id=eq.' + payload.rowNumber, body)
      .then(function() { return '保存完了！(id:' + payload.rowNumber + ')'; });
  }
  // 日付で検索（アーカイブ繰越行は上書き対象にしない。繰越行しか無ければ新規行を作る）
  var date = (payload.date || '').replace(/-/g,'/');
  return sbGet('daily_summary', 'date=eq.' + date.replace(/\//g,'-') + '&select=id,memo&order=id.asc')
    .then(function(rows) {
      var target = (rows || []).filter(function(r) {
        return !/^前年繰越（\d{4}年末残高）$/.test(String(r.memo || ''));
      })[0];
      if (target) {
        return sbPatch('daily_summary', 'id=eq.' + target.id, body)
          .then(function() { return '保存完了！'; });
      }
      // 新規作成
      body.date = date.replace(/\//g,'-');
      return sbPost('daily_summary', body).then(function() { return '保存完了！'; });
    });
};

// ─ getLatestOrderDate ─
GAS.getLatestOrderDate = function() {
  return sbGet('order_items', 'select=ts&order=id.desc&limit=1').then(function(rows) {
    if (!rows || !rows.length || !rows[0].ts) return null;
    // ts先頭10文字が日付（旧形式 YYYY/MM/DD も YYYY-MM-DD に寄せる）
    return String(rows[0].ts).substring(0, 10).replace(/\//g, '-');
  });
};

// ─ getDetailByDate ─
GAS.getDetailByDate = function(searchDate) {
  var d = searchDate.replace(/\//g, '-');
  // tsはISO（JST壁時計）と旧形式（YYYY/MM/DD ...）が混在するため両方を前方一致で拾う
  return sbGet('order_items', orderItemsDateQuery(d, '*')).then(function(rows) {
    return (rows || []).map(function(r) {
      return [r.order_code, r.ts, r.label, r.price, r.qty, r.subtotal, r.deposit, r.change, r.status, r.id];
    });
  });
};

// ─ invalidateDetailRow ─
GAS.invalidateDetailRow = function(rowNumber) {
  return sbPatch('order_items', 'id=eq.' + rowNumber, { status:'無効' })
    .then(function() { return '無効にしました（id:' + rowNumber + '）'; });
};

// ─ invalidateOrderCode ─
GAS.invalidateOrderCode = function(orderCode) {
  return sbPatch('order_items', 'order_code=eq.' + encodeURIComponent(orderCode), { status:'無効' })
    .then(function() { return '会計を無効にしました（' + orderCode + '）'; });
};

// ─ updateDetailRow ─
GAS.updateDetailRow = function(rowNumber, values) {
  // values = [orderId, ts, label, price, qty, subtotal, deposit, change, status]
  return sbPatch('order_items', 'id=eq.' + rowNumber, {
    order_code: values[0],
    ts:         normalizeRegiTimestamp(values[1]),
    label:      values[2],
    price:      values[3],
    qty:        values[4],
    subtotal:   values[5],
    deposit:    values[6],
    change:     values[7],
    status:     values[8]
  }).then(function() { return '保存しました（id:' + rowNumber + '）'; });
};

// ─ getSavingsData ─
GAS.getSavingsData = function() {
  return Promise.all([
    sbGet('daily_summary', 'select=date,sales_total,diff&order=date.asc,id.asc'),
    sbGet('savings', 'select=id,date,partner,content,withdrawal&order=date.asc,id.asc')
  ]).then(function(results) {
    var daily   = results[0] || [];
    var savings = results[1] || [];

    // 全行をまとめて日付順ソート
    var allRows = [];

    // 入金行（日計表の売上）
    daily.forEach(function(r) {
      var sales = Number(r.sales_total) || 0;
      var diff  = Number(r.diff)        || 0;
      if (!r.date || sales === 0) return;
      var deposit = sales + diff;
      var content = diff !== 0
        ? '売上 ¥' + sales.toLocaleString() + '（過不足 ' + (diff > 0 ? '+' : '') + diff + '）'
        : '売上';
      allRows.push({ type:'deposit', date:r.date, partner:'', content:content, deposit:deposit, withdrawal:0 });
    });

    // 出金行（仕入れ等）および手動入金行（withdrawal < 0）
    savings.forEach(function(r) {
      var w = Number(r.withdrawal) || 0;
      if (!r.date) return;
      if (w < 0) {
        allRows.push({ id:r.id, type:'deposit', isManual:true, date:r.date, partner:r.partner||'', content:r.content||'入金', deposit:Math.abs(w), withdrawal:0 });
      } else {
        allRows.push({ id:r.id, type:'withdrawal', date:r.date, partner:r.partner||'', content:r.content||'', deposit:0, withdrawal:w });
      }
    });

    // 日付昇順ソート（同日は入金→出金の順）
    allRows.sort(function(a, b) {
      if (a.date < b.date) return -1;
      if (a.date > b.date) return 1;
      return a.type === 'deposit' ? -1 : 1;
    });

    // 残高累積 & 月末に前月繰越を追加
    var balance   = 0;
    var lastMonth = '';
    var result    = [];
    var monthStart = 0; // 各月の開始インデックス

    allRows.forEach(function(row) {
      var month = row.date.substring(0, 7);
      if (lastMonth && month !== lastMonth) {
        // 月が変わったら、前の月の末尾に前月繰越を追加
        result.push({
          type: 'carryover', date: lastMonth + '-31',
          partner: '', content: '前月繰越',
          deposit: 0, withdrawal: 0, balance: balance
        });
      }
      lastMonth = month;
      balance += row.deposit - row.withdrawal;
      row.balance = balance;
      result.push(row);
    });
    // 最終月の末尾にも前月繰越は不要（最終月は表示のみ）

    return result;
  });
};


// ─ addSavingsRow ─
GAS.addSavingsRow = function(rowData) {
  return sbPost('savings', {
    date:       rowData.date       || todayJST(),
    partner:    rowData.partner    || '',
    content:    rowData.content    || '',
    withdrawal: rowData.withdrawal || 0
  }).then(function() { return '保存しました'; });
};

// ─ updateSavingsRow ─
GAS.updateSavingsRow = function(rowData) {
  return sbPatch('savings', 'id=eq.' + rowData.id, {
    date:       rowData.date,
    partner:    rowData.partner    || '',
    content:    rowData.content    || '',
    withdrawal: Number(rowData.withdrawal) || 0
  }).then(function() { return { ok: true }; });
};

// ─ deleteSavingsRow ─
GAS.deleteSavingsRow = function(id) {
  return sbDelete('savings', 'id=eq.' + id)
    .then(function() { return { ok: true }; });
};

// ─ getPettyCashData ─
GAS.getPettyCashData = function() {
  return sbGet('petty_cash', 'select=*&order=date.asc,id.asc').then(function(rows) {
    rows = rows || [];
    var balance = 0;
    rows.forEach(function(r) {
      if (r.type === '入金') {
        balance += Number(r.amount) || 0;
      } else if (r.type === '出金') {
        balance -= Number(r.amount) || 0;
      }
      r.balance = balance;
    });
    return rows;
  });
};

// ─ addPettyCashRow ─
GAS.addPettyCashRow = function(rowData) {
  return sbPost('petty_cash', {
    date:   rowData.date   || todayJST(),
    type:   rowData.type   || '入金',
    amount: Number(rowData.amount) || 0,
    reason: rowData.reason || '',
    memo:   rowData.memo   || ''
  }).then(function() { return { ok: true }; });
};

// ─ deletePettyCashRow ─
GAS.deletePettyCashRow = function(id) {
  return sbDelete('petty_cash', 'id=eq.' + id)
    .then(function() { return { ok: true }; });
};

// ─ getProductSuppliers ─
GAS.getProductSuppliers = function(productId) {
  return sbGet('product_suppliers',
    'select=id,product_id,supplier_id,buy_price,buy_qty,is_primary&product_id=eq.' + productId + '&order=is_primary.desc,id.asc'
  ).then(function(rows) { return rows || []; });
};

// ─ getAllProductSuppliers ─
GAS.getAllProductSuppliers = function() {
  return sbGet('product_suppliers', 'select=*&order=id.asc').then(function(rows) {
    return rows || [];
  });
};

// ─ saveProductSupplier ─
// 保存した行の実IDを返す（画面側が仮IDのまま保持して2回目保存で落ちないように）
GAS.saveProductSupplier = function(data) {
  var body = {
    product_id: data.product_id,
    supplier_id: Number(data.supplier_id),
    buy_price:  Number(data.buy_price) || 0,
    buy_qty:    Number(data.buy_qty)   || 1
  };
  if (data.is_primary !== undefined && data.is_primary !== null) {
    body.is_primary = !!data.is_primary;
  }
  if (data.id) {
    return sbPatch('product_suppliers', 'id=eq.' + data.id, body)
      .then(function(rows) {
        var row = Array.isArray(rows) ? rows[0] : rows;
        return { ok: true, id: (row && row.id) || data.id, data: row || null };
      });
  } else {
    if (body.is_primary === undefined) body.is_primary = false;
    return sbPost('product_suppliers', body)
      .then(function(rows) {
        var row = Array.isArray(rows) ? rows[0] : rows;
        return { ok: true, id: row ? row.id : null, data: row || null };
      });
  }
};

// ─ deleteProductSupplier ─
GAS.deleteProductSupplier = function(id) {
  return sbDelete('product_suppliers', 'id=eq.' + id)
    .then(function() { return { ok: true }; });
};

// ─ deleteProduct ─
GAS.deleteProduct = function(productId) {
  // 関連データは無い場合もあるため0件は許すが、権限エラー等は握りつぶさない
  return sbDelete('restock', 'product_id=eq.' + productId, { allowZero: true })
    .then(function() {
      return sbDelete('product_suppliers', 'product_id=eq.' + productId, { allowZero: true });
    })
    .then(function() {
      return sbDelete('purchase_orders', 'product_id=eq.' + productId, { allowZero: true });
    })
    .then(function() {
      return sbDelete('products', 'id=eq.' + productId);
    })
    .then(function() { return { ok: true }; });
};
