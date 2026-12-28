/* menu-settings.js - 管理設定 第1段階（メニュー表示・並び替え＋画面アクセス）
   データの読み書き権限は変更しない。設定は menu_settings テーブルに保存する想定で、
   テーブルが無い・読めない・空のときは初期メニュー（このカタログの既定値）を使う。
   本人の確定指示（2026-12-26）:
   - 管理設定以外は全カードを表示ONにできる（レジ用に職員用カードもON可。
     ONにすればメニューに出て画面も開ける。データ側の権限は変わらないため、
     開けてもデータが出ない画面があり得る）
   - 初期値は今まで通り（レジ用はレジ用カードだけON、職員用はOFF）
   - スマホ専用2件（スタッフ勤怠・打刻、バーコードスキャナー）は
     スマホだけ固定（PCではONにできない）
   - 管理設定カード自体は設定対象にしない（管理者だけ。締め出され防止）
   - 管理者は画面アクセスで止めない（締め出され防止） */
(function (global) {
  'use strict';

  var ROLE_LEVEL = { register: 1, staff: 2, admin: 3 };
  var ROLES = ['register', 'staff', 'admin'];
  var DEVICES = ['pc', 'mobile'];

  /* 画面カタログ。key は安定した識別子（URLをキーにしない）。
     minRole = 開ける最低権限、devices = 出せる端末、
     pcOrder / mobileOrder = 初期の並び順（今のメニューの並びをそのまま写したもの）。
     menu:false の画面はメニューに出さず、設定対象にもしない（旧店舗TOP）。 */
  var SCREENS = [
    { key: 'pos_register',     name: '駄菓子POSレジ',       url: 'DagashiShop-main/regi.html',          minRole: 'register', devices: ['pc', 'mobile'], icon: 'DagashiShop-main/icon-pos.png',        desc: '新規注文へ',                         pcOrder: 1,  mobileOrder: 7,    rounded: false },
    { key: 'register_scanner', name: 'レジスキャナー',       url: 'DagashiShop-main/regi2.html',         minRole: 'register', devices: ['pc', 'mobile'], icon: 'DagashiShop-main/icon-pos2.png',       desc: 'スマホでバーコード<br>スキャン会計',   pcOrder: 2,  mobileOrder: 8,    rounded: false },
    { key: 'timecard',         name: 'タイムカード',         url: 'Porte/timecard.html',                 minRole: 'register', devices: ['pc', 'mobile'], icon: 'DagashiShop-main/timecard.png',        desc: '出勤・退勤の打刻',                   pcOrder: 3,  mobileOrder: 4,    rounded: false },
    { key: 'staff_attendance', name: 'スタッフ勤怠・打刻',   url: 'Porte/mypage.html',                   minRole: 'staff',    devices: ['mobile'],       icon: 'DagashiShop-main/kuma.png',            desc: '出退勤タイムカード<br>シフト確認・有給申請', pcOrder: 99, mobileOrder: 4.5,  rounded: false },
    { key: 'coffee_haccp',     name: '珈琲HACCP',           url: 'Porte/haccp.html',                    minRole: 'register', devices: ['pc', 'mobile'], icon: 'DagashiShop-main/icon-coffee.jpg',     desc: '衛生チェック・焙煎ロット<br>日々の記録管理', pcOrder: 4,  mobileOrder: 5,    rounded: true },
    { key: 'bento_menu',       name: 'お弁当メニュー',       url: 'Porte/bento/menu_only.html',          minRole: 'register', devices: ['pc', 'mobile'], icon: 'DagashiShop-main/obentou.jpg',         desc: 'お弁当の注文',                       pcOrder: 5,  mobileOrder: 6,    rounded: true },
    { key: 'barcode_scanner',  name: 'バーコードスキャナー', url: 'DagashiShop-main/scanner.html',       minRole: 'register', devices: ['mobile'],       icon: 'DagashiShop-main/icon-pos2.png',       desc: 'スマホカメラで<br>バーコード読み込み', pcOrder: 99, mobileOrder: 1,    rounded: false },
    { key: 'porte',            name: 'Porte本体',           url: 'Porte/index.html',                    minRole: 'staff',    devices: ['pc', 'mobile'], icon: 'DagashiShop-main/kuma.png',            desc: 'ひとつぎ豊中小曽根<br>管理ソフトへのログイン', pcOrder: 6,  mobileOrder: 15,   rounded: false },
    { key: 'tablet_record',    name: 'タブレットの記録',     url: 'Porte/tablet.html',                   minRole: 'staff',    devices: ['pc', 'mobile'], icon: 'DagashiShop-main/kiroku.jpg',          desc: '作業日誌・出欠の記録',               pcOrder: 7,  mobileOrder: 10,   rounded: true },
    { key: 'training',         name: '研修アカデミー',       url: 'Porte/training.html',                 minRole: 'staff',    devices: ['pc', 'mobile'], icon: 'DagashiShop-main/icon-training.jpg',   desc: '法定研修eラーニング<br>受講・AI作成・実地指導', pcOrder: 8,  mobileOrder: 11,   rounded: true },
    { key: 'sales_admin',      name: '売上管理・日計表',     url: 'DagashiShop-main/admin.html',         minRole: 'staff',    devices: ['pc', 'mobile'], icon: 'DagashiShop-main/icon-management.png', desc: '本日の売上表示・各種帳票',           pcOrder: 9,  mobileOrder: 14,   rounded: false },
    { key: 'sales_analytics',  name: '売上分析',             url: 'DagashiShop-main/analytics.html',     minRole: 'staff',    devices: ['pc', 'mobile'], icon: 'DagashiShop-main/icon-sales.png',      desc: '売上推移・ランキング<br>値段別・時間帯別分析', pcOrder: 10, mobileOrder: 16,   rounded: false },
    { key: 'purchase_expiry',  name: '仕入れ・賞味期限',     url: 'DagashiShop-main/purchase-log.html',  minRole: 'staff',    devices: ['pc', 'mobile'], icon: 'DagashiShop-main/icon-stock.png',      desc: '仕入れ値・店舗比較<br>賞味期限ロット管理', pcOrder: 11, mobileOrder: 13,   rounded: false },
    { key: 'support_plan',     name: '個別支援計画',         url: 'Porte/support-plan-builder.html',     minRole: 'staff',    devices: ['pc', 'mobile'], icon: 'DagashiShop-main/kiroku.jpg',          desc: '個別支援計画の作成支援',             pcOrder: 12, mobileOrder: 17,   rounded: true },
    { key: 'bento_admin',      name: 'お弁当（管理・集計）', url: 'Porte/bento/index.html',              minRole: 'staff',    devices: ['pc', 'mobile'], icon: 'DagashiShop-main/obentou.jpg',         desc: 'お弁当の注文・集計',                 pcOrder: 13, mobileOrder: 18,   rounded: true },
    { key: 'work_schedule',    name: '作業スケジュール',     url: 'Porte/work-schedule.html',            minRole: 'staff',    devices: ['pc', 'mobile'], icon: 'DagashiShop-main/icon-schedule.png',   desc: '熟練度優先の自動割当<br>1時間単位の作業予定表', pcOrder: 14, mobileOrder: 12,   rounded: true },
    { key: 'emergency_card', name: '救急カード',           url: 'Porte/index.html?emergency=1',        minRole: 'staff',    devices: ['pc', 'mobile'], icon: 'DagashiShop-main/kuma.png',            desc: '利用者を選んで<br>緊急搬送用に印刷',   pcOrder: 15, mobileOrder: 9,    rounded: false },
    /* 旧店舗TOP。メニューからは外し済みで、設定対象にもしない。
       直接URLでも管理者以外はTOPメニューへ戻す（重複メニューを残さない）。 */
    { key: 'store_top',        name: '店舗TOP',             url: 'DagashiShop-main/index.html',         minRole: 'register', devices: ['pc', 'mobile'], icon: 'DagashiShop-main/icon-home.png',       desc: '',                                   pcOrder: 99, mobileOrder: 99,   rounded: false, menu: false }
  ];

  var ADMIN_SETTINGS_SCREEN = {
    key: 'admin_settings', name: '管理設定', url: '#admin-settings',
    minRole: 'admin', devices: ['pc', 'mobile'],
    icon: 'DagashiShop-main/icon-management.png',
    desc: 'メニュー表示・並び替え', pcOrder: 999, mobileOrder: 999, rounded: false
  };

  function screenByKey(key) {
    for (var i = 0; i < SCREENS.length; i++) if (SCREENS[i].key === key) return SCREENS[i];
    return null;
  }

  /* 初期値でその権限・端末に表示されるか（保存行が無い場合の既定）。
     設定でONにすれば、この範囲を超えて表示・アクセスできる。 */
  function eligible(screen, role, device) {
    if (!screen || screen.menu === false) return false;
    if (!ROLE_LEVEL[role] || DEVICES.indexOf(device) < 0) return false;
    if (ROLE_LEVEL[role] < ROLE_LEVEL[screen.minRole]) return false;
    if (screen.devices.indexOf(device) < 0) return false;
    return true;
  }

  /* 設定一覧でON/OFFできるか（端末に出せる画面は全て対象。権限の上限は設けない。
     管理設定はカタログ外のため対象にならず、旧店舗TOPも対象外） */
  function configurable(screen, device) {
    if (!screen || screen.menu === false) return false;
    if (DEVICES.indexOf(device) < 0) return false;
    return screen.devices.indexOf(device) >= 0;
  }

  /* 保存行が無い場合に表示されるか（初期値） */
  function defaultVisible(screen, role) {
    return !!screen && !!ROLE_LEVEL[role] &&
      ROLE_LEVEL[role] >= ROLE_LEVEL[screen.minRole];
  }

  function defaultOrder(screen, device) {
    return device === 'mobile' ? screen.mobileOrder : screen.pcOrder;
  }

  /* 初期項目（設定が無い・読めないときの表示と、設定一覧の初期値）。
     その端末に出せる全カードを返し、初期値でONのものを先に、
     OFFのもの（レジ用における職員用カード等）を下に並べる。 */
  function defaultItems(role, device) {
    var items = SCREENS.filter(function (s) { return configurable(s, device); })
      .map(function (s) {
        return { key: s.key, name: s.name, url: s.url, icon: s.icon, desc: s.desc,
                 minRole: s.minRole, rounded: !!s.rounded,
                 visible: defaultVisible(s, role),
                 sortOrder: defaultOrder(s, device),
                 defaultOrder: defaultOrder(s, device), hasRow: false };
      })
      .sort(function (a, b) {
        return ((a.visible ? 0 : 1) - (b.visible ? 0 : 1)) ||
               (a.defaultOrder - b.defaultOrder);
      });
    items.forEach(function (it, idx) { it.sortOrder = idx + 1; it.defaultOrder = idx + 1; });
    return items;
  }

  /* 保存済み設定行を初期項目へ重ねる。
     未知の画面・管理設定・端末固定に反する行は無視する。
     レジ用に職員用カードをONにした行もそのまま効かせる。
     保存行のある項目を保存順に先へ、行の無い項目（初期値のまま）を下へ置く。
     これにより、初期値74行の状態でもレジ用の職員用カードはOFFで下に並ぶ。 */
  function mergeSettings(rows, role, device, storeId) {
    var items = defaultItems(role, device);
    var byKey = {};
    items.forEach(function (it) { byKey[it.key] = it; });
    (rows || []).forEach(function (row) {
      if (!row || row.role !== role || row.device !== device) return;
      /* 他店舗の設定行を混ぜない */
      if (storeId && row.store_id && row.store_id !== storeId) return;
      var it = byKey[row.screen_key];
      if (!it) return; /* 未知・管理設定・端末固定に反する行は効かせない */
      it.hasRow = true;
      /* visible が true のときだけ表示（不正値は隠す側に倒す） */
      it.visible = row.visible === true;
      var order = Number(row.sort_order);
      if (isFinite(order)) it.sortOrder = order;
    });
    items.sort(function (a, b) {
      return ((a.hasRow ? 0 : 1) - (b.hasRow ? 0 : 1)) ||
             (a.sortOrder - b.sortOrder) || (a.defaultOrder - b.defaultOrder);
    });
    return items;
  }

  function visibleItems(rows, role, device, storeId) {
    return mergeSettings(rows, role, device, storeId).filter(function (it) { return it.visible; });
  }

  /* 画面アクセス判定。
     設定が読めた場合は menu_settings のON/OFFを優先する
     （レジ用でもONにした職員用画面は開け、OFFの画面は開けない）。
     loaded=false（設定が読めない）ときは fail-closed で開けない
     （OFFにした画面が設定障害で開くのを防ぐ）。
     管理者は止めない。管理設定は管理者だけ。 */
  function canAccess(opts) {
    opts = opts || {};
    var role = opts.role, device = opts.device, screen = screenByKey(opts.screenKey);
    if (opts.screenKey === ADMIN_SETTINGS_SCREEN.key) return role === 'admin';
    if (!screen) return false; /* 未知の画面キーは止める側に倒す（キー打ち間違いで素通りさせない） */
    if (role === 'admin') return true;
    if (!ROLE_LEVEL[role]) return false;
    if (screen.menu === false) return false; /* 旧店舗TOPは直接URLでも戻す */
    if (DEVICES.indexOf(device) < 0) return false; /* 端末不明は止める */
    if (screen.devices.indexOf(device) < 0) return false;
    if (!opts.loaded) return false; /* fail-closed */
    var rows = opts.rows || [];
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (row && row.role === role && row.device === device && row.screen_key === screen.key &&
          (!opts.storeId || !row.store_id || row.store_id === opts.storeId)) {
        return row.visible === true;
      }
    }
    return defaultVisible(screen, role); /* 行が無ければ初期値 */
  }

  /* 実端末の判定（手動メニュー切替とは別。直接URLの判定に使う） */
  function detectDevice() {
    try {
      var ua = (global.navigator && global.navigator.userAgent) || '';
      if (/iPhone|iPod|Android.*Mobile|Windows Phone/i.test(ua)) return 'mobile';
      if (global.matchMedia && global.matchMedia('(max-width: 767px)').matches) return 'mobile';
    } catch (e) {}
    return 'pc';
  }

  function withTimeout(promise, ms) {
    return Promise.race([
      promise,
      new Promise(function (_, reject) {
        setTimeout(function () { reject(new Error('timeout')); }, ms || 5000);
      })
    ]);
  }

  async function authUserId(client) {
    try {
      var r = await withTimeout(client.auth.getSession(), 5000);
      var sess = r && r.data ? r.data.session : null;
      return sess && sess.user ? sess.user.id : null;
    } catch (e) { return null; }
  }

  /* 所属店舗を決める。推測で1号店へ落とさない（多店舗で誤った店舗を編集しないため）。
     - 所属が1店舗だけならそれ
     - 所属が複数なら特定できないので null（店舗選択UIが要る。管理設定の保存は止める）
     - 所属が無く本部の場合だけ、店舗が1つだけならそれ
     - それ以外は null */
  async function resolveStoreId(client, uid, profile) {
    var ids = (profile && Array.isArray(profile.storeIds)) ? profile.storeIds.filter(Boolean) : null;
    if (!ids && uid) {
      try {
        var r = await client.from('staff_stores').select('store_id')
          .eq('staff_id', uid).order('store_id');
        if (r.error) return null;
        ids = (r.data || []).map(function (x) { return x.store_id; }).filter(Boolean);
      } catch (e) { return null; }
    }
    ids = ids || [];
    if (ids.length === 1) return ids[0];
    if (ids.length > 1) return null;
    if (profile && profile.profileRole === 'hq') {
      try {
        var s = await client.from('stores').select('id')
          .eq('is_active', true).order('code').limit(2);
        if (!s.error && s.data && s.data.length === 1) return s.data[0].id;
      } catch (e) {}
    }
    return null;
  }

  /* 設定を読む。失敗しても例外にせず {loaded:false} を返し、呼び出し側は初期表示にする。 */
  async function loadSettings(client, profile) {
    if (!client) return { loaded: false, rows: [], storeId: null, reason: 'no-client' };
    try {
      var uid = await authUserId(client);
      var storeId = await resolveStoreId(client, uid, profile);
      /* 店舗を特定できないときは全店舗分を読まない（混ざるため）。
         呼び出し側は初期メニュー／初期権限判定に落とす。 */
      if (!storeId) return { loaded: false, rows: [], storeId: null, uid: uid, reason: 'store-unresolved' };
      /* 件数上限対策: 1000件ずつ全件取得（安定ソート付き） */
      var rows = [], pageSize = 1000, offset = 0;
      while (true) {
        var query = client.from('menu_settings')
          .select('store_id,role,device,screen_key,visible,sort_order')
          .eq('store_id', storeId);
        query = query.order('store_id').order('role').order('device').order('screen_key')
          .range(offset, offset + pageSize - 1);
        var res = await withTimeout(query, 5000);
        if (res.error) return { loaded: false, rows: [], storeId: storeId, reason: 'error', error: res.error };
        var page = res.data || [];
        rows = rows.concat(page);
        if (page.length < pageSize) break;
        offset += pageSize;
      }
      rows = rows.filter(function (row) { return row && row.store_id === storeId; });
      return { loaded: true, rows: rows, storeId: storeId, uid: uid };
    } catch (e) {
      return { loaded: false, rows: [], storeId: null, reason: 'exception', error: e };
    }
  }

  /* 保存する項目を絞る（管理設定・未知の画面・端末固定違反を落とす。
     レジ用に職員用カードをONにした項目も保存する） */
  function sanitizeItems(items, role, device) {
    var seen = {};
    return (items || []).filter(function (it) {
      if (!it || seen[it.key]) return false;
      seen[it.key] = true;
      return configurable(screenByKey(it.key), device);
    }).map(function (it, idx) {
      return { screen_key: it.key, visible: it.visible === true, sort_order: idx + 1 };
    });
  }

  async function saveSettings(client, profile, storeId, role, device, items, action) {
    if (!profile || profile.role !== 'admin') throw new Error('管理者だけが保存できます');
    if (!client) throw new Error('接続設定がありません');
    if (ROLES.indexOf(role) < 0 || DEVICES.indexOf(device) < 0) throw new Error('権限・端末の指定が不正です');
    var uid = await authUserId(client);
    if (!uid) throw new Error('ログイン情報を確認できませんでした');
    /* 画面側の profile だけを信じず、DBのプロフィールと所属で再確認する
       （最終防御はRLSの can_admin_store）。 */
    var prof = await client.from('staff_profiles')
      .select('role,is_active').eq('id', uid).maybeSingle();
    if (prof.error || !prof.data || prof.data.is_active !== true ||
        ['hq', 'store_admin'].indexOf(prof.data.role) < 0) {
      throw new Error('管理者だけが保存できます');
    }
    var mine = await client.from('staff_stores')
      .select('store_id,store_role').eq('staff_id', uid).order('store_id');
    if (mine.error) throw new Error('所属店舗を確認できませんでした');
    var adminStores = (mine.data || []).filter(function (r) {
      return prof.data.role === 'store_admin' || r.store_role === 'store_admin';
    }).map(function (r) { return r.store_id; });
    if (prof.data.role === 'hq') {
      if (!storeId) storeId = await resolveStoreId(client, uid, profile);
      if (!storeId) throw new Error('対象店舗を特定できませんでした（店舗が複数ある場合は店舗選択が必要です）');
      var st = await client.from('stores').select('id')
        .eq('id', storeId).eq('is_active', true).maybeSingle();
      if (st.error || !st.data) throw new Error('対象店舗を確認できませんでした');
    } else {
      if (!storeId && adminStores.length === 1) storeId = adminStores[0];
      if (!storeId || adminStores.indexOf(storeId) < 0) {
        throw new Error('所属店舗を確認できませんでした');
      }
    }
    var clean = sanitizeItems(items, role, device);
    if (!clean.length) throw new Error('保存する項目がありません');
    var now = new Date().toISOString();
    var rows = clean.map(function (it) {
      return {
        store_id: storeId, role: role, device: device,
        screen_key: it.screen_key, visible: it.visible, sort_order: it.sort_order,
        updated_by: uid, updated_at: now
      };
    });
    var res = await client.from('menu_settings')
      .upsert(rows, { onConflict: 'store_id,role,device,screen_key' })
      .select('screen_key');
    if (res.error) throw res.error;
    if (!res.data || res.data.length !== rows.length) {
      throw new Error('権限がないため保存できませんでした（' +
        (res.data ? res.data.length : 0) + '/' + rows.length + '件）');
    }
    /* 操作ログ（失敗しても保存自体は止めない） */
    try {
      var _logRes = await client.from('operation_logs').insert({
        store_id: storeId, actor_id: uid,
        action: action || 'menu_settings_update',
        target: 'menu_settings:' + role + '/' + device,
        detail: { items: clean }
      });
      if (_logRes.error) console.warn('operation_logs insert:', _logRes.error);
    } catch (e) { console.warn('operation_logs insert:', e); }
    return { storeId: storeId, rows: rows };
  }

  var api = {
    ROLE_LEVEL: ROLE_LEVEL, ROLES: ROLES, DEVICES: DEVICES,
    SCREENS: SCREENS, ADMIN_SETTINGS_SCREEN: ADMIN_SETTINGS_SCREEN,
    screenByKey: screenByKey, eligible: eligible,
    configurable: configurable, defaultVisible: defaultVisible,
    defaultItems: defaultItems, mergeSettings: mergeSettings,
    visibleItems: visibleItems, canAccess: canAccess,
    detectDevice: detectDevice, loadSettings: loadSettings,
    sanitizeItems: sanitizeItems, saveSettings: saveSettings
  };

  global.HitotsugiMenuSettings = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
