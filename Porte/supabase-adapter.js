// ═══════════════════════════════════════════════════
// Supabase アダプター (gas() 互換レイヤー)
// gas('functionName', args...) をそのまま使えるように
// Supabase操作に自動変換する
// ═══════════════════════════════════════════════════

/* var supabase は window.supabase（ライブラリ）を上書きする。auth-guardは読み込み時点でcreateClientを保持済み。ここでもフォールバック用に保持する */
var _supabaseLibCreateClient = (typeof window !== 'undefined' && window.supabase && window.supabase.createClient) || null;
var supabase = (typeof window !== 'undefined' && window.HitotsugiAuth && HitotsugiAuth.getClient()) || ((typeof window !== 'undefined' && window.supabase && window.supabase.createClient) ? window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY) : null);

function _getSupabase() {
  // ログインし直しでAuth側クライアントが作り直されたら、古いセッションの
  // クライアントを使い続けないよう差し替える（研修画面のPIN再ログイン等）。
  if (typeof window !== 'undefined' && window.HitotsugiAuth && HitotsugiAuth.getClient) {
    var _authClient = HitotsugiAuth.getClient();
    if (_authClient && _authClient !== supabase) supabase = _authClient;
  }
  if (!supabase && _supabaseLibCreateClient) {
    supabase = (window.HitotsugiAuth && HitotsugiAuth.getClient()) || _supabaseLibCreateClient(SUPABASE_URL, SUPABASE_KEY);
  }
  if (!supabase) {
    throw new Error('Supabaseライブラリの読み込みに失敗しました。ネットワーク接続をご確認いただくか、ページを再読み込みしてください。');
  }
  return supabase;
}

// ID生成（GASと同じ形式）
function _genId(prefix) { return prefix + new Date().getTime() + Math.random().toString(36).substr(2, 5); }

// エラーメッセージの日本語翻訳・親切ガイド変換
function _humanizeError(err) {
  if (!err) return '不明なエラーが発生しました。';
  var msg = (typeof err === 'string') ? err : (err.message || err.hint || err.details || JSON.stringify(err));

  // 1. bigint / 数値型エラー（ハイフンや文字列の混入）
  var mBigint = msg.match(/invalid input syntax for type (?:bigint|integer|numeric|smallint):\s*"([^"]*)"/i);
  if (mBigint) {
    return '【入力エラー】数値のみを入力する項目に、文字や記号（「' + mBigint[1] + '」）が含まれています。\n数字のみで入力してください。';
  }

  // 2. 日付・時刻エラー
  var mDate = msg.match(/invalid input syntax for type (?:date|timestamp|time)[^:]*:\s*"([^"]*)"/i);
  if (mDate) {
    return '【日付・時刻エラー】日付または時刻の形式が正しくありません（入力値: 「' + mDate[1] + '」）。\n「年/月/日」または「時:分」の形式で入力されているかご確認ください。';
  }

  // 3. 必須項目（NOT NULL制約）エラー
  var mNotNull = msg.match(/null value in column "([^"]+)"/i);
  if (mNotNull) {
    var colMap = {
      'name': '氏名', 'furigana': 'フリガナ', 'date': '日付', 'userId': '利用者',
      'staffId': '担当スタッフ', 'status': '出欠状況', 'loginId': 'ログインID',
      'password': 'パスワード', 'role': '役職・権限', 'serviceType': 'サービス種別',
      'recipientNumber': '受給者証番号', 'bento': 'お弁当', 'startTime': '開始時刻', 'endTime': '終了時刻'
    };
    var colName = colMap[mNotNull[1]] || mNotNull[1];
    return '【未入力エラー】必須項目「' + colName + '」が入力されていません。入力内容をご確認ください。';
  }

  // 4. 重複登録（UNIQUE制約）エラー
  if (msg.indexOf('duplicate key value violates unique constraint') >= 0 || msg.indexOf('23505') >= 0) {
    if (msg.indexOf('loginId') >= 0 || msg.indexOf('ログイン') >= 0) {
      return '【重複エラー】このログインIDはすでに別のスタッフに使用されています。別のIDを指定してください。';
    }
    return '【重複エラー】すでに同じデータが登録されています。重複しない値に変更してください。';
  }

  // 5. 文字数オーバー
  var mLen = msg.match(/value too long for type character varying\((\d+)\)/i);
  if (mLen) {
    return '【文字数エラー】入力文字数が上限（' + mLen[1] + '文字）を超えています。少し短くして入力してください。';
  }

  // 6. ネットワーク通信エラー
  if (msg.indexOf('Failed to fetch') >= 0 || msg.indexOf('NetworkError') >= 0 || msg.indexOf('timeout') >= 0 || msg.indexOf('net::ERR') >= 0) {
    return '【通信エラー】インターネット接続が不安定か、一時的に切断されています。\nWi-Fiや電波状況をご確認のうえ、もう一度お試しください。';
  }

  // 7. 権限・セッションエラー
  if (msg.indexOf('row-level security') >= 0 || msg.indexOf('permission denied') >= 0 || msg.indexOf('42501') >= 0) {
    return '権限がないため保存できませんでした（この操作は管理者だけができます）。';
  }
  if (msg.indexOf('JWT') >= 0 || msg.indexOf('invalid token') >= 0) {
    return '【認証エラー】ログインの有効期限が切れた可能性があります。\n一度ブラウザを再読み込み（リロード）して再度ログインしてください。';
  }

  // 8. 外部キー制約エラー
  if (msg.indexOf('foreign key constraint') >= 0) {
    return '【データ関連エラー】選択された利用者やスタッフのデータが見つかりません。最新のデータに更新して再度お試しください。';
  }

  return msg.replace(/^Error:\s*/i, '');
}
if (typeof window !== 'undefined') window._humanizeError = _humanizeError;

// エラーを文字列に変換（親切な日本語案内付き）
function _throwErr(e) {
  var humanMsg = _humanizeError(e);
  var err = new Error(humanMsg);
  err.original = e;
  throw err;
}

// テーブルのカラム名キャッシュ
var _colCache = {};
async function _getCols(table) {
  if (_colCache[table]) return _colCache[table];
  var r = await supabase.from(table).select('*').limit(0);
  // レスポンスヘッダーからカラムを取得できないので、1件取得して判断
  var r2 = await supabase.from(table).select('*').limit(1);
  if (r2.data && r2.data.length > 0) {
    _colCache[table] = Object.keys(r2.data[0]);
  } else {
    // テーブルが空の場合、全カラムを通す（フィルタしない）
    _colCache[table] = null;
  }
  return _colCache[table];
}

// オブジェクトからテーブルに存在するカラムだけ抽出 + 空文字→null変換 + bigintカラム安全サニタイズ
async function _filterCols(table, obj) {
  var cols = await _getCols(table);
  var filtered = {};
  var keys = cols || Object.keys(obj);
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (obj[k] !== undefined) {
      filtered[k] = obj[k] === '' ? null : obj[k];
    }
  }
  // 利用者テーブルのbigint型カラム（電話番号・受給者証番号等）のハイフン除去・数値変換
  if (table === '利用者') {
    var bigintCols = ['contact', 'contact2', 'contact3', 'emergencyPhone', 'recipientNumber'];
    for (var b = 0; b < bigintCols.length; b++) {
      var bk = bigintCols[b];
      if (filtered[bk] !== undefined && filtered[bk] !== null && filtered[bk] !== '') {
        var digits = String(filtered[bk]).replace(/\D/g, '');
        filtered[bk] = digits ? Number(digits) : null;
      }
    }
  }
  return filtered;
}

// ネットワーク通信エラー（Failed to fetch等）の自動リトライ処理
async function _retryOp(fn) {
  var lastErr;
  for (var attempt = 1; attempt <= 4; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      var errStr = String(e || '');
      if (errStr.indexOf('Failed to fetch') >= 0 || errStr.indexOf('NetworkError') >= 0 || errStr.indexOf('timeout') >= 0 || errStr.indexOf('fetch') >= 0) {
        console.warn('📡 ネットワーク再接続中 (' + attempt + '/4回目):', e);
        await new Promise(function (r) { setTimeout(r, attempt * 400); });
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

// 件数上限対策: Supabase RESTは既定で最大1000件しか返さないため、
// range()で1000件ずつ全件取得する。途中失敗時は部分結果を返さず例外にする。
// orderColsは安定ソート用の列（先頭が主キー想定）。列が無いテーブルでは
// 次の候補へ落とす（例: 設定=key、作業スケジュール=date）。
async function _pageAll(makeQuery, orderCols) {
  var PAGE = 1000, MAX_ROWS = 100000;
  var candidates = (orderCols && orderCols.length) ? orderCols : [null];
  var lastErr = null;
  for (var c = 0; c < candidates.length; c++) {
    var cols = candidates[c];
    var all = [], offset = 0, failed = false;
    while (true) {
      var q = makeQuery();
      if (cols) {
        for (var i = 0; i < cols.length; i++) {
          q = q.order(cols[i].col, { ascending: cols[i].asc !== false });
        }
      }
      var r = await q.range(offset, offset + PAGE - 1);
      if (r.error) {
        // 並び替え列が無い場合だけ次の候補で最初から取り直す
        var msg = String(r.error.message || '');
        if (offset === 0 && cols && c < candidates.length - 1 &&
            (r.error.code === '42703' || /column|does not exist|schema cache/i.test(msg))) {
          lastErr = r.error; failed = true; break;
        }
        _throwErr(r.error);
      }
      var rows = r.data || [];
      all = all.concat(rows);
      if (rows.length < PAGE) return all;
      offset += PAGE;
      if (all.length > MAX_ROWS) {
        throw new Error('件数が多すぎるため取得を中止しました（' + all.length + '件）');
      }
    }
    if (!failed) return all;
  }
  if (lastErr) _throwErr(lastErr);
  return [];
}
var _ORDER_ID = [[{ col: 'id' }], [{ col: 'key' }], [{ col: 'date' }], null];

// テーブルから全件取得（時刻パディング付き・id順）
async function _getAll(table) {
  return _retryOp(async function () {
    var rows = await _pageAll(function () {
      return supabase.from(table).select('*');
    }, _ORDER_ID);
    var data = rows.map(_padTimes);
    if (table === '出欠') data = _dedupAttendanceRows(data);
    return data;
  });
}

// テーブルからフィルタ取得
async function _getFiltered(table, col, val) {
  return _retryOp(async function () {
    var rows = await _pageAll(function () {
      return supabase.from(table).select('*').eq(col, val);
    }, _ORDER_ID);
    var data = rows.map(_padTimes);
    if (table === '出欠') data = _dedupAttendanceRows(data);
    return data;
  });
}

// 前方一致フィルタ（日付のym検索用）
async function _getLike(table, col, prefix) {
  return _retryOp(async function () {
    var rows = await _pageAll(function () {
      return supabase.from(table).select('*').like(col, prefix + '%');
    }, [[{ col: col }, { col: 'id' }], [{ col: col }]]);
    var data = rows.map(_padTimes);
    if (table === '出欠') data = _dedupAttendanceRows(data);
    return data;
  });
}

// 以上フィルタ
async function _getGte(table, col, val) {
  return _retryOp(async function () {
    var rows = await _pageAll(function () {
      return supabase.from(table).select('*').gte(col, val);
    }, [[{ col: col }, { col: 'id' }], [{ col: col }]]);
    var data = rows.map(_padTimes);
    if (table === '出欠') data = _dedupAttendanceRows(data);
    return data;
  });
}

// 出欠レコードの重複解消・非空フィールド統合
function _parseAdjMeta(notes) {
  if (!notes || typeof notes !== 'string') return null;
  var m = notes.match(/<!--ADJ:(.*?)-->/);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch (e) { return null; }
}
function _dedupAttendanceRows(rows) {
  if (!rows || rows.length <= 1) return rows;
  var map = {}; var result = [];
  var statusOrder = ['欠席', '体調不良', '通院', '調整休', '遅刻', '早退', '出席', '予定'];
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    var key = String(r.userId) + '_' + String(r.date);
    if (!map[key]) { map[key] = Object.assign({}, r); result.push(map[key]); }
    else {
      var merged = map[key]; merged._dupConflict = true;
      Object.keys(r).forEach(function (keyName) {
        var val = r[keyName];
        if (keyName === 'status' && val) {
          var curIdx = statusOrder.indexOf(merged.status), newIdx = statusOrder.indexOf(val);
          if (newIdx >= 0 && (curIdx < 0 || newIdx < curIdx)) merged.status = val;
          return;
        }
        if (keyName === 'notes') return;
        if (val !== null && val !== undefined && val !== '' && val !== '-' &&
            (merged[keyName] === null || merged[keyName] === undefined || merged[keyName] === '' || merged[keyName] === '-')) {
          merged[keyName] = val;
        }
      });
      var adjA = _parseAdjMeta(merged.notes) || {}, adjB = _parseAdjMeta(r.notes) || {};
      var adj = Object.assign({}, adjB, adjA);
      ['ah', 'b', 't', 'mr'].forEach(function (kk) {
        if ((adj[kk] === undefined || adj[kk] === 0 || adj[kk] === '') && adjB[kk] !== undefined) adj[kk] = adjB[kk];
        if ((adj[kk] === undefined || adj[kk] === 0 || adj[kk] === '') && adjA[kk] !== undefined) adj[kk] = adjA[kk];
      });
      if (adjB.aa) adj.aa = 1;
      if (adjB.os) adj.os = 1;
      var baseNotes = String(merged.notes || '').replace(/\s*<!--ADJ:.*?-->\s*/g, '').trim();
      var otherNotes = String(r.notes || '').replace(/\s*<!--ADJ:.*?-->\s*/g, '').trim();
      if (!baseNotes && otherNotes) baseNotes = otherNotes;
      merged.notes = baseNotes + (Object.keys(adj).length ? (baseNotes ? ' ' : '') + '<!--ADJ:' + JSON.stringify(adj) + '-->' : '');
      _padTimes(merged);
    }
  }
  return result;
}

// 時刻フィールドをHH:mm形式にパディング＆時刻フィールド相互補完＆出欠調整メタデータ復元
function _padTimes(row) {
  if (row) {
    if (!row.startTime && (row.in || row.clockIn)) row.startTime = row.in || row.clockIn;
    if (!row.endTime && (row.out || row.clockOut)) row.endTime = row.out || row.clockOut;
    if (!row.in && row.startTime) row.in = row.startTime;
    if (!row.out && row.endTime) row.out = row.endTime;

    // 出欠レコードの工賃調整・加算メタデータ（actualHours, dailyBonus, transportationAllowance, mealRate, absenceAddition, offsiteSupport）をnotesから復元
    if (row.notes && typeof row.notes === 'string' && row.notes.indexOf('<!--ADJ:') >= 0) {
      var adjMatch = row.notes.match(/<!--ADJ:(.*?)-->/);
      if (adjMatch) {
        try {
          var adjObj = JSON.parse(adjMatch[1]);
          if (adjObj.ah !== undefined) row.actualHours = adjObj.ah;
          if (adjObj.b !== undefined) row.dailyBonus = adjObj.b;
          if (adjObj.t !== undefined) row.transportationAllowance = adjObj.t;
          if (adjObj.mr !== undefined) row.mealRate = adjObj.mr;
          if (adjObj.aa !== undefined) row.absenceAddition = !!adjObj.aa;
          if (adjObj.os !== undefined) row.offsiteSupport = !!adjObj.os;
        } catch (e) { }
        row.notes = row.notes.replace(/\s*<!--ADJ:.*?-->\s*/g, '').trim();
      }
    }
  }
  var timeFields = ['startTime', 'endTime', 'scheduleStart', 'scheduleEnd', 'contractStart', 'contractEnd', 'departTime', 'arriveTime', 'in', 'out'];
  for (var i = 0; i < timeFields.length; i++) {
    var k = timeFields[i];
    if (row[k] && typeof row[k] === 'string' && row[k].match(/^\d{1,2}:\d{2}$/)) {
      var p = row[k].split(':'); row[k] = p[0].padStart(2, '0') + ':' + p[1];
    }
  }
  var phoneFields = ['contact', 'contact2', 'contact3', 'emergencyPhone'];
  for (var j = 0; j < phoneFields.length; j++) {
    var pk = phoneFields[j];
    if (row[pk] !== undefined && row[pk] !== null && row[pk] !== '') {
      var s = String(row[pk]).trim();
      if (/^\d{9,10}$/.test(s) && s.charAt(0) !== '0') row[pk] = '0' + s;
      else row[pk] = s;
    }
  }
  if (row.recipientNumber !== undefined && row.recipientNumber !== null && row.recipientNumber !== '') {
    var rs = String(row.recipientNumber).trim();
    if (/^\d{1,10}$/.test(rs)) row.recipientNumber = rs.padStart(10, '0');
  }
  return row;
}

// 出欠レコードの工賃調整・加算メタデータをnotes末尾にエンコード
function _encodeAttendanceAdj(obj) {
  if (!obj) return;
  var _oldAdj = _parseAdjMeta(obj.notes);
  if (_oldAdj) {
    if (obj.actualHours === undefined && _oldAdj.ah !== undefined) obj.actualHours = _oldAdj.ah;
    if (obj.dailyBonus === undefined && _oldAdj.b !== undefined) obj.dailyBonus = _oldAdj.b;
    if (obj.transportationAllowance === undefined && _oldAdj.t !== undefined) obj.transportationAllowance = _oldAdj.t;
    if (obj.mealRate === undefined && _oldAdj.mr !== undefined) obj.mealRate = _oldAdj.mr;
    if (obj.absenceAddition === undefined && _oldAdj.aa) obj.absenceAddition = true;
    if (obj.offsiteSupport === undefined && _oldAdj.os) obj.offsiteSupport = true;
  }
  var hasAdj = (obj.actualHours !== undefined && obj.actualHours !== null && obj.actualHours !== '') ||
    (obj.dailyBonus !== undefined && obj.dailyBonus !== null && Number(obj.dailyBonus) !== 0) ||
    (obj.transportationAllowance !== undefined && obj.transportationAllowance !== null && obj.transportationAllowance !== '') ||
    (obj.mealRate !== undefined && obj.mealRate !== null && obj.mealRate !== '') ||
    !!obj.absenceAddition ||
    !!obj.offsiteSupport;
  var rawNotes = String(obj.notes || '').replace(/\s*<!--ADJ:.*?-->\s*/g, '').trim();
  if (hasAdj) {
    var adjData = {};
    if (obj.actualHours !== undefined && obj.actualHours !== null && obj.actualHours !== '') adjData.ah = Number(obj.actualHours);
    if (obj.dailyBonus !== undefined && obj.dailyBonus !== null && Number(obj.dailyBonus) !== 0) adjData.b = Number(obj.dailyBonus);
    if (obj.transportationAllowance !== undefined && obj.transportationAllowance !== null && obj.transportationAllowance !== '') adjData.t = Number(obj.transportationAllowance);
    if (obj.mealRate !== undefined && obj.mealRate !== null && obj.mealRate !== '') adjData.mr = obj.mealRate;
    if (obj.absenceAddition) adjData.aa = 1;
    if (obj.offsiteSupport) adjData.os = 1;
    obj.notes = (rawNotes ? rawNotes + ' ' : '') + '<!--ADJ:' + JSON.stringify(adjData) + '-->';
  } else {
    obj.notes = rawNotes;
  }
}

// 更新・削除の影響件数確認。RLSで0件になった場合に成功扱いしない。
function _assertAffected(data) {
  if (!data || data.length === 0) {
    throw new Error('権限がないため保存できませんでした（対象が見つからないか、更新・削除の権限がありません）');
  }
  return data;
}

/* 保存対象の値が全部「保存先に無い列」として落ちた場合に、空の登録・
   idだけの更新を成功扱いしないための確認。
   出欠の調整メタ等、列でなくnotesへ畳む既知の項目は対象から除く。 */
var _TRANSIENT_FIELDS = ['actualHours', 'dailyBonus', 'transportationAllowance',
  'mealRate', 'absenceAddition', 'offsiteSupport', 'in', 'out', '_dupConflict',
  '__expectedBaseline'];
function _assertHasSavableFields(table, obj, safe) {
  var ignore = { id: 1, store_id: 1, createdAt: 1, updatedAt: 1 };
  _TRANSIENT_FIELDS.forEach(function (k) { ignore[k] = 1; });
  /* 空文字クリアだけの更新（meetingDate:'' 等）も保存対象として数える */
  var hasInput = Object.keys(obj || {}).some(function (k) {
    return !ignore[k] && obj[k] !== undefined;
  });
  var hasSafe = Object.keys(safe || {}).some(function (k) { return !ignore[k]; });
  if (hasInput && !hasSafe) {
    throw new Error('保存先「' + table + '」に保存できる列が無いため保存できませんでした（値を黙って捨てずに停止しました）');
  }
}

// 追加（不明カラム自動除去リトライ付き）
async function _add(table, obj) {
  if (table === '出欠') _encodeAttendanceAdj(obj);
  var safe = await _filterCols(table, obj);
  _assertHasSavableFields(table, obj, safe);
  for (var retry = 0; retry < 10; retry++) {
    var r = await supabase.from(table).insert([safe]).select();
    if (!r.error) { _assertAffected(r.data); return r.data[0]; }
    if (r.error.message && r.error.message.indexOf('Could not find the') >= 0) {
      var m = r.error.message.match(/find the '([^']+)'/);
      if (m) { if (safe[m[1]] !== undefined && safe[m[1]] !== null && safe[m[1]] !== '') throw new Error('保存先に列「' + m[1] + '」がないため保存できませんでした（値を黙って捨てずに停止しました）'); delete safe[m[1]]; continue; }
    }
    _throwErr(r.error);
  }
  _throwErr(r.error);
}

// 更新（不明カラム自動除去リトライ付き）
async function _update(table, obj) {
  if (table === '出欠') _encodeAttendanceAdj(obj);
  var id = obj.id; var safe = await _filterCols(table, obj);
  _assertHasSavableFields(table, obj, safe);
  for (var retry = 0; retry < 10; retry++) {
    var r = await supabase.from(table).update(safe).eq('id', id).select();
    if (!r.error) { _assertAffected(r.data); return r.data[0]; }
    if (r.error.message && r.error.message.indexOf('Could not find the') >= 0) {
      var m = r.error.message.match(/find the '([^']+)'/);
      if (m) { if (safe[m[1]] !== undefined && safe[m[1]] !== null && safe[m[1]] !== '') throw new Error('保存先に列「' + m[1] + '」がないため保存できませんでした（値を黙って捨てずに停止しました）'); delete safe[m[1]]; continue; }
    }
    _throwErr(r.error);
  }
  _throwErr(r.error);
}

// 削除
async function _del(table, id) {
  var r = await supabase.from(table).delete().eq('id', id).select();
  if (r.error) _throwErr(r.error);
  _assertAffected(r.data);
  return true;
}

// Upsert（userId+dateで既存チェック＆出欠は重複排除・既存時刻情報非上書き統合）
async function _upsertByUserDate(table, obj, idPrefix) {
  if (!obj || !obj.userId || !/^\d{4}-\d{2}-\d{2}$/.test(String(obj.date || ''))) {
    throw new Error('利用者と日付（YYYY-MM-DD）が正しく指定されていないため保存できませんでした');
  }
  /* 画面が取得時点の記録（__expectedBaseline）を渡した場合は競合検知する。
     null=取得時に記録なし。渡さない既存画面の挙動は変えない。 */
  var hasExpected = Object.prototype.hasOwnProperty.call(obj, '__expectedBaseline');
  var expectedBaseline = hasExpected ? obj.__expectedBaseline : undefined;
  if (hasExpected) delete obj.__expectedBaseline;
  var r = await supabase.from(table).select('*').eq('userId', obj.userId).eq('date', obj.date);
  if (r.error) _throwErr(r.error);
  var existing = r.data || [];
  if (hasExpected) {
    var conflictErr = new Error('他の端末で先に変更されています。画面を再読み込みして内容を確認してから保存してください');
    if (!expectedBaseline && existing.length > 0) throw conflictErr;
    if (expectedBaseline && existing.length === 0) throw conflictErr;
    if (expectedBaseline && existing.length > 0) {
      var curNorm = _padTimes(Object.assign({}, existing[0]));
      var normVal = function (v) { return (v === undefined || v === null || v === '') ? '' : String(v); };
      var keys = Object.keys(expectedBaseline).filter(function (k) {
        return k !== '_dupConflict' && k !== 'in' && k !== 'out';
      });
      for (var ki = 0; ki < keys.length; ki++) {
        if (normVal(curNorm[keys[ki]]) !== normVal(expectedBaseline[keys[ki]])) throw conflictErr;
      }
    }
  }
  if (table === '出欠' && existing.length > 0) {
    var mergedExisting = _dedupAttendanceRows(existing.map(function (x) { return _padTimes(Object.assign({}, x)); }))[0] || {};
    ['actualHours', 'dailyBonus', 'transportationAllowance', 'mealRate'].forEach(function (kk) {
      if (obj[kk] === undefined && mergedExisting[kk] !== undefined) obj[kk] = mergedExisting[kk];
    });
    if (obj.absenceAddition === undefined && mergedExisting.absenceAddition) obj.absenceAddition = true;
    if (obj.offsiteSupport === undefined && mergedExisting.offsiteSupport) obj.offsiteSupport = true;
  }
  if (existing.length > 0) {
    var valid = existing.filter(function (x) { return x.id; });
    if (table === '出欠') {
      existing.forEach(function (existingRow) {
        Object.keys(existingRow).forEach(function (keyName) {
          var exVal = existingRow[keyName];
          if (exVal !== null && exVal !== undefined && exVal !== '' && exVal !== '-' && obj[keyName] === undefined) obj[keyName] = exVal;
        });
      });
    }
    if (!valid.length) { obj.id = _genId(idPrefix); return _add(table, obj); }
    obj.id = valid[0].id;
    var updated = await _update(table, obj);
    var failedDups = 0;
    for (var di = 1; di < valid.length; di++) {
      var dr = await supabase.from(table).delete().eq('id', valid[di].id).select();
      if (dr.error || !dr.data || dr.data.length === 0) failedDups++;
    }
    if (failedDups > 0) throw new Error('保存はできましたが、重複記録' + failedDups + '件を整理できませんでした。画面を再読み込みして確認してください');
    return updated;
  }
  obj.id = obj.id || _genId(idPrefix);
  try { return await _add(table, obj); }
  catch (e) {
    if (/duplicate|unique|already exists/i.test(String((e && e.message) || e))) {
      var r2 = await supabase.from(table).select('*').eq('userId', obj.userId).eq('date', obj.date);
      if (r2.data && r2.data.length && r2.data[0].id) { obj.id = r2.data[0].id; return _update(table, obj); }
    }
    throw e;
  }
}

// 日付+ユーザー指定削除
async function _delByUserDate(table, userId, date) {
  var r = await supabase.from(table).delete().eq('userId', userId).eq('date', date).select();
  if (r.error) _throwErr(r.error);
  _assertAffected(r.data);
  return true;
}

// ═══ 設定（key-value形式）═══
var _settingsSnapshot = {};
function _tryParseJson(v) { if (typeof v !== 'string') return undefined; try { return JSON.parse(v); } catch (e) { return undefined; } }
function _deepEq(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function _mergeSettingValue(baseRaw, currentRaw, nextRaw) {
  if (currentRaw === undefined || currentRaw === baseRaw || currentRaw === nextRaw) return nextRaw;
  /* 値がnull/空の行は「未設定」として扱う。画面側も未設定ならそのまま保存でき、
     画面が値を持っていたのに他端末で空にされた場合は競合として止める。 */
  if (currentRaw === null || currentRaw === '') {
    if (baseRaw === undefined || baseRaw === null || baseRaw === '') return nextRaw;
    throw new Error('他の画面で同じ設定が更新されています。画面を再読み込みしてから、もう一度保存してください');
  }
  var base = _tryParseJson(baseRaw), cur = _tryParseJson(currentRaw), nxt = _tryParseJson(nextRaw);
  /* 画面が取得していないキー（他端末が新規作成／機密キー除外等）は、
     空を基準にして他端末分を残す。スカラーは基準不明のため競合として止める。 */
  if ((baseRaw === undefined || baseRaw === null || baseRaw === '') && base === undefined) {
    var _isPlainObj = function (x) { return x && typeof x === 'object' && !Array.isArray(x); };
    if (_isPlainObj(cur) && _isPlainObj(nxt)) base = {};
    else if (Array.isArray(cur) && Array.isArray(nxt)) base = [];
  }
  var conflict = function () { throw new Error('他の画面で同じ設定が更新されています。画面を再読み込みしてから、もう一度保存してください'); };
  if (base === undefined || cur === undefined || nxt === undefined) conflict();
  var isObj = function (x) { return x && typeof x === 'object' && !Array.isArray(x); };
  if (isObj(base) && isObj(cur) && isObj(nxt)) {
    var out = Object.assign({}, cur); var keys = {};
    Object.keys(base).forEach(function (k) { keys[k] = 1; });
    Object.keys(nxt).forEach(function (k) { keys[k] = 1; });
    Object.keys(keys).forEach(function (k) {
      var inBase = k in base, inNext = k in nxt, inCur = k in cur;
      if (inNext && (!inBase || !_deepEq(base[k], nxt[k]))) {
        if (inCur && inBase && !_deepEq(base[k], cur[k]) && !_deepEq(cur[k], nxt[k])) conflict();
        /* 他端末が削除した項目を、自端末の編集で復活させない */
        if (!inCur && inBase) conflict();
        out[k] = nxt[k];
      } else if (!inNext && inBase) {
        if (inCur && !_deepEq(base[k], cur[k])) conflict();
        delete out[k];
      }
    });
    return JSON.stringify(out);
  }
  /* 文字列等の単純配列（閉所日・役職など）は集合として3方向マージする */
  var isPrimArr = function (x) { return Array.isArray(x) && x.every(function (it) { return it === null || typeof it !== 'object'; }); };
  if (isPrimArr(base) && isPrimArr(cur) && isPrimArr(nxt)) {
    var keyOfPrim = function (it) { return typeof it + ':' + String(it); };
    var bSet = {}, cSet = {}, nSet = {};
    base.forEach(function (it) { bSet[keyOfPrim(it)] = 1; });
    cur.forEach(function (it) { cSet[keyOfPrim(it)] = 1; });
    nxt.forEach(function (it) { nSet[keyOfPrim(it)] = 1; });
    var primOut = [], primSeen = {};
    cur.forEach(function (it) {
      var k = keyOfPrim(it);
      if (primSeen[k]) return;
      /* 自端末が消した分（baseにありnextに無い）は消し、それ以外は残す */
      if (bSet[k] && !nSet[k]) return;
      primSeen[k] = 1; primOut.push(it);
    });
    nxt.forEach(function (it) {
      var k = keyOfPrim(it);
      if (primSeen[k]) return;
      /* 他端末が消した分（baseにありcurに無い）は復活させない */
      if (bSet[k] && !cSet[k]) return;
      primSeen[k] = 1; primOut.push(it);
    });
    return JSON.stringify(primOut);
  }
  /* id付き配列。idが無い手当・勤務パターン等は、名前が一意な場合だけ名前で照合する */
  var arrKeyField = null;
  var pickKeyField = function () {
    var fields = ['id', 'name'];
    for (var fi = 0; fi < fields.length; fi++) {
      var f = fields[fi], ok = true;
      [base, cur, nxt].forEach(function (arr) {
        if (!Array.isArray(arr)) { ok = false; return; }
        var seen = {};
        arr.forEach(function (it) {
          if (!it || typeof it !== 'object' || it[f] === undefined || it[f] === '') { ok = false; return; }
          var k = String(it[f]);
          if (seen[k]) ok = false;
          seen[k] = 1;
        });
      });
      if (ok) return f;
    }
    return null;
  };
  arrKeyField = pickKeyField();
  if (arrKeyField) {
    var byId = function (arr) { var m = {}; arr.forEach(function (it) { m[String(it[arrKeyField])] = it; }); return m; };
    var bM = byId(base), cM = byId(cur), nM = byId(nxt); var outArr = [];
    var isTomb = function (x) { return !!(x && x._deleted); };
    cur.forEach(function (it) {
      var id = String(it[arrKeyField]);
      if (id in nM) {
        if (isTomb(it) && !isTomb(nM[id])) {
          /* 他端末の削除墓標: 自端末が未編集なら墓標を残し、編集していたら競合として止める */
          if (id in bM && !_deepEq(bM[id], nM[id])) conflict();
          outArr.push(it);
        } else if (isTomb(nM[id]) && !isTomb(it)) {
          /* 自端末の削除墓標: 他端末が編集していたら競合、未編集なら墓標を残す */
          if (id in bM && !_deepEq(bM[id], it)) conflict();
          outArr.push(nM[id]);
        } else if (id in bM && !_deepEq(bM[id], nM[id])) {
          if (!_deepEq(bM[id], it) && !_deepEq(it, nM[id])) conflict();
          outArr.push(nM[id]);
        } else outArr.push(it);
      } else if (id in bM) {
        if (!_deepEq(bM[id], it)) conflict();
      } else outArr.push(it);
    });
    nxt.forEach(function (it) {
      var id = String(it[arrKeyField]);
      if (id in cM) return;
      if (id in bM) {
        /* 他端末が削除した項目: 自端末が未編集なら復活させず、編集していたら競合として止める */
        if (!_deepEq(bM[id], it)) conflict();
        return;
      }
      outArr.push(it);
    });
    return JSON.stringify(outArr);
  }
  conflict();
}
/* 管理者判定は認証プロフィールのみ（端末内セッションの名前・役職では決めない）。
   プロフィール未取得時は管理者扱いしない（fail-closed）。 */
function _isAdminProfile() {
  try {
    var p = (typeof window !== 'undefined' && window.HitotsugiAuth) ? HitotsugiAuth.profile : null;
    if (!p) return false;
    var r = String(p.role || p.profileRole || '');
    return r === 'admin' || r === 'store_admin' || r === 'hq';
  } catch (e) { return false; }
}
/* 一般職員画面のメモリに保持しない機密キー（メール送信キー等）。
   必要な場面（メール直接送信・管理者の設定画面）で都度取得する。 */
var _EMAIL_SETTING_KEYS = ['emailProvider', 'emailApiKey', 'emailServiceId', 'emailTemplateId'];
function _isSecretSettingKey(key) {
  var k = String(key || '');
  if (_EMAIL_SETTING_KEYS.indexOf(k) >= 0) return true;
  return /(api[_-]?key|secret|token|password)/i.test(k);
}
async function _getSettings(updateSnapshot) {
  var rows = await _pageAll(function () {
    return supabase.from('設定').select('key,value')
      .not('key', 'like', 'porte_training_%')
      .not('key', 'like', 'porte_committee_%')
      .not('key', 'like', 'work_schedule_%')
      .not('key', 'like', 'haccp_%');
  }, [[{ col: 'key' }]]);
  var obj = {}; for (var i = 0; i < rows.length; i++)obj[rows[i].key] = rows[i].value;
  if (!_isAdminProfile()) {
    Object.keys(obj).forEach(function (k) { if (_isSecretSettingKey(k)) delete obj[k]; });
  }
  /* スナップショットは「画面が保持している値」の基準。内部計算用の取得で
     上書きすると、画面が古いままなのに基準だけ新しくなり競合マージを迂回して
     他端末分を消すため、画面へ渡す取得のときだけ更新する。 */
  if (updateSnapshot !== false) _settingsSnapshot = Object.assign({}, obj);
  return obj;
}
/* メール送信設定だけを都度取得する（一般職員画面に常駐させない）。
   取得した値はマージ基準（スナップショット）にも入れる。 */
async function _getEmailSettings() {
  var r = await supabase.from('設定').select('key,value').in('key', _EMAIL_SETTING_KEYS);
  if (r.error) _throwErr(r.error);
  var obj = {};
  (r.data || []).forEach(function (row) {
    obj[row.key] = row.value;
    _settingsSnapshot[row.key] = row.value;
  });
  return obj;
}
function _isMissingVersionColumnError(e) {
  /* version列が無い（修正SQL_19未実行）場合だけ従来方式へ落とすための判定 */
  var msg = String((e && e.message) || '');
  return !!(e && (e.code === '42703' || e.code === 'PGRST204' ||
    (/version/i.test(msg) && /(does not exist|could not find|column|schema cache)/i.test(msg))));
}
async function _updateSetting(key, value) {
  /* CAS条件は value 全体でなく version 列を使う（value条件はURLが長すぎて保存が落ちる）。
     version列が無い間は従来の value 条件にフォールバックする */
  var cur = await supabase.from('設定').select('key,value,version').eq('key', key).limit(1);
  if (cur.error && _isMissingVersionColumnError(cur.error)) {
    cur = await supabase.from('設定').select('key,value').eq('key', key).limit(1);
  }
  if (cur.error) _throwErr(cur.error);
  var currentRaw = (cur.data && cur.data.length > 0) ? cur.data[0].value : undefined;
  var currentVersion = (cur.data && cur.data.length > 0) ? cur.data[0].version : undefined;
  var finalValue = _mergeSettingValue(_settingsSnapshot[key], currentRaw, value);
  if (currentRaw !== undefined) {
    var uq = supabase.from('設定').update({ value: finalValue }).eq('key', key);
    if (currentVersion !== undefined) {
      /* versionがnullの行は eq('version', null) では一致しないため is を使う */
      uq = (currentVersion === null) ? uq.is('version', null) : uq.eq('version', currentVersion);
    } else {
      /* valueがnullの行は eq('value', null) では一致しない（常に競合になる）ため is を使う */
      uq = (currentRaw === null || currentRaw === undefined) ? uq.is('value', null) : uq.eq('value', currentRaw);
    }
    var ur = await uq.select();
    if (ur.error) _throwErr(ur.error);
    if (!ur.data || ur.data.length === 0) throw new Error('他の画面で同じ設定が更新されています。画面を再読み込みしてから、もう一度保存してください');
  } else {
    var obj = { key: key, value: finalValue }; var inserted = false;
    for (var retry = 0; retry < 5; retry++) {
      var r2 = await supabase.from('設定').insert([obj]).select();
      if (!r2.error) { _assertAffected(r2.data); inserted = true; break; }
      if (r2.error.message && r2.error.message.indexOf('Could not find the') >= 0) {
        var m = r2.error.message.match(/find the '([^']+)'/);
        if (m) { if (obj[m[1]] !== undefined && obj[m[1]] !== null && obj[m[1]] !== '') throw new Error('保存先に列「' + m[1] + '」がないため保存できませんでした'); delete obj[m[1]]; continue; }
      }
      if (/duplicate|unique/i.test(String(r2.error.message || ''))) throw new Error('他の画面で同じ設定が作成されています。画面を再読み込みしてから、もう一度保存してください');
      _throwErr(r2.error);
    }
    if (!inserted) throw new Error('設定を保存できませんでした');
  }
  _settingsSnapshot[key] = finalValue;
  /* 画面キャッシュもマージ後・保存後の値へ揃える。ここを揃えないと、
     2回目の保存がマージ前の画面値から組み立てられ他端末分が消える。
     機密キーは一般職員画面のメモリには入れない。 */
  try {
    if (typeof window !== 'undefined' && window.S && window.S.settings) {
      if (_isSecretSettingKey(key) && !_isAdminProfile()) delete window.S.settings[key];
      else window.S.settings[key] = finalValue;
    }
  } catch (e) { }
  return { success: true, value: finalValue };
}

// ═══ gas() 互換関数 ═══
var _authReadyPromise = null;
async function _ensureAuthSession() {
  var sb = _getSupabase();
  if (!sb || !sb.auth) return;
  try {
    /* 匿名サインインはしない。TOPログインのAuthセッションを使う */
    await sb.auth.getSession();
  } catch (e) {
    console.warn('_ensureAuthSession:', e);
  }
}

/* スタッフ全件（管理用）。RLSで読めない一般職員は名簿RPCへ落とす */
async function _getStaffAllOrNames() {
  try {
    var all = await _getAll('スタッフ');
    if (all && all.length > 0) return all;
  } catch (e) { /* fall through */ }
  var r = await supabase.rpc('list_staff_names');
  if (r.error) _throwErr(r.error);
  return r.data || [];
}

async function gas(fn) {
  _getSupabase();
  await _ensureAuthSession();
  var args = Array.prototype.slice.call(arguments, 1);
  var a1 = args[0], a2 = args[1], a3 = args[2];

  switch (fn) {
    // ── 利用者 ──
    case 'getUsers':
      var _uList = await _getAll('利用者');
      // デフォルト値の補完のみ行う（設定テーブルへのフォールバックは廃止）
      return _uList.map(function (u) {
        if (!u.bentoPaymentMethod) u.bentoPaymentMethod = '工賃払い';
        if (u.contractStart === undefined || u.contractStart === null || u.contractStart === '') u.contractStart = '09:10';
        if (u.contractEnd === undefined || u.contractEnd === null || u.contractEnd === '') u.contractEnd = '16:30';
        if (u.breakMin === undefined || u.breakMin === null || u.breakMin === '') u.breakMin = '60';
        return u;
      });
    case 'addUser':
      a1.id = _genId('u');
      // JSONカラムは文字列→オブジェクト変換
      if (typeof a1.contacts === 'string') { try { a1.contacts = JSON.parse(a1.contacts); } catch (e) { } }
      if (typeof a1.addresses === 'string') { try { a1.addresses = JSON.parse(a1.addresses); } catch (e) { } }
      if (typeof a1.relatedOrgs === 'string') { try { a1.relatedOrgs = JSON.parse(a1.relatedOrgs); } catch (e) { } }
      if (typeof a1.scheduleHistory === 'string') { try { a1.scheduleHistory = JSON.parse(a1.scheduleHistory); } catch (e) { } }
      return _add('利用者', a1);
    case 'updateUser':
      // JSONカラムは文字列→オブジェクト変換
      if (typeof a1.contacts === 'string') { try { a1.contacts = JSON.parse(a1.contacts); } catch (e) { } }
      if (typeof a1.addresses === 'string') { try { a1.addresses = JSON.parse(a1.addresses); } catch (e) { } }
      if (typeof a1.relatedOrgs === 'string') { try { a1.relatedOrgs = JSON.parse(a1.relatedOrgs); } catch (e) { } }
      if (typeof a1.scheduleHistory === 'string') { try { a1.scheduleHistory = JSON.parse(a1.scheduleHistory); } catch (e) { } }
      return _update('利用者', a1);
    case 'deleteUser': return _del('利用者', a1);

    // ── スタッフ ──
    case 'getStaffNames': {
      // 名前選択用名簿はRPCのみ（PIN列をブラウザへ出さない）
      var _rn = await supabase.rpc('list_staff_names');
      if (_rn.error) _throwErr(_rn.error);
      var _names = _rn.data || [];
      var _ro = { 'サービス管理責任者': 1, '生活支援員': 2, '職業指導員': 3 };
      _names.sort(function (a, b) { return (_ro[a.role] || 99) - (_ro[b.role] || 99); });
      return _names;
    }
    case 'getStaff':
      var _st = await _getStaffAllOrNames();
      var _roleOrder = { 'サービス管理責任者': 1, '生活支援員': 2, '職業指導員': 3 };
      _st.sort(function (a, b) { return (_roleOrder[a.role] || 99) - (_roleOrder[b.role] || 99); });
      return _st;
    case 'addStaff':
      a1.id = _genId('s');
      if (!a1.loginId) {
        var _existingSt = await _getAll('スタッフ');
        var maxNum = 0;
        (_existingSt || []).forEach(function (st) {
          var m = String(st.loginId || '').match(/(\d+)/);
          if (m) { var n = parseInt(m[1], 10); if (n > maxNum) maxNum = n; }
        });
        a1.loginId = 'temp' + String(maxNum + 1).padStart(3, '0');
      }
      // ログイン用PINはAuth側が正で、スタッフ表には書かない。
      // 新規スタッフのログイン用アカウントは、スタッフ管理画面から
      // Edge Function（staff-admin）経由で作成する
      delete a1.password;
      return _add('スタッフ', a1);
    case 'updateStaff': delete a1.password; return _update('スタッフ', a1); // PINはAuth側が正。スタッフ表には書かない
    case 'deleteStaff': return _del('スタッフ', a1);

    // ── 有給取得記録 ──
    case 'getPaidLeaveUsages': return _getFiltered('有給取得記録', 'staffId', a1);
    case 'addPaidLeaveUsage': a1.id = _genId('pl'); return _add('有給取得記録', a1);
    case 'deletePaidLeaveUsage': return _del('有給取得記録', a1);

    // ── 有給申請 ──
    case 'getPaidLeaveRequests': return _getAll('有給申請');
    case 'getPaidLeaveRequestsByStaff': return _getFiltered('有給申請', 'staffId', a1);
    case 'addPaidLeaveRequest': a1.id = _genId('plr'); a1.createdAt = new Date().toISOString(); a1.status = 'pending'; return _add('有給申請', a1);
    case 'approvePaidLeaveRequest': return _update('有給申請', { id: a1.id, status: 'approved', comment: a1.comment || '' });
    case 'rejectPaidLeaveRequest': return _update('有給申請', { id: a1.id, status: 'rejected', comment: a1.comment || '' });
    case 'deletePaidLeaveRequest': return _del('有給申請', a1);

    // ── 変更申請 ──
    case 'getChangeRequests': return _getAll('変更申請');
    case 'getChangeRequestsByStaff': return _getFiltered('変更申請', 'staffId', a1);
    case 'addChangeRequest': a1.id = _genId('cr'); a1.createdAt = new Date().toISOString(); a1.status = 'pending'; return _add('変更申請', a1);
    case 'approveChangeRequest': return _update('変更申請', { id: a1.id, status: 'approved', comment: a1.comment || '' });
    case 'rejectChangeRequest': return _update('変更申請', { id: a1.id, status: 'rejected', comment: a1.comment || '' });
    case 'deleteChangeRequest': return _del('変更申請', a1);

    // ── 作業種別 ──
    case 'getWorkTypes': return _getAll('作業種別');
    case 'addWorkType': a1.id = _genId('w'); return _add('作業種別', a1);
    case 'updateWorkType': return _update('作業種別', a1);
    case 'deleteWorkType': return _del('作業種別', a1);

    // ── 出欠 ──
    case 'getAttendance': return a1 ? _getLike('出欠', 'date', a1) : _getAll('出欠');
    case 'getAttendanceByDate': return _getFiltered('出欠', 'date', a1);
    case 'addAttendance': a1.id = _genId('a'); return _add('出欠', a1);
    case 'updateAttendance': return _update('出欠', a1);
    case 'upsertAttendance': return _upsertByUserDate('出欠', a1, 'a');
    case 'deleteAttendance': return _delByUserDate('出欠', a1.userId, a1.date);
    case 'bulkAddAttendance': {
      var results = []; var bulkErrs = 0;
      for (var i = 0; i < a1.length; i++) {
        try { results.push(await _upsertByUserDate('出欠', a1[i], 'a')); }
        catch (e) { bulkErrs++; }
      }
      if (bulkErrs > 0) throw new Error(a1.length + '件中' + results.length + '件は保存できましたが、' + bulkErrs + '件は保存できませんでした。再読み込みして確認してください');
      return results;
    }

    // ── 日報 ──
    case 'getDaily': return a1 ? _getLike('日報', 'date', a1) : _getAll('日報');
    case 'getDailyByDate': return _getFiltered('日報', 'date', a1);
    case 'upsertDailyReport': return _upsertByUserDate('日報', a1, 'd');
    case 'deleteDailyReport': return _delByUserDate('日報', a1.userId, a1.date);

    // ── 送迎 ──
    case 'getTransportByDate': return _getFiltered('送迎', 'date', a1);
    case 'addTransport': a1.id = _genId('t'); return _add('送迎', a1);
    case 'updateTransport': return _update('送迎', a1);

    // ── 臨時利用 ──
    case 'getTempByMonth': return a1 ? _getLike('臨時利用', 'date', a1) : _getAll('臨時利用');
    case 'getTempByDate': return _getFiltered('臨時利用', 'date', a1);
    case 'addTempUser': a1.id = _genId('tmp'); a1.createdAt = new Date().toISOString(); return _add('臨時利用', a1);
    case 'deleteTempUser': return _del('臨時利用', a1);

    // ── 見学体験 ──
    case 'getTrials': return _getAll('見学体験');
    case 'addTrial': a1.id = _genId('tr'); a1.createdAt = new Date().toISOString(); return _add('見学体験', a1);
    case 'updateTrial': return _update('見学体験', a1);
    case 'deleteTrial': return _del('見学体験', a1);

    // ── 車両 ──
    case 'getVehicles': return _getAll('車両');
    case 'addVehicle': a1.id = _genId('v'); return _add('車両', a1);
    case 'updateVehicle': return _update('車両', a1);
    case 'deleteVehicle': return _del('車両', a1);

    // ── テンプレート ──
    case 'getTemplates': return _getAll('日報テンプレート');
    case 'addTemplate': a1.id = _genId('tpl'); return _add('日報テンプレート', a1);
    case 'updateTemplate': return _update('日報テンプレート', a1);
    case 'deleteTemplate': return _del('日報テンプレート', a1);

    // ── 設定 ──
    case 'getSettings': return _getSettings(true);
    case 'getEmailSettings': return _getEmailSettings();
    case 'updateSetting': return _updateSetting(a1, a2);
    case 'saveSetting': return _updateSetting(a1, a2);
    case 'getClosedDays':
      var settings = await _getSettings(false);
      var val = settings['closedDays_' + a1] || '';
      if (!val) return [];
      try { return JSON.parse(val); } catch (e) { throw new Error('閉所日データが壊れているため読み込めませんでした'); }
    case 'setClosedDays': return _updateSetting('closedDays_' + a1, JSON.stringify(a2));

    // ── 個別支援計画 ──
    case 'getSupportPlans':
      var pList = await _getFiltered('個別支援計画', 'userId', a1);
      if (!Array.isArray(pList)) pList = [];
      try {
        var uRes = await supabase.from('利用者').select('name').eq('id', a1).limit(1);
        if (uRes.data && uRes.data.length > 0 && uRes.data[0].name) {
          var uName = uRes.data[0].name;
          var missingUserIdPlans = await supabase.from('個別支援計画').select('*').is('userId', null).eq('userName', uName);
          if (missingUserIdPlans.data && missingUserIdPlans.data.length > 0) {
            for (var mIdx = 0; mIdx < missingUserIdPlans.data.length; mIdx++) {
              var mPlan = missingUserIdPlans.data[mIdx];
              var _repair = await supabase.from('個別支援計画').update({ userId: a1 }).eq('id', mPlan.id).select();
              if (_repair.error || !_repair.data || _repair.data.length === 0) {
                console.warn('getSupportPlans auto-repair not applied:', mPlan.id);
                continue;
              }
              mPlan.userId = a1;
              if (!pList.some(function (x) { return x.id === mPlan.id; })) {
                pList.push(mPlan);
              }
            }
          }
        }
      } catch (e) {
        console.warn('getSupportPlans fallback/auto-repair error:', e);
      }
      return pList;
    case 'getAllSupportPlans': return _getAll('個別支援計画');
    case 'upsertSupportPlan':
      // signatureDataUrl → signatureUrl に変換（画面側はsignatureUrlで読む）
      if (a1.signatureDataUrl !== undefined) { a1.signatureUrl = a1.signatureDataUrl; delete a1.signatureDataUrl; }
      if (a1.id) { var ex = await supabase.from('個別支援計画').select('id').eq('id', a1.id).limit(1); if (ex.data && ex.data.length > 0) return _update('個別支援計画', a1); }
      a1.id = _genId('sp'); a1.createdAt = new Date().toISOString(); return _add('個別支援計画', a1);
    case 'deleteSupportPlan': return _del('個別支援計画', a1);

    // ── アセスメント ──
    case 'getAssessment': return _getFiltered('アセスメント', 'userId', a1);
    case 'getAllAssessments': return _getAll('アセスメント');
    case 'upsertAssessment':
      if (a1.id) { var ex2 = await supabase.from('アセスメント').select('id').eq('id', a1.id).limit(1); if (ex2.data && ex2.data.length > 0) return _update('アセスメント', a1); }
      a1.id = _genId('as'); a1.createdAt = new Date().toISOString(); return _add('アセスメント', a1);
    case 'deleteAssessment': return _del('アセスメント', a1);

    // ── 会議録 ──
    case 'getMeetings': return _getFiltered('会議録', 'userId', a1);
    case 'upsertMeeting': {
      if (!a1.id) a1.id = _genId('mt');
      var ex3 = await supabase.from('会議録').select('id').eq('id', a1.id).limit(1);
      if (ex3.error) _throwErr(ex3.error);
      if (ex3.data && ex3.data.length > 0) return _update('会議録', a1);
      a1.createdAt = a1.createdAt || new Date().toISOString();
      try { return await _add('会議録', a1); }
      catch (e) { if (/duplicate|unique/i.test(String((e && e.message) || e))) return _update('会議録', a1); throw e; }
    }
    case 'deleteMeeting': return _del('会議録', a1);

    // ── 代理受領 ──
    case 'getProxyReceipts': return a1 ? _getFiltered('代理受領', 'serviceYearMonth', a1) : _getAll('代理受領');
    case 'saveProxyReceipt': {
      if (!a1 || !a1.userId || !/^\d{4}-\d{2}$/.test(String(a1.serviceYearMonth || ''))) throw new Error('対象者とサービス提供年月が正しく指定されていません');
      ['totalCost', 'copayAmount', 'proxyAmount'].forEach(function (kk) {
        if (a1[kk] !== undefined && a1[kk] !== '' && (isNaN(Number(a1[kk])) || Number(a1[kk]) < 0)) throw new Error('金額に負の値や数値でない値が入っています');
      });
      var prAll = await supabase.from('代理受領').select('id,createdAt').eq('userId', a1.userId).eq('serviceYearMonth', a1.serviceYearMonth).limit(1);
      if (prAll.error) _throwErr(prAll.error);
      if (prAll.data && prAll.data.length > 0) { a1.id = prAll.data[0].id; a1.createdAt = prAll.data[0].createdAt; return _update('代理受領', a1); }
      a1.id = _genId('pr'); a1.createdAt = new Date().toISOString(); return _add('代理受領', a1);
    }

    // ── 送迎ルート ──
    case 'getRoutesByDate': return _getFiltered('送迎ルート', 'date', a1);

    // ── ヒヤリハット ──
    case 'getIncidents': return _getAll('ヒヤリハット');
    case 'addIncident': a1.id = _genId('inc'); a1.createdAt = new Date().toISOString(); return _add('ヒヤリハット', a1);
    case 'updateIncident': a1.updatedAt = new Date().toISOString(); return _update('ヒヤリハット', a1);
    case 'deleteIncident': return _del('ヒヤリハット', a1);

    // ── 苦情・相談 ──
    case 'getComplaints': return _getAll('苦情相談');
    case 'addComplaint': a1.id = _genId('cmp'); a1.createdAt = new Date().toISOString(); return _add('苦情相談', a1);
    case 'updateComplaint': a1.updatedAt = new Date().toISOString(); return _update('苦情相談', a1);
    case 'deleteComplaint': return _del('苦情相談', a1);

    // ── 研修・委員会 ──
    case 'getTrainings': return _getAll('研修');
    // 研修アカデミー同期ではコースid／議事録idをそのままidに使う（採番し直さない）。
    // id指定時は既存行があれば更新、無ければそのidで登録する。
    case 'addTraining': {
      if (!a1.id) { a1.id = _genId('trn'); a1.createdAt = new Date().toISOString(); return _add('研修', a1); }
      var _trEx = await supabase.from('研修').select('id').eq('id', a1.id).limit(1);
      if (_trEx.error) _throwErr(_trEx.error);
      if (_trEx.data && _trEx.data.length > 0) { a1.updatedAt = new Date().toISOString(); return _update('研修', a1); }
      a1.createdAt = new Date().toISOString(); return _add('研修', a1);
    }
    case 'updateTraining': a1.updatedAt = new Date().toISOString(); return _update('研修', a1);
    case 'deleteTraining': return _del('研修', a1);
    case 'getTrainingReports': return _getAll('研修報告');
    case 'addTrainingReport': {
      if (!a1.id) { a1.id = _genId('trr'); a1.createdAt = new Date().toISOString(); return _add('研修報告', a1); }
      var _trrEx = await supabase.from('研修報告').select('id').eq('id', a1.id).limit(1);
      if (_trrEx.error) _throwErr(_trrEx.error);
      if (_trrEx.data && _trrEx.data.length > 0) { a1.updatedAt = new Date().toISOString(); return _update('研修報告', a1); }
      a1.createdAt = new Date().toISOString(); return _add('研修報告', a1);
    }
    case 'updateTrainingReport': a1.updatedAt = new Date().toISOString(); return _update('研修報告', a1);
    case 'deleteTrainingReport': return _del('研修報告', a1);

    // ── スタッフ出欠 ──
    case 'getStaffAttendance': return a1 ? _getLike('スタッフ出欠', 'date', a1) : _getAll('スタッフ出欠');
    case 'getStaffAttendanceByDate': return _getFiltered('スタッフ出欠', 'date', a1);
    case 'upsertStaffAttendance':
      var _saEx = await supabase.from('スタッフ出欠').select('id,startTime,endTime,breakMin').eq('staffId', a1.staffId).eq('date', a1.date).limit(1);
      if (_saEx.data && _saEx.data.length > 0) {
        a1.id = _saEx.data[0].id;
        if (!a1.startTime && _saEx.data[0].startTime) a1.startTime = _saEx.data[0].startTime;
        return _update('スタッフ出欠', a1);
      }
      a1.id = _genId('sa'); return _add('スタッフ出欠', a1);
    case 'getTodayShifts': return _getFiltered('シフト', 'date', a1);

    // ── シフト ──
    case 'getShiftData': return a1 ? _getLike('シフト', 'date', a1) : _getAll('シフト');
    case 'saveShiftCell':
      var _shRes = await supabase.from('シフト').select('id').eq('staffId', a1.staffId).eq('date', a1.date).limit(1);
      if (_shRes.error) _throwErr(_shRes.error);
      var _found = (_shRes.data && _shRes.data.length > 0) ? _shRes.data[0] : null;
      if (a1.pattern === '') {
        if (_found) return _del('シフト', _found.id);
        return null;
      }
      if (_found) { a1.id = _found.id; return _update('シフト', a1); }
      a1.id = _genId('sh'); return _add('シフト', a1);
    case 'saveShiftCellsBulk': {
      var _items = Array.isArray(a1) ? a1 : [];
      if (_items.length === 0) return { saved: 0 };
      // 重複キーは後勝ちで正規化
      var _dedupMap = {};
      var _ymSet = {};
      _items.forEach(function (it) {
        if (!it || !it.staffId || !it.date) return;
        _dedupMap[it.staffId + '|' + it.date] = it;
        _ymSet[String(it.date).slice(0, 7)] = true;
      });
      var _yms = Object.keys(_ymSet);
      var _exArrays = await Promise.all(_yms.map(function (ym) { return _getLike('シフト', 'date', ym); }));
      var _exMap = {};
      _exArrays.forEach(function (arr) {
        (arr || []).forEach(function (r) {
          if (r && r.staffId && r.date) _exMap[r.staffId + '|' + r.date] = r;
        });
      });
      var _toDelIds = [];
      var _toUpd = [];
      var _toIns = [];
      var _baseTs = Date.now();
      var _seq = 0;
      Object.keys(_dedupMap).forEach(function (k) {
        var it = _dedupMap[k];
        var ex = _exMap[k];
        if (it.pattern === '') {
          if (ex && ex.id) _toDelIds.push(ex.id);
        } else if (ex && ex.id) {
          if (ex.pattern !== it.pattern) {
            _toUpd.push({ id: ex.id, staffId: it.staffId, date: it.date, pattern: it.pattern });
          }
        } else {
          _seq++;
          _toIns.push({ id: 'sh_' + _baseTs + '_' + _seq + '_' + Math.random().toString(36).slice(2, 6), staffId: it.staffId, date: it.date, pattern: it.pattern });
        }
      });
      var _ops = [];
      for (var di = 0; di < _toDelIds.length; di += 100) {
        (function (chunk) {
          _ops.push((async function () {
            var dr = await supabase.from('シフト').delete().in('id', chunk).select();
            if (dr.error) _throwErr(dr.error);
            if (!dr.data || dr.data.length !== chunk.length) {
              throw new Error('権限がないため保存できませんでした（シフト削除 ' + (dr.data ? dr.data.length : 0) + '/' + chunk.length + '件）');
            }
          })());
        })(_toDelIds.slice(di, di + 100));
      }
      for (var ii = 0; ii < _toIns.length; ii += 100) {
        (function (chunk) {
          _ops.push((async function () {
            var ir = await supabase.from('シフト').insert(chunk).select();
            if (ir.error) _throwErr(ir.error);
            if (!ir.data || ir.data.length !== chunk.length) {
              throw new Error('権限がないため保存できませんでした（シフト登録 ' + (ir.data ? ir.data.length : 0) + '/' + chunk.length + '件）');
            }
          })());
        })(_toIns.slice(ii, ii + 100));
      }
      for (var ui = 0; ui < _toUpd.length; ui += 100) {
        (function (chunk) {
          _ops.push((async function () {
            var ur = await supabase.from('シフト').upsert(chunk, { onConflict: 'id' }).select();
            if (ur.error) {
              // upsert非対応環境向けフォールバック（並列UPDATE）
              await Promise.all(chunk.map(function (row) { return _update('シフト', row); }));
            } else if (!ur.data || ur.data.length !== chunk.length) {
              throw new Error('権限がないため保存できませんでした（シフト更新 ' + (ur.data ? ur.data.length : 0) + '/' + chunk.length + '件）');
            }
          })());
        })(_toUpd.slice(ui, ui + 100));
      }
      await Promise.all(_ops);
      return { saved: _toIns.length + _toUpd.length + _toDelIds.length };
    }
    case 'addRouteRecord': a1.id = _genId('rt'); a1.createdAt = new Date().toISOString(); return _add('送迎ルート', a1);
    case 'updateRouteRecord': return _update('送迎ルート', a1);
    case 'deleteRouteRecord': return _del('送迎ルート', a1);

    // ── BMI測定管理 ──
    case 'getBmiRecords': return _getBmiRecordsHelper(a1);
    case 'saveBmiRecord': return _saveBmiRecordHelper(a1);
    case 'deleteBmiRecord': return _deleteBmiRecordHelper(a1);

    // ── サイン保存 ──
    case 'saveSignatureForDate':
      // a1=userId, a2=date, a3=signatureDataUrl
      var sigR = await supabase.from('出欠').select('id').eq('userId', a1).eq('date', a2);
      if (sigR.error) _throwErr(sigR.error);
      if (!sigR.data || sigR.data.length === 0) {
        throw new Error('出欠記録が見つからないため、サインを保存できませんでした');
      }
      for (var sidx = 0; sidx < sigR.data.length; sidx++) {
        var _sigU = await supabase.from('出欠').update({ signature: a3 }).eq('id', sigR.data[sidx].id).select();
        if (_sigU.error) _throwErr(_sigU.error);
        _assertAffected(_sigU.data);
      }
      return { success: true };

    // ── ダッシュボード（複合クエリ）──
    case 'getDashboardData':
      var dAtt = await _getGte('出欠', 'date', a1);
      var dTemp = await _getGte('臨時利用', 'date', a1);
      var todayAtt = [], upcoming = [];
      dAtt.forEach(function (x) { if (String(x.date) === a1) todayAtt.push(x); upcoming.push(x); });
      var todayTemp = [], upcomingTemp = [];
      dTemp.forEach(function (x) { if (String(x.date) === a1) todayTemp.push(x); upcomingTemp.push(x); });
      return { todayAtt: todayAtt, upcoming: upcoming, todayTemp: todayTemp, upcomingTemp: upcomingTemp };

    // ── 初期データ（複合）──
    case 'getInitialData':
      var p = await Promise.all([_getAll('利用者'), _getAll('作業種別'), _getSettings(true), _getStaffAllOrNames()]);
      // 利用者のデフォルト補完
      var _iUsers = p[0].map(function (u) {
        if (!u.bentoPaymentMethod) u.bentoPaymentMethod = '工賃払い';
        if (u.contractStart === undefined || u.contractStart === null || u.contractStart === '') u.contractStart = '09:10';
        if (u.contractEnd === undefined || u.contractEnd === null || u.contractEnd === '') u.contractEnd = '16:30';
        if (u.breakMin === undefined || u.breakMin === null || u.breakMin === '') u.breakMin = '60';
        return u;
      });
      return { users: _iUsers, workTypes: p[1], settings: p[2], staff: p[3] };
    case 'getDeferredData':
      var p2 = await Promise.all([
        _getAll('車両').catch(function () { return []; }),
        _getAll('日報テンプレート').catch(function () { return []; }),
        _getAll('見学体験').catch(function () { return []; })
      ]);
      return { vehicles: p2[0], templates: p2[1], trials: p2[2] };

    // ── 帳票系（クライアント側で完全計算）──
    case 'getAttendanceList': return _calcAttendanceList(a1);
    case 'getWorkTypeSummary': return _calcWorkTypeSummary(a1);
    case 'getUtilizationData': return _calcUtilizationData(a1);
    case 'getWageDetailPerUser': return _calcWageDetailPerUser(a1);
    case 'getAnnualWageDetail': return _calcAnnualWageDetail(a1);
    case 'getWageCSV': return a1 ? _getLike('出欠', 'date', a1) : _getAll('出欠');
    case 'getServiceRecordData': return _calcServiceRecordData(a1);

    // ── ルート計算（Maps API不要版：概算+Googleマップリンク）──
    case 'calcSmartRoutes': return _calcSmartRoutes(a1, a2, a3);
    case 'calcOptimalRoute': return _calcOptimalRoute(a1, a2, a3);
    case 'calcFixedOrderRoute': return _calcFixedOrderRoute(a1, a2, a3);

    // ── メール送信 ──
    // 実際には送信していないのに成功を返さない。メール送信は画面側の
    // execSendEmail / execSendEmailDirect が行う。
    case 'sendPlanEmail':
      throw new Error('Supabaseアダプター: 「sendPlanEmail」は未対応です（メールは画面の送信ボタンから送ってください）');

    // ── 国保連レセプトCSV生成 ──
    case 'generateKokuhoReceiptCSV': return _generateKokuhoReceiptCSV(a1, a2, a3);

    // ── 過去食事提供実績の摂食率(10割)一括補完 ──
    case 'batchFillMealRate': return _batchFillMealRate(a1);

    // ── アプリURL ──
    case 'getAppUrl': return window.location.origin + window.location.pathname;

    default:
      console.warn('未対応のgas関数:', fn, args);
      throw new Error('Supabaseアダプター: 「' + fn + '」は未対応です');
  }
}

console.log('✅ Supabaseアダプター読み込み完了');

// ═══ ルート計算ヘルパー（Maps API不要版）═══
function _getUserRawAddressForRoute(u, pattern) {
  if (!u) return '';
  var addrs = [];
  if (u.addresses) {
    try { addrs = typeof u.addresses === 'string' ? JSON.parse(u.addresses) : u.addresses; } catch (e) { }
  }
  if (Array.isArray(addrs) && addrs.length > 0) {
    var pat = pattern || 'morning';
    var isM = (pat === 'morning' || pat === '往路' || pat === '行き' || pat === 'pickup');
    var found = addrs.find(function (a) { return isM ? a.isPickup : a.isDropoff; });
    if (found) {
      var full = (found.prefecture || '') + (found.city || '') + (found.address || '');
      if (full.trim()) return full.trim();
    }
    var first = addrs[0];
    var firstFull = (first.prefecture || '') + (first.city || '') + (first.address || '');
    if (firstFull.trim()) return firstFull.trim();
  }
  return ((u.prefecture || '') + (u.city || '') + (u.address || '')).trim();
}

function _buildMapsUrl(facilityAddr, users, pattern) {
  var fac = (facilityAddr && String(facilityAddr).trim() !== 'undefined') ? facilityAddr : '大阪府豊中市小曽根1丁目10-23';
  var waypoints = [];
  for (var i = 0; i < users.length; i++) {
    var a = _getUserRawAddressForRoute(users[i], pattern);
    if (a && String(a).trim() !== 'undefined' && a.trim() !== '') waypoints.push(encodeURIComponent(a.trim()));
  }
  var base = 'https://www.google.com/maps/dir/?api=1';
  var origin = encodeURIComponent(String(fac).trim());
  var dest = encodeURIComponent(String(fac).trim());
  var url = base + '&origin=' + origin + '&destination=' + dest + '&travelmode=driving&avoid=tolls,highways';
  if (waypoints.length > 0) {
    url += '&waypoints=' + waypoints.join('%7C');
  }
  return url;
}

function _estimateRouteMinutes(ordered) {
  if (!ordered || ordered.length === 0) return { totalMinutes: 60, drivingMinutes: 50, oneWayMinutes: 30 };
  var maxOneWay = 10;
  for (var i = 0; i < ordered.length; i++) {
    var addr = String(ordered[i].address || '');
    var m = 10;
    if (addr.indexOf('箕面') >= 0 || addr.indexOf('池田') >= 0) {
      m = 30; // 箕面・池田エリアは片道30分
    } else if (addr.indexOf('千里') >= 0 || addr.indexOf('少路') >= 0 || addr.indexOf('緑丘') >= 0 || addr.indexOf('東豊中') >= 0 || addr.indexOf('吹田') >= 0) {
      m = 20; // 豊中北部・吹田エリアは片道20分
    } else if (addr.indexOf('小曽根') >= 0 || addr.indexOf('庄内') >= 0 || addr.indexOf('服部') >= 0 || addr.indexOf('曽根') >= 0) {
      m = 10; // 事業所周辺（小曽根・庄内・服部）は片道10分
    }
    if (m > maxOneWay) maxOneWay = m;
  }
  var drivingMin = (ordered.length === 1) ? (maxOneWay * 2) : (maxOneWay * 2 + (ordered.length - 1) * 5);
  var pickupMin = ordered.length * 5;
  var totalMin = drivingMin + pickupMin;
  return { totalMinutes: totalMin, drivingMinutes: drivingMin, oneWayMinutes: maxOneWay };
}

async function _calcOptimalRoute(userIds, pattern, targetTime, date) {
  var allUsers = await _getAll('利用者'); var settings = await _getSettings(false);
  var facilityAddr = settings.facilityAddress || settings.address || '大阪府豊中市小曽根1丁目10-23';
  var targetDate = (typeof date === 'string' && date.length >= 10) ? date.slice(0, 10) : '';
  var ordered = [];
  for (var i = 0; i < userIds.length; i++) {
    for (var j = 0; j < allUsers.length; j++) {
      if (String(allUsers[j].id) === String(userIds[i])) {
        var u = allUsers[j];
        var effU = (targetDate && typeof getUserScheduleForDate === 'function') ? Object.assign({}, u, getUserScheduleForDate(u, targetDate)) : u;
        var addr = _getUserRawAddressForRoute(effU, pattern);
        var cStart = effU.contractStart ? effU.contractStart : '09:10';
        var cEnd = effU.contractEnd ? effU.contractEnd : '16:30';
        ordered.push({ id: effU.id, name: effU.name, address: addr, scheduleStart: cStart, scheduleEnd: cEnd, contractStart: cStart, contractEnd: cEnd }); break;
      }
    }
  }
  var timeInfo = _estimateRouteMinutes(ordered);
  var totalMin = timeInfo.totalMinutes, drivingMin = timeInfo.drivingMinutes, oneWay = timeInfo.oneWayMinutes;
  var departTime = '', arriveTime = '';

  if (pattern === 'morning') {
    // 朝：お迎え時刻（contractStart 例: 09:10）を基準に計算
    var pickupTime = targetTime || (ordered[0] ? (ordered[0].contractStart || '09:10') : '09:10');
    var pp = pickupTime.split(':');
    var pickupMin = Number(pp[0]) * 60 + Number(pp[1] || 0);
    var depMin = Math.max(0, pickupMin - oneWay);
    var arrMin = depMin + totalMin;

    departTime = String(Math.floor(depMin / 60)).padStart(2, '0') + ':' + String(depMin % 60).padStart(2, '0');
    arriveTime = String(Math.floor(arrMin / 60)).padStart(2, '0') + ':' + String(arrMin % 60).padStart(2, '0');
  } else {
    // 夕：契約時間終了（contractEnd 例: 16:30）をご自宅着時刻として事業所発を逆算
    var dropTime = targetTime || (ordered[0] ? (ordered[0].contractEnd || '16:30') : '16:30');
    var dp = dropTime.split(':');
    var dropMin = Number(dp[0]) * 60 + Number(dp[1] || 0);
    var depMin = Math.max(0, dropMin - oneWay);
    var arrMin = depMin + totalMin;

    departTime = String(Math.floor(depMin / 60)).padStart(2, '0') + ':' + String(depMin % 60).padStart(2, '0');
    arriveTime = String(Math.floor(arrMin / 60)).padStart(2, '0') + ':' + String(arrMin % 60).padStart(2, '0');
  }

  return { orderedUsers: ordered, totalMinutes: totalMin, drivingMinutes: drivingMin, facilityAddress: facilityAddr, mapsUrl: _buildMapsUrl(facilityAddr, ordered, pattern), departTime: departTime, arriveTime: arriveTime };
}

async function _calcFixedOrderRoute(userIds, pattern, targetArriveTime) {
  return _calcOptimalRoute(userIds, pattern, targetArriveTime);
}

async function _calcSmartRoutes(userIds, pattern, date) {
  var allUsers = await _getAll('利用者'); var att = await _getFiltered('出欠', 'date', date);
  var settings = await _getSettings(false);
  var facilityAddr = settings.facilityAddress || settings.address || '大阪府豊中市小曽根1丁目10-23';
  var candidates = [];
  for (var i = 0; i < userIds.length; i++) {
    var u = null; for (var j = 0; j < allUsers.length; j++) { if (String(allUsers[j].id) === String(userIds[i])) { u = allUsers[j]; break; } }
    if (!u) continue;
    var effU = (date && typeof getUserScheduleForDate === 'function') ? Object.assign({}, u, getUserScheduleForDate(u, date)) : u;
    var addr = _getUserRawAddressForRoute(effU, pattern); if (!addr || addr.length < 3) continue;
    var sTime = effU.contractStart ? effU.contractStart : '09:10';
    var eTime = effU.contractEnd ? effU.contractEnd : '16:30';
    var timeKey = pattern === 'morning' ? sTime : eTime;
    var tp = timeKey.split(':'); var timeMin = Number(tp[0]) * 60 + Number(tp[1] || 0);
    candidates.push({ id: u.id, name: u.name, address: addr, startTime: sTime, endTime: eTime, timeKey: timeKey, timeMin: timeMin });
  }
  candidates.sort(function (a, b) { return a.timeMin - b.timeMin; });
  if (candidates.length === 0) return { trips: [], pattern: pattern };
  // グループ分け：到着/退勤時間が30分以内の利用者を同じ便にまとめる
  var trips = []; var cur = [candidates[0]];
  for (var ci = 1; ci < candidates.length; ci++) {
    var diff = candidates[ci].timeMin - candidates[ci - 1].timeMin;
    if (diff <= 30) { cur.push(candidates[ci]); }
    else { trips.push(cur); cur = [candidates[ci]]; }
  }
  trips.push(cur);
  // 各トリップの結果（常に「着時刻」を基準に出発時刻を逆算）
  var results = [];
  for (var ti = 0; ti < trips.length; ti++) {
    var trip = trips[ti];
    var timeInfo = _estimateRouteMinutes(trip);
    var routeMin = timeInfo.totalMinutes;
    var drivingMin = timeInfo.drivingMinutes;
    var oneWay = timeInfo.oneWayMinutes;
    var departTime = '', arriveTime = '';
    if (pattern === 'morning') {
      // 朝：ご自宅お迎え時刻基準
      var pickupTime = trip[0].timeKey || '09:10';
      var pMin = Number(pickupTime.split(':')[0]) * 60 + Number(pickupTime.split(':')[1] || 0);
      var depMin = Math.max(0, pMin - oneWay);
      var arrMin = depMin + routeMin;
      departTime = String(Math.floor(depMin / 60)).padStart(2, '0') + ':' + String(depMin % 60).padStart(2, '0');
      arriveTime = String(Math.floor(arrMin / 60)).padStart(2, '0') + ':' + String(arrMin % 60).padStart(2, '0');
    } else {
      // 夕：ご自宅送りの着時刻（例: 16:30）を基準に事業所発を逆算
      var dropTime = trip[0].timeKey || '16:30';
      var dMin = Number(dropTime.split(':')[0]) * 60 + Number(dropTime.split(':')[1] || 0);
      var depMin = Math.max(0, dMin - oneWay);
      var arrMin = depMin + routeMin;
      departTime = String(Math.floor(depMin / 60)).padStart(2, '0') + ':' + String(depMin % 60).padStart(2, '0');
      arriveTime = String(Math.floor(arrMin / 60)).padStart(2, '0') + ':' + String(arrMin % 60).padStart(2, '0');
    }

    results.push({
      tripIndex: ti + 1, users: trip,
      userIds: trip.map(function (t) { return t.id; }),
      userNames: trip.map(function (t) { return t.name; }),
      departTime: departTime, arriveTime: arriveTime,
      totalMinutes: routeMin, drivingMinutes: drivingMin,
      facilityAddress: facilityAddr,
      mapsUrl: _buildMapsUrl(facilityAddr, trip, pattern),
      timeSlots: trip.map(function (t) { return { name: t.name, time: pattern === 'morning' ? t.startTime : t.endTime }; })
    });
  }
  return { trips: results, pattern: pattern, facilityAddress: facilityAddr };
}
// ═══ 帳票計算ヘルパー ═══
function _calcNetH(rec, user) {
  if (rec.actualHours !== undefined && rec.actualHours !== null && rec.actualHours !== '') {
    var _ah = Number(rec.actualHours); return isFinite(_ah) ? Math.min(24, Math.max(0, _ah)) : 0;
  }
  function toMin(t) { var p = String(t).split(':').map(Number); return p[0] * 60 + (p[1] || 0); }
  var effUser = user;
  if (user && rec && rec.date && typeof getUserScheduleForDate === 'function') {
    var sch = getUserScheduleForDate(user, rec.date);
    effUser = Object.assign({}, user, sch);
  }
  var sSch = (effUser && effUser.scheduleStart) ? String(effUser.scheduleStart) : (rec.scheduleStart ? String(rec.scheduleStart) : '10:00');
  var eSch = (effUser && effUser.scheduleEnd) ? String(effUser.scheduleEnd) : (rec.scheduleEnd ? String(rec.scheduleEnd) : '16:00');
  var brk = (rec.breakMin !== undefined && rec.breakMin !== null && rec.breakMin !== '') ? Number(rec.breakMin) : ((effUser && effUser.breakMin !== undefined && effUser.breakMin !== null && effUser.breakMin !== '') ? Number(effUser.breakMin) : 60);
  var rawMin = Math.max(0, toMin(eSch) - toMin(sSch) - brk);
  var baseH = rawMin / 60;

  var amId = rec.workTypeId || (effUser ? effUser.workTypeId : '') || '';
  var defaultPm = (effUser && effUser.workTypeIdPm !== undefined && effUser.workTypeIdPm !== null && effUser.workTypeIdPm !== '') ? effUser.workTypeIdPm : amId;
  var pmId = (rec.workTypeIdPm !== undefined && rec.workTypeIdPm !== null && rec.workTypeIdPm !== '') ? rec.workTypeIdPm : defaultPm;
  var isAmNone = (!amId || amId === 'none' || amId === 'なし');
  var isPmNone = (pmId === 'none' || pmId === 'なし');

  if (isAmNone && isPmNone) return 0;

  var sMin = toMin(sSch), eMin = toMin(eSch);
  var isAmOnlyUser = (eMin <= 12 * 60 + 30);
  var isPmOnlyUser = (sMin >= 12 * 60 + 30);

  if (isAmOnlyUser) return isAmNone ? 0 : baseH;
  if (isPmOnlyUser) return isPmNone ? 0 : baseH;

  if ((!isAmNone && isPmNone) || (isAmNone && !isPmNone)) return baseH / 2;
  return baseH;
}
function _findWt(wts, amId, pmId) {
  var wtAm = null, wtPm = null;
  var isAmNone = (!amId || amId === 'none' || amId === 'なし');
  var isPmNone = (pmId === 'none' || pmId === 'なし');
  if (Array.isArray(wts)) {
    for (var w = 0; w < wts.length; w++) {
      if (!isAmNone && String(wts[w].id) === String(amId)) wtAm = wts[w];
      if (!isPmNone && String(wts[w].id) === String(pmId)) wtPm = wts[w];
    }
  }
  return { am: wtAm, pm: wtPm, isAmNone: isAmNone, isPmNone: isPmNone };
}
function _calcRecWage(rec, wts, user) {
  var effUser = user;
  if (user && rec && rec.date && typeof getUserScheduleForDate === 'function') {
    var sch = getUserScheduleForDate(user, rec.date);
    effUser = Object.assign({}, user, sch);
  }
  var netH = _calcNetH(rec, effUser); if (netH <= 0) return { netH: 0, wage: 0 };
  var amVal = rec.workTypeId || (effUser ? effUser.workTypeId : '') || '';
  var defaultPm = (effUser && effUser.workTypeIdPm !== undefined && effUser.workTypeIdPm !== null && effUser.workTypeIdPm !== '') ? effUser.workTypeIdPm : amVal;
  var pmVal = (rec.workTypeIdPm !== undefined && rec.workTypeIdPm !== null && rec.workTypeIdPm !== '') ? rec.workTypeIdPm : defaultPm;
  var wt = _findWt(wts, amVal, pmVal);
  if (wt.isAmNone && wt.isPmNone) return { netH: netH, wage: 0 };
  if (!wt.isAmNone && wt.isPmNone) {
    var rt = wt.am ? Number(wt.am.rate) || 0 : 0;
    return { netH: netH, wage: netH * rt };
  }
  if (wt.isAmNone && !wt.isPmNone) {
    var rt = wt.pm ? Number(wt.pm.rate) || 0 : 0;
    return { netH: netH, wage: netH * rt };
  }
  // 不明な作業種別は他方・先頭の単価で代用しない（分かる側の半分だけ計算、未知側は0円）
  if (wt.am && wt.pm && String(wt.am.id) === String(wt.pm.id)) {
    return { netH: netH, wage: netH * (Number(wt.am.rate) || 0) };
  }
  if (!wt.am || !wt.pm) {
    var knownWt = wt.am || wt.pm;
    return { netH: netH, wage: knownWt ? (netH / 2) * (Number(knownWt.rate) || 0) : 0 };
  }
  var half = netH / 2; return { netH: netH, wage: half * (Number(wt.am.rate) || 0) + half * (Number(wt.pm.rate) || 0) };
}
function _getBentoCount(rec) {
  if (!rec || rec.bento === undefined || rec.bento === null || rec.bento === '') return 0;
  var s = String(rec.bento).trim();
  var m = s.match(/^(\d+)\s*(食|個)?$/);
  if (m) return Math.min(10, Math.max(0, parseInt(m[1], 10) || 0));
  if (['あり', 'true', '要', '体験食(無料)', 'あり(無料)', '無料', '体験食'].indexOf(s) >= 0) return 1;
  if (s.indexOf('無料') >= 0 || s.indexOf('体験') >= 0) return 1;
  return 0;
}
function _bentoValueForRec(rec, user) {
  if (rec && rec.bento !== undefined && rec.bento !== null && String(rec.bento) !== '') return rec.bento;
  var effU = (user && rec && rec.date && typeof getUserScheduleForDate === 'function') ? Object.assign({}, user, getUserScheduleForDate(user, rec.date)) : user;
  return effU ? effU.bento : '';
}
function _transportForRec(rec, user) {
  if (rec && rec.transportationAllowance !== undefined && rec.transportationAllowance !== null && rec.transportationAllowance !== '') {
    var v = Number(rec.transportationAllowance); return isFinite(v) ? v : 0;
  }
  var effU = (user && rec && rec.date && typeof getUserScheduleForDate === 'function') ? Object.assign({}, user, getUserScheduleForDate(user, rec.date)) : user;
  var v2 = Number(effU && effU.transportationAllowance); return isFinite(v2) ? v2 : 0;
}
function _copayDeduction(user, days) {
  var limit = Math.max(0, parseInt(String((user && user.copayAmount) || '0').replace(/[,円]/g, ''), 10) || 0);
  return { limit: limit, ded: (limit > 0 && days > 0) ? Math.min(limit, Math.floor(days * 604 * 10.54 * 0.1)) : 0 };
}
// 欠席日等に付いた特別手当（保持仕様は変えない）を集計から消さないための合計
function _absentDailyBonus(user, allAtt, ym) {
  return (allAtt || []).filter(function (a) {
    return String(a.userId) === String(user.id) && String(a.date || '').indexOf(ym) === 0 &&
      ['欠席', '体調不良', '通院', '調整休'].indexOf(a.status) >= 0;
  }).reduce(function (sum, r) { var v = Number(r.dailyBonus); return sum + (isFinite(v) ? v : 0); }, 0);
}
function _allowanceBonus(user, recs, ym, kk, activeAls, overrideMap, allAtt, kaikinBonus) {
  var bonus = 0; var details = [];
  var dailyBonus = recs.reduce(function (sum, r) { var v = Number(r.dailyBonus); return sum + (isFinite(v) ? v : 0); }, 0)
    + _absentDailyBonus(user, allAtt, ym);
  if (activeAls.length > 0) {
    activeAls.forEach(function (a) {
      var overrideVal = overrideMap ? overrideMap[ym + '_' + user.id + '_' + a.name] : undefined;
      var match = false;
      if (overrideVal === true) match = true;
      else if (overrideVal === false) match = false;
      else if (a.condition === 'kaikin') match = kk.kaikin;
      else if (a.condition === 'seikin') match = !kk.kaikin && kk.ng <= 2 && kk.ok > 0;
      else if (a.condition === 'all') match = recs.length > 0;
      else if (a.condition === 'birthday') { if (user.birthdate) match = String(user.birthdate).substring(5, 7) === ym.split('-')[1]; }
      else if (a.condition === 'days_over') match = recs.length >= (parseInt(a.conditionValue, 10) || 0);
      else if (a.condition === 'no_pickup') {
        var up = user.pickup;
        if (recs.length > 0 && typeof getUserScheduleForDate === 'function') up = getUserScheduleForDate(user, recs[0].date).pickup;
        match = recs.length > 0 && !_isPickupUser(up);
      }
      else if (a.condition === 'custom') match = false; // カスタムは保存済みoverrideがONの場合のみ（上記で判定済み）
      if (match) { var amt = Number(a.amount) || 0; bonus += amt; details.push({ name: a.name, amount: amt }); }
    });
  } else if (kk.kaikin) { var _kb = Math.max(0, Number(kaikinBonus) || 0); if (_kb > 0) { bonus = _kb; details.push({ name: '皆勤手当', amount: _kb }); } }
  if (dailyBonus !== 0) { bonus += dailyBonus; details.push({ name: '特別手当', amount: dailyBonus }); }
  return { bonus: bonus, details: details, dailyBonus: dailyBonus };
}
function _isBento(rec) { return _getBentoCount(rec) > 0; }
function _isAttend(rec) { return ['出席', '遅刻', '早退'].indexOf(rec.status) >= 0; }
function _checkKaikin(user, allAtt, ym, closedDays) {
  var recs = allAtt.filter(function (a) { return String(a.userId) === String(user.id); });
  var p = ym.split('-'); var y = Number(p[0]), m = Number(p[1]);
  var dim = new Date(y, m, 0).getDate();
  var todayStr = (typeof today === 'function') ? today() : new Date().toISOString().slice(0, 10);
  closedDays = closedDays || [];
  var ok = 0, ng = 0, pending = 0, expected = 0;
  var hasAdjOff = recs.some(function (r) { return String(r.date || '').indexOf(ym) === 0 && r.status === '調整休'; });
  for (var d = 1; d <= dim; d++) {
    var ds = ym + '-' + String(d).padStart(2, '0');
    if (user.enrollDate && user.enrollDate > ds) continue;
    if (user.endDate && user.endDate < ds) continue;
    if (closedDays.indexOf(ds) >= 0) continue;
    var eff = user;
    if (typeof getUserScheduleForDate === 'function') eff = Object.assign({}, user, getUserScheduleForDate(user, ds));
    var sd = (eff.scheduleDays || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
    if (sd.length === 0) continue;
    var dow = ['日', '月', '火', '水', '木', '金', '土'][new Date(y, m - 1, d).getDay()];
    if (sd.indexOf(dow) < 0) continue;
    var rec = recs.find(function (r) { return String(r.date) === ds; });
    if (rec && rec.status === '調整休') { hasAdjOff = true; continue; }
    expected++;
    if (ds > todayStr) continue;
    if (!rec || rec.status === '予定') { pending++; continue; }
    if (rec.status === '出席') ok++;
    else if (['遅刻', '早退'].indexOf(rec.status) >= 0) { ok++; ng++; }
    else ng++;
  }
  return { kaikin: !hasAdjOff && ng === 0 && ok > 0 && pending === 0, ok: ok, ng: ng, pending: pending, expected: expected };
}
function _closedDaysFromSettings(settings, ym) {
  try {
    var raw = settings['closedDays_' + ym];
    if (raw === undefined || raw === null || raw === '') return null;
    var parsed = (typeof raw === 'string') ? JSON.parse(raw) : raw;
    return Array.isArray(parsed) ? parsed : null;
  } catch (e) { return null; }
}
function _openDaysInMonth(settings, ym) {
  var p = ym.split('-'); var y = Number(p[0]), m = Number(p[1]);
  var dim = new Date(y, m, 0).getDate();
  var closed = _closedDaysFromSettings(settings, ym);
  if (closed) {
    var uniq = {};
    closed.forEach(function (ds) { if (String(ds).indexOf(ym) === 0) uniq[ds] = 1; });
    return Math.max(0, dim - Object.keys(uniq).length);
  }
  var sundays = 0;
  for (var d = 1; d <= dim; d++) if (new Date(y, m - 1, d).getDay() === 0) sundays++;
  return dim - sundays;
}

function _confirmedWageMap(settings, ym) {
  try {
    var raw = settings && settings['wageConfirmed_' + ym];
    if (!raw) return null;
    var obj = (typeof raw === 'string') ? JSON.parse(raw) : raw;
    if (!obj || !obj.confirmed || !Array.isArray(obj.users)) return null;
    var map = {};
    obj.users.forEach(function (cu) { if (cu && cu.userId !== undefined) map[String(cu.userId)] = cu; });
    return { conf: obj, map: map };
  } catch (e) { return null; }
}
function _usersWithConfirmed(us, confInfo) {
  if (!confInfo) return us;
  var list = us.slice();
  confInfo.conf.users.forEach(function (cu) {
    if (!list.some(function (u) { return String(u.id) === String(cu.userId); })) {
      list.push({ id: cu.userId, name: cu.name || '', serviceType: 'Ｂ型' });
    }
  });
  // 確定データの並び順で返す（確定外は含めない）
  return confInfo.conf.users.map(function (cu) {
    var found = list.find(function (u) { return String(u.id) === String(cu.userId); });
    return Object.assign({}, found, { name: cu.name || found.name });
  });
}

async function _calcAttendanceList(ym) {
  var us = await _getAll('利用者'); var wts = await _getAll('作業種別'); var att = await _getLike('出欠', 'date', ym);
  var settings = await _getSettings(false); var bentoPrice = Number(settings.bentoPrice) || 100;
  var configuredAls = [];
  try { configuredAls = JSON.parse(settings.allowances || '[]'); } catch (e) { }
  var activeAls = configuredAls.filter(function (a) { return a.enabled !== false; });
  var confInfoAtt = _confirmedWageMap(settings, ym);
  var result = [];
  _usersWithConfirmed(us, confInfoAtt).forEach(function (user) {
    var cuAtt = confInfoAtt ? confInfoAtt.map[String(user.id)] : null;
    if (confInfoAtt && !cuAtt) return;
    if (!cuAtt && ((user.enrollDate && user.enrollDate > ym + '-31') || (user.endDate && user.endDate < ym + '-01'))) return;
    var recs = att.filter(function (a) { return String(a.userId) === String(user.id) && _isAttend(a); });
    if (recs.length === 0 && !cuAtt && _absentDailyBonus(user, att, ym) === 0) return;
    var tServiceMin = 0, tWM = 0, tBM = 0, tW = 0, bc = 0, bcDeduct = 0, bcDaily = 0, bcNext = 0;
    recs.forEach(function (rec) {
      var effU = (user && rec && rec.date && typeof getUserScheduleForDate === 'function') ? Object.assign({}, user, getUserScheduleForDate(user, rec.date)) : user;
      var netH = _calcNetH(rec, user);
      var sMin = Math.round(netH * 60);
      var sTime = rec.startTime || rec.in || rec.clockIn || rec.scheduleStart || (effU ? effU.scheduleStart : '') || '10:00';
      var eTime = rec.endTime || rec.out || rec.clockOut || rec.scheduleEnd || (effU ? effU.scheduleEnd : '') || '16:00';
      var sp = String(sTime).split(':'), ep = String(eTime).split(':');
      var wm = Number(ep[0]) * 60 + Number(ep[1]) - Number(sp[0]) * 60 - Number(sp[1]);
      var brk = (rec.breakMin !== undefined && rec.breakMin !== null && rec.breakMin !== '') ? Number(rec.breakMin) : ((effU && effU.breakMin !== undefined && effU.breakMin !== null && effU.breakMin !== '') ? Number(effU.breakMin) : 0);
      tServiceMin += sMin; tWM += wm; tBM += brk; tW += _calcRecWage(rec, wts, user).wage;
      var bVal = _bentoValueForRec(rec, user);
      var bCount = _getBentoCount({ bento: bVal });
      if (bCount > 0) {
        bc += bCount;
        var pm = rec.bentoPaymentMethod || (effU && effU.bentoPaymentMethod) || '工賃払い';
        var isFreeMeal = String(bVal || '').includes('無料') || String(bVal || '').includes('体験');
        if (isFreeMeal || pm === '無料' || pm === '対象外' || pm === 'なし') {
          // 無料体験食・対象外・なし：工賃控除しない
        } else if (pm === '当日') bcDaily += bCount;
        else if (pm === '月末締め翌月払い' || pm === '月末締め翌月払い（振込）' || pm === '翌月払い' || pm === '翌月' || pm.indexOf('翌月') >= 0 || pm.indexOf('振込') >= 0) bcNext += bCount;
        else if (pm === '工賃払い') bcDeduct += bCount;
      }
    });
    var tTrans = recs.reduce(function (sum, r) { return sum + _transportForRec(r, user); }, 0);
    var net = Math.max(0, tWM - tBM);
    var closedDays = _closedDaysFromSettings(settings, ym) || [];
    var kk = _checkKaikin(user, att, ym, closedDays);
    var overrideMap = {};
    try { overrideMap = JSON.parse(settings.userAllowanceMap || '{}'); } catch (e) { }
    var alRes = _allowanceBonus(user, recs, ym, kk, activeAls, overrideMap, att, settings.kaikinBonus);
    var bonus = alRes.bonus;
    var copay = _copayDeduction(user, recs.length);
    var wageRounded = Math.round(tW);
    var bentoDedAmt = bcDeduct * bentoPrice;
    var totalAmt = wageRounded + bonus - bentoDedAmt - copay.ded + tTrans;
    var dispDays = recs.length;
    if (cuAtt) {
      bonus = Number(cuAtt.bonus) || 0;
      bentoDedAmt = Number(cuAtt.bentoDed) || 0;
      copay = { limit: (cuAtt.copayLimit !== undefined && cuAtt.copayLimit !== null) ? Math.max(0, Number(cuAtt.copayLimit) || 0) : copay.limit, ded: Number(cuAtt.copayDed) || 0 };
      tTrans = Number(cuAtt.trans) || 0;
      wageRounded = (Number(cuAtt.allocatedGross) || 0) - bonus;
      totalAmt = Math.round(Number(cuAtt.total) || 0);
      dispDays = Number(cuAtt.days) || 0;
      tServiceMin = (cuAtt.attWorkMin !== undefined && cuAtt.attWorkMin !== null) ? (Number(cuAtt.attWorkMin) || 0) : Math.round((Number(cuAtt.hours) || 0) * 60);
      tBM = (cuAtt.attBreakMin !== undefined && cuAtt.attBreakMin !== null) ? (Number(cuAtt.attBreakMin) || 0) : 0;
      net = (cuAtt.attNetMin !== undefined && cuAtt.attNetMin !== null) ? (Number(cuAtt.attNetMin) || 0) : tServiceMin;
      if (cuAtt.bcDeduct !== undefined && cuAtt.bcDeduct !== null) {
        bcDeduct = Number(cuAtt.bcDeduct) || 0;
        bcDaily = Number(cuAtt.bcDaily) || 0;
        bcNext = Number(cuAtt.bcNext) || 0;
        bc = (cuAtt.bc !== undefined && cuAtt.bc !== null) ? (Number(cuAtt.bc) || 0) : (bcDeduct + bcDaily + bcNext);
      } else {
        bcDeduct = (bentoPrice > 0 && bentoDedAmt % bentoPrice === 0) ? (bentoDedAmt / bentoPrice) : 0;
        bc = bcDeduct + bcDaily + bcNext;
      }
    }
    result.push({ id: user.id, name: user.name, serviceType: user.serviceType || 'Ｂ型', days: dispDays, workMin: tServiceMin, breakMin: tBM, netMin: net, avgNetMin: dispDays > 0 ? Math.round(tServiceMin / dispDays) : 0, bonus: bonus, wage: wageRounded, transportAllowance: tTrans, bentoCount: bc, bentoDeductCount: bcDeduct, bentoDailyCount: bcDaily, bentoNextCount: bcNext, bentoDed: bentoDedAmt, copayDed: copay.ded, total: totalAmt });
  });
  return { users: result, bentoPrice: bentoPrice };
}

function _isPickupUser(val) {
  if (!val) return false;
  var s = String(val).trim();
  return s !== '' && s !== 'なし' && s !== '0' && s !== 'false' && s !== '自力' && s !== '不要';
}

async function _calcWageDetailPerUser(ym) {
  var us = await _getAll('利用者'); var wts = await _getAll('作業種別'); var att = await _getLike('出欠', 'date', ym);
  var settings = await _getSettings(false); var bentoPrice = Number(settings.bentoPrice) || 100;
  var companyName = settings.companyName || settings.facilityName || '事業所';
  var payDay = settings.payDay || '翌月23日';
  var yy = Number(ym.split('-')[0]), mm = Number(ym.split('-')[1]);
  var pM = mm + 1, pY = yy; if (pM > 12) { pM = 1; pY++; }
  var pD = 23; try { pD = Number(payDay.replace(/[^0-9]/g, '')) || 23; } catch (e) { }
  var payDateStr = pY + '年' + pM + '月' + pD + '日';

  var configuredAls = [];
  try { configuredAls = JSON.parse(settings.allowances || '[]'); } catch (e) { }
  var activeAls = configuredAls.filter(function (a) { return a.enabled !== false; });

  var confInfoDetail = _confirmedWageMap(settings, ym);
  var confirmedUserMap = confInfoDetail ? confInfoDetail.map : null;

  var result = [];
  _usersWithConfirmed(us, confInfoDetail).forEach(function (user) {
    var cuDetail = confirmedUserMap ? confirmedUserMap[String(user.id)] : null;
    if (confInfoDetail && !cuDetail) return;
    if (!cuDetail && ((user.enrollDate && user.enrollDate > ym + '-31') || (user.endDate && user.endDate < ym + '-01'))) return;
    var recs = att.filter(function (a) { return String(a.userId) === String(user.id) && _isAttend(a); });
    if (recs.length === 0 && !cuDetail && _absentDailyBonus(user, att, ym) === 0) return;
    var byWt = {}, bc = 0, bcDeduct = 0, bcDaily = 0, bcNext = 0;
    var tTrans = recs.reduce(function (sum, r) { return sum + _transportForRec(r, user); }, 0);
    recs.forEach(function (rec) {
      var netH = _calcNetH(rec, user);
      var effU = (user && rec && rec.date && typeof getUserScheduleForDate === 'function') ? Object.assign({}, user, getUserScheduleForDate(user, rec.date)) : user;
      var amK = rec.workTypeId || (effU ? effU.workTypeId : '') || '';
      var pmDef = (effU && effU.workTypeIdPm !== undefined && effU.workTypeIdPm !== null && effU.workTypeIdPm !== '') ? effU.workTypeIdPm : amK;
      var pmK = (rec.workTypeIdPm !== undefined && rec.workTypeIdPm !== null && String(rec.workTypeIdPm) !== '') ? rec.workTypeIdPm : pmDef;
      var wt = _findWt(wts, amK, pmK);
      if (netH <= 0) { /* 時間0でも弁当・手当は数える */ }
      else if ((!wt.am && !wt.isAmNone) || (!wt.pm && !wt.isPmNone)) {
        // 片方が未知の作業種別: 分かる側の半分だけその単価、未知側は0円
        var hhUnknown = netH / 2;
        var amNmU = wt.am ? wt.am.name : '未設定'; var amRtU = wt.am ? Number(wt.am.rate) || 0 : 0;
        var pmNmU = wt.pm ? wt.pm.name : '未設定'; var pmRtU = wt.pm ? Number(wt.pm.rate) || 0 : 0;
        if (!byWt[amNmU]) byWt[amNmU] = { hours: 0, rate: amRtU, wage: 0 }; byWt[amNmU].hours += hhUnknown; byWt[amNmU].wage += hhUnknown * amRtU;
        if (!byWt[pmNmU]) byWt[pmNmU] = { hours: 0, rate: pmRtU, wage: 0 }; byWt[pmNmU].hours += hhUnknown; byWt[pmNmU].wage += hhUnknown * pmRtU;
      }
      else if (!wt.am || !wt.pm || String(wt.am.id) === String(wt.pm.id)) {
        var targetWt = wt.am || wt.pm;
        var nm = targetWt ? targetWt.name : '未設定'; var rt = targetWt ? Number(targetWt.rate) : 0;
        if (!byWt[nm]) byWt[nm] = { hours: 0, rate: rt, wage: 0 }; byWt[nm].hours += netH; byWt[nm].wage += netH * rt;
      } else {
        var hh = netH / 2;
        var amName = wt.am ? wt.am.name : '未設定'; var amRate = wt.am ? Number(wt.am.rate) || 0 : 0;
        var pmName = wt.pm ? wt.pm.name : '未設定'; var pmRate = wt.pm ? Number(wt.pm.rate) || 0 : 0;
        if (!byWt[amName]) byWt[amName] = { hours: 0, rate: amRate, wage: 0 }; byWt[amName].hours += hh; byWt[amName].wage += hh * amRate;
        if (!byWt[pmName]) byWt[pmName] = { hours: 0, rate: pmRate, wage: 0 }; byWt[pmName].hours += hh; byWt[pmName].wage += hh * pmRate;
      }
      var bVal2 = _bentoValueForRec(rec, user);
      var bCount = _getBentoCount({ bento: bVal2 });
      if (bCount > 0) {
        bc += bCount;
        var effU = (user && rec && rec.date && typeof getUserScheduleForDate === 'function') ? Object.assign({}, user, getUserScheduleForDate(user, rec.date)) : user;
        var pm = rec.bentoPaymentMethod || (effU && effU.bentoPaymentMethod) || '工賃払い';
        var isFreeMeal = String(bVal2 || '').includes('無料') || String(bVal2 || '').includes('体験');
        if (isFreeMeal || pm === '無料' || pm === '対象外' || pm === 'なし') {
          // 無料体験食・対象外・なし：工賃控除しない
        } else if (pm === '当日') bcDaily += bCount;
        else if (pm === '月末締め翌月払い' || pm === '月末締め翌月払い（振込）' || pm === '翌月払い' || pm === '翌月' || pm.indexOf('翌月') >= 0 || pm.indexOf('振込') >= 0) bcNext += bCount;
        else if (pm === '工賃払い') bcDeduct += bCount;
      }
    });
    var items = [], wSub = 0; Object.keys(byWt).forEach(function (k) { var w = byWt[k]; var rw = Math.round(w.wage); items.push({ name: k, hours: Math.round(w.hours * 100) / 100, rate: w.rate, wage: rw }); wSub += rw; });

    var userOverrideMap = {};
    try { userOverrideMap = JSON.parse(settings.userAllowanceMap || '{}'); } catch (e) { }

    var kk = _checkKaikin(user, att, ym, _closedDaysFromSettings(settings, ym) || []);
    var alRes2 = _allowanceBonus(user, recs, ym, kk, activeAls, userOverrideMap, att, settings.kaikinBonus);
    var userAllowances = alRes2.details;
    var bonus = alRes2.bonus;
    var pmRaw = (recs.find(function (r) { return r.bentoPaymentMethod; }) || {}).bentoPaymentMethod;
    if (!pmRaw && recs.length > 0 && typeof getUserScheduleForDate === 'function') {
      pmRaw = getUserScheduleForDate(user, recs[0].date).bentoPaymentMethod;
    }
    if (!pmRaw) pmRaw = user.bentoPaymentMethod || '工賃払い';

    var copayObj = _copayDeduction(user, recs.length);
    var copayLimit = copayObj.limit;
    var copayDed = copayObj.ded;
    var bentoDedAmt2 = bcDeduct * bentoPrice;
    var totalAmt2 = null;
    var dispDays2 = recs.length;
    var prorateDiff2 = 0;
    var adjustDiff2 = 0;
    var kaikinDisp = kk.kaikin;

    if (cuDetail) {
      var cu = cuDetail;
      bonus = Number(cu.bonus) || 0;
      var confAls = Array.isArray(cu.alDetails) ? cu.alDetails.map(function (a) { return { name: a.name, amount: Number(a.amount) || 0 }; }) : null;
      var confAlSum = confAls ? confAls.reduce(function (sum, a) { return sum + a.amount; }, 0) : null;
      userAllowances = (confAls && confAlSum === bonus) ? confAls : (bonus !== 0 ? [{ name: '手当合計（確定）', amount: bonus }] : []);
      kaikinDisp = userAllowances.some(function (a) { return String(a.name || '').indexOf('皆勤') >= 0 && a.amount > 0; });
      bentoDedAmt2 = Number(cu.bentoDed) || 0;
      copayDed = Number(cu.copayDed) || 0;
      if (cu.copayLimit !== undefined && cu.copayLimit !== null) copayLimit = Math.max(0, Number(cu.copayLimit) || 0);
      tTrans = Number(cu.trans) || 0;
      totalAmt2 = Math.round(Number(cu.total) || 0);
      dispDays2 = Number(cu.days) || 0;
      if (cu.bcDeduct !== undefined && cu.bcDeduct !== null) {
        bcDeduct = Number(cu.bcDeduct) || 0;
        bcDaily = Number(cu.bcDaily) || 0;
        bcNext = Number(cu.bcNext) || 0;
        bc = (cu.bc !== undefined && cu.bc !== null) ? (Number(cu.bc) || 0) : (bcDeduct + bcDaily + bcNext);
      } else {
        bcDeduct = (bentoPrice > 0 && bentoDedAmt2 % bentoPrice === 0) ? (bentoDedAmt2 / bentoPrice) : 0;
        bc = bcDeduct + bcDaily + bcNext;
      }
      if (cu.bt && typeof cu.bt === 'object' && Object.keys(cu.bt).length > 0) {
        // 確定時点の作業内訳をそのまま使い、按分調整は別行で示す
        items = Object.keys(cu.bt).map(function (k) {
          var v = cu.bt[k] || {};
          return { name: k, hours: Math.round((Number(v.h) || 0) * 100) / 100, rate: Number(v.r) || 0, wage: Math.round(Number(v.w) || 0) };
        });
        wSub = items.reduce(function (sum, it) { return sum + it.wage; }, 0);
        prorateDiff2 = Number(cu.prorateDiff) || 0;
      } else {
        // 内訳未保存の旧確定データ: 作業工賃（按分後−手当）と確定時間に寄せて合計を一致させる
        var effWorkSub = (Number(cu.allocatedGross) || 0) - bonus;
        var confHours = Number(cu.hours) || 0;
        var curHours = items.reduce(function (sum, it) { return sum + it.hours; }, 0);
        if (items.length > 0 && wSub > 0) {
          var itemRatio = effWorkSub / wSub;
          var scaledSum = 0;
          items.forEach(function (it) {
            it.wage = Math.floor(it.wage * itemRatio);
            scaledSum += it.wage;
            if (curHours > 0) it.hours = Math.round(it.hours * (confHours / curHours) * 100) / 100;
          });
          var itemRem = effWorkSub - scaledSum;
          if (itemRem !== 0) {
            var maxIt = items.reduce(function (p, c) { return (c.wage > p.wage) ? c : p; }, items[0]);
            if (maxIt) maxIt.wage += itemRem;
          }
        } else if (effWorkSub !== 0 || confHours > 0) {
          items = [{ name: '作業工賃（確定）', hours: Math.round(confHours * 100) / 100, rate: confHours > 0 ? Math.round(effWorkSub / confHours) : 0, wage: effWorkSub }];
        } else {
          items = [];
        }
        wSub = effWorkSub;
        prorateDiff2 = 0;
      }
      adjustDiff2 = totalAmt2 - (wSub + bonus + prorateDiff2 - bentoDedAmt2 - copayDed + tTrans);
    }

    result.push({ id: user.id, name: user.name, bentoPaymentMethod: pmRaw, days: dispDays2, items: items, workSubtotal: wSub, kaikin: kaikinDisp, allowances: userAllowances, bonus: bonus, prorateDiff: prorateDiff2, adjustDiff: adjustDiff2, transportAllowance: tTrans, bentoCount: bc, bentoDeductCount: bcDeduct, bentoDailyCount: bcDaily, bentoNextCount: bcNext, bentoDed: bentoDedAmt2, bentoPrice: bentoPrice, copayLimit: copayLimit, copayDed: copayDed, total: (totalAmt2 !== null ? totalAmt2 : wSub + bonus - bentoDedAmt2 - copayDed + tTrans) });
  });
  return { ym: ym, companyName: companyName, payDate: payDateStr, users: result, bentoPrice: bentoPrice };
}

async function _calcWorkTypeSummary(ym) {
  var us = await _getAll('利用者'); var wts = await _getAll('作業種別'); var att = await _getLike('出欠', 'date', ym);
  var p = ym.split('-'); var year = Number(p[0]), month = Number(p[1]);
  var dim = new Date(year, month, 0).getDate();
  var dowNames = ['日', '月', '火', '水', '木', '金', '土'];
  var dayDows = []; for (var d = 1; d <= dim; d++)dayDows.push(dowNames[new Date(year, month - 1, d).getDay()]);
  var users = [], gWD = new Array(dim).fill(0), gHD = new Array(dim).fill(0), gWT = 0, gHT = 0, gWC = 0;
  us.forEach(function (user) {
    if ((user.enrollDate && user.enrollDate > ym + '-31') || (user.endDate && user.endDate < ym + '-01')) return;
    var recs = att.filter(function (a) { return String(a.userId) === String(user.id) && _isAttend(a); });
    if (recs.length === 0) return;
    var byWt = {}, uWD = new Array(dim).fill(0), uHD = new Array(dim).fill(0), uWT = 0, uHT = 0, uWC = 0;
    recs.forEach(function (rec) {
      var day = Number(String(rec.date).split('-')[2]); if (day < 1 || day > dim) return;
      var netH = _calcNetH(rec, user); if (netH <= 0) return;
      var effU = (user && rec && rec.date && typeof getUserScheduleForDate === 'function') ? Object.assign({}, user, getUserScheduleForDate(user, rec.date)) : user;
      var amK = rec.workTypeId || (effU ? effU.workTypeId : '') || '';
      var pmDef = (effU && effU.workTypeIdPm !== undefined && effU.workTypeIdPm !== null && effU.workTypeIdPm !== '') ? effU.workTypeIdPm : amK;
      var pmK = (rec.workTypeIdPm !== undefined && rec.workTypeIdPm !== null && String(rec.workTypeIdPm) !== '') ? rec.workTypeIdPm : pmDef;
      var wt = _findWt(wts, amK, pmK);
      if ((!wt.am && !wt.isAmNone) || (!wt.pm && !wt.isPmNone)) {
        var hhU = netH / 2;
        [wt.am, wt.pm].forEach(function (w) {
          var n = w ? w.name : '未設定'; var r = w ? Number(w.rate) || 0 : 0;
          if (!byWt[n]) byWt[n] = { wageByDay: new Array(dim).fill(0), hoursByDay: new Array(dim).fill(0), wageTotal: 0, hoursTotal: 0, count: 0 };
          byWt[n].wageByDay[day - 1] += hhU * r; byWt[n].hoursByDay[day - 1] += hhU; byWt[n].wageTotal += hhU * r; byWt[n].hoursTotal += hhU; byWt[n].count++;
        });
      } else if (!wt.am || !wt.pm || String(wt.am.id) === String(wt.pm.id)) {
        var targetWt = wt.am || wt.pm;
        var nm = targetWt ? targetWt.name : '未設定'; var rt = targetWt ? Number(targetWt.rate) : 0;
        if (!byWt[nm]) byWt[nm] = { wageByDay: new Array(dim).fill(0), hoursByDay: new Array(dim).fill(0), wageTotal: 0, hoursTotal: 0, count: 0 };
        byWt[nm].wageByDay[day - 1] += netH * rt; byWt[nm].hoursByDay[day - 1] += netH; byWt[nm].wageTotal += netH * rt; byWt[nm].hoursTotal += netH; byWt[nm].count++;
      } else {
        var hh = netH / 2;
        [wt.am, wt.pm].forEach(function (w) {
          var n = w ? w.name : '未設定'; var r = w ? Number(w.rate) : 0;
          if (!byWt[n]) byWt[n] = { wageByDay: new Array(dim).fill(0), hoursByDay: new Array(dim).fill(0), wageTotal: 0, hoursTotal: 0, count: 0 };
          byWt[n].wageByDay[day - 1] += hh * r; byWt[n].hoursByDay[day - 1] += hh; byWt[n].wageTotal += hh * r; byWt[n].hoursTotal += hh; byWt[n].count++;
        });
      }
      var wage = _calcRecWage(rec, wts, user).wage;
      uWD[day - 1] += wage; uHD[day - 1] += netH; uWT += wage; uHT += netH; uWC++;
      gWD[day - 1] += wage; gHD[day - 1] += netH; gWT += wage; gHT += netH; gWC++;
    });
    users.push({ id: user.id, name: user.name, serviceType: user.serviceType || 'Ｂ型', byWt: byWt, wageByDay: uWD, hoursByDay: uHD, wageTotal: Math.round(uWT), hoursTotal: Math.round(uHT * 100) / 100, workCount: uWC });
  });
  return { ym: ym, daysInMonth: dim, dayDows: dayDows, users: users, grandWageByDay: gWD, grandHoursByDay: gHD, grandWageTotal: Math.round(gWT), grandHoursTotal: Math.round(gHT * 100) / 100, grandWorkCount: gWC };
}

async function _calcUtilizationData(ym) {
  var settings = await _getSettings(false); var capacity = Number(settings.capacity) || 20;
  var p = ym.split('-'); var curY = Number(p[0]), curM = Number(p[1]);
  var months = []; for (var mi = 14; mi >= 0; mi--) { var tm = curM - mi, ty = curY; while (tm < 1) { tm += 12; ty--; } while (tm > 12) { tm -= 12; ty++; } months.push(ty + '-' + String(tm).padStart(2, '0')); }
  var result = [];
  for (var i = 0; i < months.length; i++) {
    var mym = months[i]; var mp = mym.split('-'); var myr = Number(mp[0]), mmo = Number(mp[1]);
    var dim2 = new Date(myr, mmo, 0).getDate();
    var openDays = _openDaysInMonth(settings, mym);
    var mAtt = await _getLike('出欠', 'date', mym);
    var todayStr2 = (typeof today === 'function') ? today() : new Date().toISOString().slice(0, 10);
    var totalAttend = 0; mAtt.forEach(function (a) { if (_isAttend(a) && String(a.date) <= todayStr2) totalAttend++; });
    var maxCap = capacity * openDays; var rate = maxCap > 0 ? Math.round(totalAttend / maxCap * 1000) / 10 : 0;
    result.push({ ym: mym, label: mym.replace('-', '/'), capacity: capacity, openDays: openDays, totalAttend: totalAttend, rate: rate });
  }
  for (var ri = 0; ri < result.length; ri++) { result[ri].avg3 = ri >= 2 ? Math.round((result[ri].rate + result[ri - 1].rate + result[ri - 2].rate) / 3 * 10) / 10 : null; }
  return { months: result, facilityName: settings.facilityName || '', facilityType: settings.facilityType || '就労継続支援B型' };
}

async function _calcServiceRecordData(srYm) {
  var srAtt = await _getLike('出欠', 'date', srYm); var srUsers = await _getAll('利用者'); var srSettings = await _getSettings(false);
  var srFn = srSettings.facilityName || ''; var srFNum = srSettings.facilityNumber || '';
  var srParts = srYm.split('-'); var srY = Number(srParts[0]); var srM = Number(srParts[1]);
  var srDays = new Date(srY, srM, 0).getDate(); var srDow = ['日', '月', '火', '水', '木', '金', '土'];
  var srReiwa = '令和' + (srY - 2018) + '年' + srM + '月分'; var srResult = [];
  srUsers.forEach(function (user) {
    if ((user.enrollDate && user.enrollDate > srYm + '-31') || (user.endDate && user.endDate < srYm + '-01')) return;
    var recs = srAtt.filter(function (a) { return String(a.userId) === String(user.id); });
    var hasTarget = recs.some(function (a) { return _isAttend(a) || (['欠席', '体調不良', '通院'].indexOf(a.status) >= 0 && a.absenceAddition); });
    if (!hasTarget) return;
    var days = [], totalDays = 0, pickupCount = 0, dropoffCount = 0, mealCount = 0, offsiteCount = 0;
    for (var d = 1; d <= srDays; d++) {
      var ds = srYm + '-' + String(d).padStart(2, '0'); var dow = srDow[new Date(srY, srM - 1, d).getDay()];
      var rec = null; for (var ri = 0; ri < recs.length; ri++) { if (String(recs[ri].date) === ds) { rec = recs[ri]; break; } }
      var dd = { day: d, dow: dow, status: '', startTime: '', endTime: '', pickup: false, dropoff: false, meal: false, absenceAddition: false, offsiteSupport: false, notes: '', signUrl: '' };
      if (rec && _isAttend(rec)) {
        totalDays++; dd.status = '1';
        var effU = (typeof getUserScheduleForDate === 'function') ? Object.assign({}, user, getUserScheduleForDate(user, ds)) : user;
        dd.startTime = rec.startTime || rec.in || rec.clockIn || rec.scheduleStart || effU.scheduleStart || effU.contractStart || '10:00';
        dd.endTime = rec.endTime || rec.out || rec.clockOut || rec.scheduleEnd || effU.scheduleEnd || effU.contractEnd || '15:30';
        var pu = (rec.pickup !== undefined && rec.pickup !== null && String(rec.pickup).trim() !== '') ? String(rec.pickup).trim() : String(effU.pickup || '').trim();
        var puBoth = (pu === '往復' || pu === 'あり' || pu === '送迎あり' || pu === '必要');
        if (puBoth || pu === '往路' || pu === '行き' || pu === '迎え') { dd.pickup = true; pickupCount++; }
        if (puBoth || pu === '復路' || pu === '帰り' || pu === '送り') { dd.dropoff = true; dropoffCount++; }
        var curBento = _bentoValueForRec(rec, user);
        var mealQty = _getBentoCount({ bento: curBento });
        if (mealQty > 0) {
          dd.meal = true;
          dd.mealCount = mealQty;
          mealCount += mealQty;
          dd.mealRate = rec.mealRate || '10割';
        }
        if (rec.offsiteSupport) {
          dd.offsiteSupport = true;
          offsiteCount++;
        }
        dd.notes = String(rec.notes || '').replace(/\s*<\s*[!I]\s*--\s*(?:ADJ|AD\s*J|AUTH)\s*:[\s\S]*?--\s*>\s*/g, '').trim(); dd.signUrl = rec.signature || '';
      } else if (rec && ['欠席', '体調不良', '通院'].indexOf(rec.status) >= 0 && rec.absenceAddition) {
        dd.status = '欠席';
        dd.absenceAddition = true;
        dd.notes = String(rec.notes || '').replace(/\s*<\s*[!I]\s*--\s*(?:ADJ|AD\s*J|AUTH)\s*:[\s\S]*?--\s*>\s*/g, '').trim();
      }
      days.push(dd);
    }
    srResult.push({ id: user.id, name: user.name, recipientNumber: user.recipientNumber || '', contractDays: user.supportDays || '', startDate: user.enrollDate || user.supportStartDate || '', serviceType: user.serviceType || 'Ｂ型', days: days, totalDays: totalDays, pickupCount: pickupCount, dropoffCount: dropoffCount, mealCount: mealCount, offsiteCount: offsiteCount });
  });
  return { ym: srYm, reiwa: srReiwa, facilityName: srFn, facilityNumber: srFNum, users: srResult, daysInMonth: srDays };
}

async function _calcAnnualWageDetail(fiscalYear) {
  var fy = Number(fiscalYear);
  var us = await _getAll('利用者'); var wts = await _getAll('作業種別');
  var settings = await _getSettings(false);
  var months = [];
  for (var m = 4; m <= 12; m++)months.push(fy + '-' + String(m).padStart(2, '0'));
  for (var m2 = 1; m2 <= 3; m2++)months.push((fy + 1) + '-' + String(m2).padStart(2, '0'));
  // 全月の出欠を一括取得
  var allAtt = [];
  for (var mi = 0; mi < months.length; mi++) { var ma = await _getLike('出欠', 'date', months[mi]); allAtt = allAtt.concat(ma); }
  var attByMonth = {}; months.forEach(function (ym) { attByMonth[ym] = allAtt.filter(function (a) { return String(a.date).indexOf(ym) === 0; }); });
  var annConfiguredAls = [];
  try { annConfiguredAls = JSON.parse(settings.allowances || '[]'); } catch (e) { }
  var annActiveAls = annConfiguredAls.filter(function (a) { return a.enabled !== false; });
  var annUserOverrideMap = {};
  try { annUserOverrideMap = JSON.parse(settings.userAllowanceMap || '{}'); } catch (e) { }
  var svcExcludeMap = {};
  try { svcExcludeMap = JSON.parse(settings.svcTimeExcludeMap || '{}'); } catch (e) { }
  var confirmedByMonth = {};
  months.forEach(function (ym) {
    try {
      var rawC = settings['wageConfirmed_' + ym];
      if (rawC) {
        var parsedC = (typeof rawC === 'string') ? JSON.parse(rawC) : rawC;
        if (parsedC && parsedC.confirmed && Array.isArray(parsedC.users)) {
          var uMap = {};
          parsedC.users.forEach(function (cu) {
            if (cu && cu.userId !== undefined) uMap[String(cu.userId)] = cu;
          });
          confirmedByMonth[ym] = uMap;
        }
      }
    } catch (e) { }
  });
  var result = [];
  // 確定済み月にだけいる利用者（現在は記録なし・利用者一覧に無い）も年度明細に残す
  var annUsers = us.slice();
  months.forEach(function (ym) {
    var confAnn = _confirmedWageMap(settings, ym);
    if (!confAnn) return;
    confAnn.conf.users.forEach(function (cu) {
      if (!annUsers.some(function (u) { return String(u.id) === String(cu.userId); })) {
        annUsers.push({ id: cu.userId, name: cu.name || '' });
      }
    });
  });
  annUsers.forEach(function (user) {
    var monthData = [], yearDays = 0, yearHours = 0, yearServiceHours = 0, yearWage = 0;
    months.forEach(function (ym) {
      var att = attByMonth[ym] || [];
      var recs = att.filter(function (a) { return String(a.userId) === String(user.id) && _isAttend(a); });
      var days = recs.length, hours = 0, svcMin = 0, wage = 0;
      recs.forEach(function (rec) {
        var cw = _calcRecWage(rec, wts, user); hours += cw.netH; wage += cw.wage;
        var effU = (user && rec && rec.date && typeof getUserScheduleForDate === 'function') ? Object.assign({}, user, getUserScheduleForDate(user, rec.date)) : user;
        var sTime = rec.startTime || rec.in || rec.clockIn || rec.scheduleStart || (effU ? effU.scheduleStart : '') || '10:00';
        var eTime = rec.endTime || rec.out || rec.clockOut || rec.scheduleEnd || (effU ? effU.scheduleEnd : '') || '16:00';
        var sp = String(sTime).split(':'), ep = String(eTime).split(':');
        if (sp.length >= 2 && ep.length >= 2) {
          var wm = Number(ep[0]) * 60 + Number(ep[1]) - (Number(sp[0]) * 60 + Number(sp[1]));
          if (!isNaN(wm) && wm > 0) svcMin += wm;
        }
      });
      var svcH = svcMin / 60;
      var annBonus = 0;
      if (days > 0 || _absentDailyBonus(user, att, ym) !== 0) {
        var annKk = _checkKaikin(user, att, ym, _closedDaysFromSettings(settings, ym) || []);
        annBonus = _allowanceBonus(user, recs, ym, annKk, annActiveAls, annUserOverrideMap, att, settings.kaikinBonus).bonus;
      }
      var finalMonthWage = Math.round(wage + annBonus);
      if (confirmedByMonth[ym]) {
        // 確定済み月は日数・時間・金額とも確定値を正とし、確定に無い人は混入させない
        var cuAnn = confirmedByMonth[ym][String(user.id)];
        if (cuAnn) {
          days = Number(cuAnn.days) || 0;
          hours = Number(cuAnn.hours) || 0;
          svcH = (cuAnn.serviceHours !== undefined && cuAnn.serviceHours !== null) ? (Number(cuAnn.serviceHours) || 0) : hours;
          finalMonthWage = Math.round(Number(cuAnn.allocatedGross) || 0);
        } else {
          days = 0; hours = 0; svcH = 0; finalMonthWage = 0;
        }
      }
      monthData.push({ ym: ym, days: days, hours: Math.round(hours * 100) / 100, serviceHours: Math.round(svcH * 100) / 100, wage: finalMonthWage });
      yearDays += days; yearHours += hours; yearServiceHours += svcH; yearWage += finalMonthWage;
    });
    if (yearDays === 0 && yearWage === 0) return;
    var initials = ''; var fn = user.furigana || '';
    if (fn) { var parts = fn.replace(/\s+/g, ' ').trim().split(' '); initials = parts.map(function (p) { return p.charAt(0).toUpperCase(); }).join('.'); }
    var isTargetDegree = (
      ['区分4', '区分5', '区分6'].indexOf(user.category || '') >= 0 ||
      (user.handicapBook === '身体障害者手帳' && ['1級', '2級'].indexOf(user.handicapGrade || '') >= 0) ||
      (user.handicapBook === '療育手帳' && String(user.handicapGrade || '').indexOf('A') >= 0) ||
      (user.handicapBook === '精神障害者保健福祉手帳')
    );
    result.push({ id: user.id, name: user.name, initials: initials, category: user.category || '', handicapBook: user.handicapBook || '', handicapGrade: user.handicapGrade || '', svcExcluded: !!svcExcludeMap[user.id], isTargetDegree: isTargetDegree, months: monthData, totalDays: yearDays, totalHours: Math.round(yearHours * 100) / 100, totalServiceHours: Math.round(yearServiceHours * 100) / 100, totalWage: Math.round(yearWage) });
  });
  var monthTotals = [];
  for (var mi2 = 0; mi2 < months.length; mi2++) {
    var ym2 = months[mi2];
    var mp2 = ym2.split('-');
    var myr2 = Number(mp2[0]), mmo2 = Number(mp2[1]);
    var dim2 = new Date(myr2, mmo2, 0).getDate();
    var bizDays = _openDaysInMonth(settings, ym2);
    var td = 0, th = 0, tsh = 0, tw = 0;
    result.forEach(function (u) { td += u.months[mi2].days; th += u.months[mi2].hours; tsh += (u.months[mi2].serviceHours || 0); tw += u.months[mi2].wage; });
    monthTotals.push({ ym: ym2, bizDays: bizDays, totalDays: td, totalHours: Math.round(th * 100) / 100, totalServiceHours: Math.round(tsh * 100) / 100, totalWage: Math.round(tw) });
  }
  return { fiscalYear: fy, users: result, monthTotals: monthTotals };
}

// ═══ BMI測定（専用テーブルが無い場合だけ設定JSONへ。権限エラー等を成功表示にしない）═══
function _isMissingTableError(e) {
  var msg = String((e && e.message) || e || '');
  var code = String((e && e.code) || '');
  return code === '42P01' || code === 'PGRST205' || /does not exist|schema cache|Could not find the table/i.test(msg);
}
async function _getBmiRecordsHelper(ymPrefix) {
  var bmiRows;
  try {
    bmiRows = await _pageAll(function () {
      return supabase.from('BMI測定').select('*');
    }, [[{ col: 'date', asc: false }, { col: 'id', asc: false }], [{ col: 'date', asc: false }]]);
  } catch (e) {
    if (!_isMissingTableError(e)) throw e;
    bmiRows = null;
  }
  if (bmiRows !== null && bmiRows !== undefined) {
    var data = bmiRows.map(_padTimes);
    if (ymPrefix) return data.filter(function (b) { return String(b.date || '').startsWith(ymPrefix); });
    return data;
  }
  var list = [];
  var settings = await _getSettings(false);
  if (settings['bmi_records']) {
    try { list = JSON.parse(settings['bmi_records']); } catch (e) { throw new Error('BMI予備データが壊れているため読み込めませんでした'); }
  }
  if (!Array.isArray(list)) list = [];
  if (ymPrefix) return list.filter(function (b) { return String(b.date || '').startsWith(ymPrefix); });
  return list;
}

async function _saveBmiRecordHelper(obj) {
  if (!obj || !obj.userId || !/^\d{4}-\d{2}-\d{2}$/.test(String(obj.date || ''))) {
    throw new Error('対象者と測定日が正しく指定されていません');
  }
  ['height', 'weight', 'heightCm', 'weightKg'].forEach(function (kk) {
    if (obj[kk] !== undefined && obj[kk] !== '' && obj[kk] !== null && (isNaN(Number(obj[kk])) || Number(obj[kk]) <= 0)) {
      throw new Error('身長・体重に正の数値を入力してください');
    }
  });
  var tableMissing = false;
  try {
    var ym = String(obj.date).slice(0, 7);
    var allBmi = await _getBmiRecordsHelper('');
    var existing = null;
    if (obj.id) existing = allBmi.find(function (b) { return String(b.id) === String(obj.id); });
    if (!existing) existing = allBmi.find(function (b) { return String(b.userId) === String(obj.userId) && String(b.date || '').startsWith(ym); });
    if (existing) {
      obj.id = existing.id;
      obj.updatedAt = new Date().toISOString();
      var r = await supabase.from('BMI測定').update(obj).eq('id', obj.id).select();
      if (r.error) { if (_isMissingTableError(r.error)) tableMissing = true; else _throwErr(r.error); }
      else { _assertAffected(r.data); return r.data[0]; }
    } else {
      if (!obj.id) obj.id = _genId('bmi');
      obj.createdAt = new Date().toISOString();
      var r3 = await supabase.from('BMI測定').insert([obj]).select();
      if (r3.error) {
        if (_isMissingTableError(r3.error)) tableMissing = true;
        else if (/duplicate|unique/i.test(String(r3.error.message || ''))) {
          var r4 = await supabase.from('BMI測定').update(obj).eq('id', obj.id).select();
          if (r4.error) _throwErr(r4.error);
          _assertAffected(r4.data); return r4.data[0];
        } else _throwErr(r3.error);
      } else { _assertAffected(r3.data); return r3.data[0]; }
    }
  } catch (e) {
    if (_isMissingTableError(e)) tableMissing = true;
    else throw e;
  }
  if (!tableMissing) throw new Error('BMIを保存できませんでした');
  // 専用テーブルが無い場合だけ設定JSONへ（保存直前再取得＋競合検知は_updateSetting側）
  var settings = await _getSettings(false);
  var list = [];
  if (settings['bmi_records']) { try { list = JSON.parse(settings['bmi_records']); } catch (e) { list = []; } }
  if (!Array.isArray(list)) list = [];
  var targetYm = String(obj.date).slice(0, 7);
  var idx = list.findIndex(function (b) {
    return (obj.id && String(b.id) === String(obj.id)) || (String(b.userId) === String(obj.userId) && String(b.date || '').startsWith(targetYm));
  });
  if (idx >= 0) { obj.id = list[idx].id; obj.updatedAt = new Date().toISOString(); list[idx] = Object.assign({}, list[idx], obj); }
  else { if (!obj.id) obj.id = _genId('bmi'); obj.createdAt = obj.createdAt || new Date().toISOString(); list.unshift(obj); }
  await _updateSetting('bmi_records', JSON.stringify(list));
  return obj;
}

async function _deleteBmiRecordHelper(id) {
  if (!id) throw new Error('削除対象が指定されていません');
  var tableMissing = false;
  try {
    var r = await supabase.from('BMI測定').delete().eq('id', id).select();
    if (r.error) { if (_isMissingTableError(r.error)) tableMissing = true; else _throwErr(r.error); }
    else { _assertAffected(r.data); return true; }
  } catch (e) {
    if (_isMissingTableError(e)) tableMissing = true;
    else throw e;
  }
  if (!tableMissing) throw new Error('BMIを削除できませんでした');
  var settings = await _getSettings(false);
  var list = [];
  if (settings['bmi_records']) { try { list = JSON.parse(settings['bmi_records']); } catch (e) { list = []; } }
  if (!Array.isArray(list)) list = [];
  var before = list.length;
  list = list.filter(function (b) { return String(b.id) !== String(id); });
  if (list.length === before) throw new Error('権限がないため削除できませんでした（対象が見つからないか、削除の権限がありません）');
  await _updateSetting('bmi_records', JSON.stringify(list));
  return true;
}

// ═══ 国保連レセプトCSV生成 ═══
async function _generateKokuhoReceiptCSV(ym, dataType, kokuhoOpts) {
  var settings = await _getSettings(false);
  var opts = kokuhoOpts || {};
  var facilityNumber = String(opts.facilityNumber || settings.facilityNumber || '').replace(/[^0-9]/g, '');
  if (!/^\d{10}$/.test(facilityNumber)) {
    throw new Error('指定事業所番号（10桁）が未設定のため、国保連CSVの出力を停止しました。設定画面で登録してください');
  }
  var cityNumber = String(opts.cityNumber || settings.cityNumber || '000000').replace(/[^0-9]/g, '');
  var prefectureNumber = String(opts.prefectureNumber || settings.prefectureNumber || facilityNumber.slice(0, 2)).replace(/[^0-9]/g, '');
  if (!/^\d{4}-\d{2}$/.test(String(ym || ''))) throw new Error('対象年月が正しく指定されていません');
  var targetYm = String(ym).replace(/[^0-9]/g, '');

  // 画面オプション（未指定は設定値、それも無ければ画面の初期値）
  var staffRatio = opts.staffRatio || settings.staffRatio || '7.5:1';
  var welfareStaff = opts.welfareStaff || settings.welfareStaff || 'Ⅰ';
  var pickupAddition = opts.pickupAddition || settings.pickupAddition || 'あり';
  var mealAddition = opts.mealAddition || settings.mealAddition || 'あり';
  var targetWageStaff = opts.targetWageStaff || settings.targetWageStaff || 'なし';
  var areaCategory = opts.areaCategory || settings.areaCategory || '四級地';

  var baseUnits = { '6:1': 600, '7.5:1': 585, '10:1': 560 }[staffRatio];
  var welfareUnits = { 'Ⅰ': 15, 'Ⅱ': 10, 'Ⅲ': 6, 'なし': 0 }[welfareStaff];
  var unitPrice = { '一級地': 11.20, '二級地': 10.96, '三級地': 10.84, '四級地': 10.54, '五級地': 10.42, '六級地': 10.24, '七級地': 10.12, 'その他': 10.00 }[areaCategory];
  if (baseUnits === undefined || welfareUnits === undefined || unitPrice === undefined) {
    throw new Error('人員配置区分・福祉専門職員配置等加算・地域区分の選択値に対応する単位数／単価が未確定のため、国保連CSVの出力を停止しました');
  }
  /* 目標工賃加算の判定は画面選択 targetWageStaff（目標工賃達成指導員配置加算）に一本化する。
     設定 settings.targetWageAchieve（目標工賃達成加算）はCSV判定に使わない
     （画面でOFFにしたのに設定側で止まる／画面ONなのに設定側と食い違う、を無くすため）。 */
  if (targetWageStaff !== 'あり' && targetWageStaff !== 'なし') {
    throw new Error('目標工賃達成指導員配置加算の選択値が不正なため、国保連CSVの出力を停止しました');
  }

  var us = await _getAll('利用者');
  var att = await _getLike('出欠', 'date', ym);
  var generator = window.KokuhoReceiptGenerator;
  if (!generator) throw new Error('KokuhoReceiptGenerator モジュールが読み込まれていません');

  var attendRecs = att.filter(function (a) { return _isAttend(a); });
  var absenceRecs = att.filter(function (a) { return ['欠席', '体調不良', '通院'].indexOf(a.status) >= 0 && a.absenceAddition; });
  var targetUserIds = {};
  attendRecs.concat(absenceRecs).forEach(function (a) { targetUserIds[String(a.userId)] = 1; });
  var missingRecipient = 0;
  Object.keys(targetUserIds).forEach(function (uid) {
    var u = us.find(function (x) { return String(x.id) === uid; });
    var rn = u ? String(u.recipientNumber || u.recipientNo || '').replace(/[^0-9]/g, '') : '';
    if (!/^\d{10}$/.test(rn)) missingRecipient++;
  });
  if (missingRecipient > 0) {
    throw new Error('受給者証番号（10桁）が未登録の対象者が' + missingRecipient + '名いるため、国保連CSVの出力を停止しました。利用者情報に登録してください');
  }
  if (absenceRecs.length > 0 && !settings.kokuhoAbsenceAdditionUnits) {
    throw new Error('欠席時対応加算の対象日がありますが、その単位数が未確定のため、国保連CSVの出力を停止しました');
  }

  var dataRows = [];
  var dt = dataType || 'J11_J21';
  var recipientOf = function (user) { return String(user.recipientNumber || user.recipientNo || '').replace(/[^0-9]/g, ''); };
  var pickupFlagOf = function (rec, user) {
    if (pickupAddition !== 'あり') return false;
    var effU = (typeof getUserScheduleForDate === 'function') ? Object.assign({}, user, getUserScheduleForDate(user, rec.date)) : user;
    var pu = (rec.pickup !== undefined && rec.pickup !== null && String(rec.pickup).trim() !== '') ? String(rec.pickup).trim() : String(effU.pickup || '').trim();
    return ['往復', '往路', '復路', 'あり', '送迎あり', '必要', '行き', '帰り'].indexOf(pu) >= 0;
  };
  var mealFlagOf = function (rec, user) {
    if (mealAddition !== 'あり') return false;
    return _getBentoCount({ bento: _bentoValueForRec(rec, user) }) > 0;
  };

  if (dt === 'J61') {
    var rows61 = attendRecs.concat(absenceRecs).slice().sort(function (a, b) {
      if (String(a.date) !== String(b.date)) return String(a.date).localeCompare(String(b.date));
      return String(a.userId).localeCompare(String(b.userId));
    });
    rows61.forEach(function (rec) {
      var user = us.find(function (u) { return String(u.id) === String(rec.userId); }) || {};
      var effU = (typeof getUserScheduleForDate === 'function') ? Object.assign({}, user, getUserScheduleForDate(user, rec.date)) : user;
      var isAbs = !_isAttend(rec);
      dataRows.push(generator.formatShuukouBServiceRecordRow({
        recipientNumber: recipientOf(user),
        userName: user.name || '',
        serviceType: '46',
        date: String(rec.date).replace(/[^0-9]/g, ''),
        startTime: isAbs ? '' : String(rec.startTime || effU.scheduleStart || '').replace(/[^0-9]/g, ''),
        endTime: isAbs ? '' : String(rec.endTime || effU.scheduleEnd || '').replace(/[^0-9]/g, ''),
        actualHours: isAbs ? 0 : _calcNetH(rec, user),
        pickupFlag: isAbs ? false : pickupFlagOf(rec, user),
        mealFlag: isAbs ? false : mealFlagOf(rec, user),
        remarks: isAbs ? '欠席時対応加算' : String(rec.notes || '').replace(/\s*<!--ADJ:.*?-->\s*/g, '').trim()
      }));
    });
  } else {
    var userStats = [];
    var totalUsersCount = 0, totalDaysCount = 0, totalUnits = 0, totalClaimAmount = 0, totalCopayAmount = 0;
    us.forEach(function (user) {
      var userRecs = attendRecs.filter(function (a) { return String(a.userId) === String(user.id); });
      var userAbs = absenceRecs.filter(function (a) { return String(a.userId) === String(user.id); });
      if (userRecs.length === 0 && userAbs.length === 0) return;
      var days = userRecs.length;
      var pickupDays = userRecs.filter(function (r) { return pickupFlagOf(r, user); }).length;
      var mealDays = userRecs.filter(function (r) { return mealFlagOf(r, user); }).length;
      /* 単位数（送迎54・食事30・目標工賃達成指導員配置89）は固定値。本人確認事項として残す。 */
      var units = days * (baseUnits + welfareUnits + (targetWageStaff === 'あり' ? 89 : 0))
        + pickupDays * 54 + mealDays * 30
        + userAbs.length * (Number(settings.kokuhoAbsenceAdditionUnits) || 0);
      if (settings.staffShortage === 'あり') units = Math.floor(units * 0.7);
      if (settings.bcpNotCreated === 'あり') units = Math.floor(units * 0.99);
      if (settings.abuseNotPrevented === 'あり') units = Math.floor(units * 0.99);
      var gross = Math.floor(units * unitPrice);
      var copayLimit = Math.max(0, parseInt(String(user.copayAmount || '0').replace(/[,円]/g, ''), 10) || 0);
      var copay = Math.max(0, Math.min(copayLimit, Math.floor(gross * 0.1)));
      var claim = gross - copay;
      totalUsersCount++; totalDaysCount += days; totalUnits += units;
      totalClaimAmount += claim; totalCopayAmount += copay;
      userStats.push({
        recipientNumber: recipientOf(user),
        userName: user.name || '',
        serviceType: '46',
        targetYm: targetYm,
        serviceDays: days,
        totalUnits: units,
        copayAmount: copay,
        claimAmount: claim
      });
    });
    if (dt === 'J11' || dt === 'J11_J21') {
      dataRows.push(generator.formatShuukouBClaimInvoiceRow({
        facilityNumber: facilityNumber, targetYm: targetYm, serviceType: '46',
        totalUsersCount: totalUsersCount, totalDaysCount: totalDaysCount,
        totalUnits: totalUnits, totalClaimAmount: totalClaimAmount, totalCopayAmount: totalCopayAmount
      }));
    }
    if (dt === 'J21' || dt === 'J11_J21') {
      userStats.forEach(function (stat) { dataRows.push(generator.formatShuukouBClaimDetailRow(stat)); });
    }
  }
  if (dataRows.length === 0) throw new Error('対象月の実績がないため、国保連CSVの出力を停止しました');
  return generator.buildReceiptCsvText({
    dataType: (dt === 'J11_J21' ? 'J11' : dt),
    facilityNumber: facilityNumber,
    targetYm: targetYm,
    dataRows: dataRows,
    cityNumber: cityNumber,
    prefectureNumber: prefectureNumber
  });
}

// ================= SCHEDULE HISTORY & GENERATION HELPER =================
function getUserScheduleForDate(user, dateStr) {
  if (!user) return {};
  var def = {
    scheduleDays: user.scheduleDays || '',
    scheduleStart: user.scheduleStart || '10:00',
    scheduleEnd: user.scheduleEnd || '16:00',
    breakMin: (user.breakMin !== undefined && user.breakMin !== null && user.breakMin !== '') ? String(user.breakMin) : '60',
    contractStart: user.contractStart || '09:10',
    contractEnd: user.contractEnd || '16:30',
    workTypeId: user.workTypeId || '',
    workTypeIdPm: user.workTypeIdPm || '',
    bento: user.bento || 'なし',
    bentoPaymentMethod: user.bentoPaymentMethod || '工賃払い',
    pickup: user.pickup || 'なし',
    transportationAllowance: user.transportationAllowance != null ? Number(user.transportationAllowance) : 0
  };

  var hist = user.scheduleHistory;
  if (typeof hist === 'string' && hist.trim()) {
    try { hist = JSON.parse(hist); } catch (e) { hist = null; }
  }
  if (!hist || !Array.isArray(hist) || hist.length === 0) {
    return def;
  }

  var target = (typeof dateStr === 'string' && dateStr.length >= 10) ? dateStr.slice(0, 10) : (typeof today === 'function' ? today() : new Date().toISOString().slice(0, 10));

  var sorted = hist.slice().filter(function (item) {
    return item && typeof item === 'object';
  }).sort(function (a, b) {
    var da = a.startDate || a.effectiveDate || '1970-01-01';
    var db = b.startDate || b.effectiveDate || '1970-01-01';
    return db.localeCompare(da);
  });

  for (var i = 0; i < sorted.length; i++) {
    var sDate = sorted[i].startDate || sorted[i].effectiveDate || '1970-01-01';
    if (target >= sDate) {
      return Object.assign({}, def, sorted[i]);
    }
  }
  return def;
}

// ================= BATCH FILL MEAL RATE (PAST ATTENDANCE) =================
async function _batchFillMealRate(targetYm) {
  var atts = targetYm ? await _getLike('出欠', 'date', targetYm) : await _getAll('出欠');
  var updated = 0;
  for (var i = 0; i < atts.length; i++) {
    var a = atts[i];
    if (a.userId === 'TODAYS_MENU') continue;
    var b = String(a.bento || '').trim();
    var hasBento = b && b !== 'なし' && b !== '0' && b !== 'false';
    if (hasBento && (!a.mealRate || a.mealRate === '-' || a.mealRate === '未記録')) {
      a.mealRate = '10割';
      await _update('出欠', a);
      updated++;
    }
  }
  return { success: true, count: updated };
}

