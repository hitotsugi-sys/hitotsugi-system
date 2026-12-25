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

  function isStaffActive(s, targetDate) {
    if (!s) return false;
    var td = targetDate || getTodayStr();
    var join = String(s.joinDate || s.startDate || '').trim();
    var retire = String(s.retireDate || s.endDate || '').trim();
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

  var IDLE_LIMIT_MS = 2 * 60 * 60 * 1000; // 2時間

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
    var enriched = {};
    Object.keys(staffObj).forEach(function (k) { enriched[k] = staffObj[k]; });
    enriched.keepLogin = !!keep;
    enriched.loginDate = getTodayStr();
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
    if (!obj) return true;
    if (obj.keepLogin === true) return false;
    var td = getTodayStr();
    if (obj.loginDate && obj.loginDate !== td) return true;
    if (obj.lastActiveAt && (Date.now() - Number(obj.lastActiveAt)) > IDLE_LIMIT_MS) return true;
    return false;
  }

  function loadPorteSession() {
    try {
      var fromSession = sessionStorage.getItem('porte_session') || sessionStorage.getItem('tb_me');
      var fromLocal = localStorage.getItem('porte_session');
      var raw = fromSession || fromLocal;
      if (!raw) return null;
      var obj = JSON.parse(raw);
      if (!obj) return null;
      if (isSessionObjectExpired(obj)) {
        clearPorteSession();
        return null;
      }
      return obj;
    } catch (e) {
      return null;
    }
  }

  var _lastTouchTs = 0;
  function touchPorteSession() {
    var now = Date.now();
    if (now - _lastTouchTs < 60000) return;
    _lastTouchTs = now;
    try {
      var raw = sessionStorage.getItem('porte_session');
      if (!raw) return;
      var obj = JSON.parse(raw);
      if (!obj || obj.keepLogin === true) return;
      if (isSessionObjectExpired(obj)) return;
      obj.lastActiveAt = now;
      var payload = JSON.stringify(obj);
      sessionStorage.setItem('porte_session', payload);
      if (sessionStorage.getItem('tb_me')) sessionStorage.setItem('tb_me', payload);
    } catch (e) { }
  }

  function clearPorteSession() {
    var keys = ['porte_session', 'tb_me', 'mp', 'porte_training_admin_auth'];
    for (var i = 0; i < keys.length; i++) {
      try { sessionStorage.removeItem(keys[i]); } catch (e) { }
    }
    try { localStorage.removeItem('porte_session'); } catch (e) { }
    try { localStorage.setItem('porte_keep_login', '0'); } catch (e) { }
  }

  async function ensureAuth(sbClient) {
    if (!sbClient || !sbClient.auth) return null;
    try {
      var res = await sbClient.auth.getSession();
      if (res && res.data && res.data.session) return res.data.session;
      var anon = await sbClient.auth.signInAnonymously();
      return (anon && anon.data) ? anon.data.session : null;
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
