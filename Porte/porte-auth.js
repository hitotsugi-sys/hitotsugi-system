/**
 * porte-auth.js
 * Porte 全システム共通のセッション・スタッフ在籍判定・並び順ヘルパー
 * （index.html / tablet.html / training.html / mypage.html で共用）
 */
(function (global) {
  'use strict';

  var ROLE_ORDER = {
    'サービス管理責任者': 1,
    '生活支援員': 2,
    '職業指導員': 3
  };

  function getTodayStr() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function normDateStr(v) {
    var s = String(v || '').trim().replace(/\//g, '-').slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
  }

  function isStaffActive(s, targetDate) {
    if (!s || !s.id || !s.name) return false;
    var lid = String(s.loginId || '').toLowerCase();
    var name = String(s.name || '').toLowerCase();
    if (lid === 'administrator' || name === 'administrator') return false;
    var status = String(s.status || s.userStatus || '');
    if (['無効', '非表示', '削除', '退職', '退職済', '離職', '利用終了', '退所'].indexOf(status) >= 0) return false;
    if (s.isArchived === true || s.isRetired === true || s.active === false) return false;
    var td = normDateStr(targetDate) || getTodayStr();
    var joinRaw = s.joinDate || s.startDate || '';
    var retireRaw = s.retireDate || s.endDate || '';
    var join = normDateStr(joinRaw);
    var retire = normDateStr(retireRaw);
    /* 日付が入っているのに形式が読めない場合は在籍として扱わない */
    if (String(joinRaw).trim() && !join) return false;
    if (String(retireRaw).trim() && !retire) return false;
    if (join && join > td) return false;
    if (retire && retire < td) return false;
    return true;
  }

  function sortStaffList(list) {
    return (list || []).slice().sort(function (a, b) {
      var diff = (ROLE_ORDER[a.role] || 99) - (ROLE_ORDER[b.role] || 99);
      if (diff !== 0) return diff;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
  }

  function filterLoginStaff(list, targetDate) {
    var active = (list || []).filter(function (s) {
      if (!s) return false;
      var lid = String(s.loginId || '').toLowerCase();
      var name = String(s.name || '').toLowerCase();
      if (lid === 'administrator' || name === 'administrator') return false;
      return isStaffActive(s, targetDate);
    });
    return sortStaffList(active);
  }

  /* セッション期限は auth-guard.js と同一基準（設定では変えない）:
     職員・保持なし: 無操作30分／絶対16時間、保持あり: 無操作72時間／絶対7日。
     レジ用（絶対16時間）は auth-guard.js 側で判定する（Porteセッションは職員のみ）。 */
  var IDLE_LIMIT_MS = 30 * 60 * 1000;
  var MAX_LIMIT_MS = 16 * 60 * 60 * 1000;
  var KEEP_IDLE_LIMIT_MS = 72 * 60 * 60 * 1000;
  var KEEP_MAX_LIMIT_MS = 7 * 24 * 60 * 60 * 1000;

  /* セッションに残してよい項目だけ（password等の列を端末に残さない） */
  function sanitizeSession(obj) {
    if (!obj || !obj.id || !obj.name) return null;
    var out = {
      id: String(obj.id),
      name: String(obj.name),
      role: String(obj.role || ''),
      loginId: String(obj.loginId || '')
    };
    if (obj.shiftPattern) out.shiftPattern = String(obj.shiftPattern);
    out.keepLogin = obj.keepLogin === true;
    if (obj.loginDate) out.loginDate = String(obj.loginDate).slice(0, 10);
    if (obj.loginAt) out.loginAt = Number(obj.loginAt) || 0;
    if (obj.lastActiveAt) out.lastActiveAt = Number(obj.lastActiveAt) || 0;
    return out;
  }

  function savePorteSession(staffObj, explicitKeep) {
    if (!staffObj) return;
    var keepEl = document.getElementById('chk-keep-login');
    var keep = false;
    try {
      if (typeof explicitKeep === 'boolean') {
        keep = explicitKeep;
      } else if (keepEl) {
        keep = !!keepEl.checked;
      } else {
        keep = false;
      }
      localStorage.setItem('porte_keep_login', keep ? '1' : '0');
    } catch (e) { }
    var enriched = sanitizeSession(staffObj);
    if (!enriched) return;
    enriched.keepLogin = !!keep;
    /* セッション復元時の再保存でログイン時刻を延ばさない（絶対期限のため）。
       loginAt が無い新規ログインだけ現在時刻を入れる。 */
    var prevLoginAt = Number(staffObj.loginAt) || 0;
    if (prevLoginAt > 0 && prevLoginAt <= Date.now() + 5 * 60 * 1000) {
      enriched.loginAt = prevLoginAt;
      var prevDate = new Date(prevLoginAt);
      enriched.loginDate = normDateStr(staffObj.loginDate) ||
        (prevDate.getFullYear() + '-' + String(prevDate.getMonth() + 1).padStart(2, '0') + '-' + String(prevDate.getDate()).padStart(2, '0'));
    } else {
      enriched.loginAt = Date.now();
      enriched.loginDate = getTodayStr();
    }
    enriched.lastActiveAt = Date.now();
    var payload = JSON.stringify(enriched);
    try {
      sessionStorage.setItem('porte_session', payload);
      sessionStorage.setItem('tb_me', payload);
    } catch (e) { }
    try {
      if (keep) localStorage.setItem('porte_session', payload);
      else localStorage.removeItem('porte_session');
    } catch (e) { }
  }

  function isSessionObjectExpired(obj) {
    if (!obj || !obj.id || !obj.name) return true;
    /* ログイン時刻・最終操作が無い旧セッションは期限切れとして再ログインさせる
       （日付単位ではなく時刻で判定し、auth-guard.js と同じ基準にする） */
    var now = Date.now();
    var loginAt = Number(obj.loginAt) || 0;
    var last = Number(obj.lastActiveAt) || 0;
    if (!loginAt || !isFinite(loginAt) || loginAt > now + 5 * 60 * 1000) return true;
    if (!last || !isFinite(last) || last > now + 5 * 60 * 1000) return true;
    if (last < loginAt) last = loginAt;
    if (obj.keepLogin === true) {
      return now - loginAt > KEEP_MAX_LIMIT_MS || now - last > KEEP_IDLE_LIMIT_MS;
    }
    return now - loginAt > MAX_LIMIT_MS || now - last > IDLE_LIMIT_MS;
  }

  function loadPorteSession() {
    try {
      var fromSession = sessionStorage.getItem('porte_session') || sessionStorage.getItem('tb_me');
      var fromLocal = localStorage.getItem('porte_session');
      var raw = fromSession || fromLocal;
      if (!raw) return null;
      var obj = sanitizeSession(JSON.parse(raw));
      /* 端末内保存だけにあって「保持」になっていないものは使わない。
         セッション側が壊れている・期限切れのときに古い保存へ落とさない。 */
      if (!obj || (!fromSession && obj.keepLogin !== true) || isSessionObjectExpired(obj)) {
        clearPorteSession();
        return null;
      }
      return obj;
    } catch (e) {
      clearPorteSession();
      return null;
    }
  }

  var _lastTouchTs = 0;
  function touchPorteSession() {
    var now = Date.now();
    if (now - _lastTouchTs < 60000) return;
    _lastTouchTs = now;
    try {
      var raw = sessionStorage.getItem('porte_session') || localStorage.getItem('porte_session');
      if (!raw) return;
      var obj = sanitizeSession(JSON.parse(raw));
      if (!obj || isSessionObjectExpired(obj)) { clearPorteSession(); return; }
      obj.lastActiveAt = now;
      var payload = JSON.stringify(obj);
      sessionStorage.setItem('porte_session', payload);
      if (sessionStorage.getItem('tb_me')) sessionStorage.setItem('tb_me', payload);
      if (obj.keepLogin === true) localStorage.setItem('porte_session', payload);
    } catch (e) { }
  }

  function clearPorteSession() {
    var keys = ['porte_session', 'tb_me', 'mp', 'porte_training_admin_auth'];
    for (var i = 0; i < keys.length; i++) {
      try { sessionStorage.removeItem(keys[i]); } catch (e) { }
    }
    for (var j = 0; j < keys.length; j++) {
      try { localStorage.removeItem(keys[j]); } catch (e) { }
    }
    try { localStorage.setItem('porte_keep_login', '0'); } catch (e) { }
  }

  async function ensureAuth(sbClient) {
    if (!sbClient || !sbClient.auth) return null;
    try {
      /* 匿名サインインはしない。TOPログインのAuthセッションを返すだけ。
         期限切れ・ユーザー無しのセッションは返さない。
         プロフィールの有効性確認は auth-guard の requireRole 側で行う。 */
      var res = await sbClient.auth.getSession();
      var sess = (res && res.data) ? res.data.session : null;
      if (!sess || !sess.user) return null;
      if (sess.expires_at && Number(sess.expires_at) * 1000 <= Date.now()) return null;
      return sess;
    } catch (e) {
      console.warn('PorteAuth.ensureAuth:', e);
      return null;
    }
  }

  global.PorteAuth = {
    ROLE_ORDER: ROLE_ORDER,
    isStaffActive: isStaffActive,
    sortStaffList: sortStaffList,
    filterLoginStaff: filterLoginStaff,
    savePorteSession: savePorteSession,
    loadPorteSession: loadPorteSession,
    clearPorteSession: clearPorteSession,
    touchPorteSession: touchPorteSession,
    isSessionObjectExpired: isSessionObjectExpired,
    ensureAuth: ensureAuth
  };

  if (typeof global.isStaffActive !== 'function') global.isStaffActive = isStaffActive;
  if (typeof global.savePorteSession !== 'function') global.savePorteSession = savePorteSession;
  if (typeof global.loadPorteSession !== 'function') global.loadPorteSession = loadPorteSession;
  if (typeof global.clearPorteSession !== 'function') global.clearPorteSession = clearPorteSession;
})(window);
