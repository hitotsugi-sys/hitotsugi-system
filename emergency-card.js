/* emergency-card.js - 救急カード共通ロジック
   独立画面（emergency-card.html）とPorte利用者編集の救急カードタブで共用する。
   利用者情報はPorteの利用者データから引き、追加項目（かかりつけ医・意思疎通・注意点）は
   設定JSON emergencyCard_<利用者ID> に保存する。どちらで入力しても同じ保存先なので相互に反映される。
   確定仕様（2026-12-29）: 血液型・アレルギー・服薬・受給者証番号・事業所情報は載せない。 */
(function (global) {
  'use strict';

  function esc(s) {
    if (s === null || s === undefined) return '';
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function today() {
    var n = new Date();
    n.setMinutes(n.getMinutes() + n.getTimezoneOffset() + 540);
    return n.getFullYear() + '-' + String(n.getMonth() + 1).padStart(2, '0') + '-' +
      String(n.getDate()).padStart(2, '0');
  }
  function fmtDate(d) {
    if (!d || d === 'undefined') return '';
    var p = String(d).slice(0, 10).split('-');
    if (p.length < 3) return '';
    return p[0] + '/' + String(parseInt(p[1], 10)) + '/' + String(parseInt(p[2], 10));
  }
  function fixPhone(v) {
    if (v === null || v === undefined) return '';
    var s = String(v).trim();
    if (!s) return '';
    if (/^\d{9,10}$/.test(s) && s.charAt(0) !== '0') return '0' + s;
    return s;
  }
  function key(userId) { return 'emergencyCard_' + userId; }
  function emptyExtra() { return { primaryDoctor: '', communication: '', cautions: '' }; }
  function parseExtra(raw) {
    var empty = emptyExtra();
    if (!raw) return empty;
    try {
      var o = typeof raw === 'string' ? JSON.parse(raw) : raw;
      Object.keys(empty).forEach(function (k) { if (o && o[k]) empty[k] = o[k]; });
      return empty;
    } catch (e) { return empty; }
  }
  function readExtra(settings, userId) {
    if (!userId || !settings) return emptyExtra();
    return parseExtra(settings[key(userId)]);
  }
  function serializeExtra(extra) {
    extra = extra || {};
    return JSON.stringify({
      primaryDoctor: extra.primaryDoctor || '',
      communication: extra.communication || '',
      cautions: extra.cautions || '',
      updatedAt: today()
    });
  }
  function extraEquals(a, b) {
    a = a || emptyExtra(); b = b || emptyExtra();
    return (a.primaryDoctor || '') === (b.primaryDoctor || '') &&
      (a.communication || '') === (b.communication || '') &&
      (a.cautions || '') === (b.cautions || '');
  }
  function age(birthdate) {
    if (!birthdate) return '';
    var b = new Date(String(birthdate).slice(0, 10) + 'T00:00:00');
    if (isNaN(b.getTime())) return '';
    var n = new Date();
    var a = n.getFullYear() - b.getFullYear();
    if (n.getMonth() < b.getMonth() || (n.getMonth() === b.getMonth() && n.getDate() < b.getDate())) a--;
    return a >= 0 ? a + '歳' : '';
  }
  function parseList(v) {
    if (!v) return [];
    if (Array.isArray(v)) return v;
    try { var o = JSON.parse(v); return Array.isArray(o) ? o : []; } catch (e) { return []; }
  }
  function contacts(u) {
    u = u || {};
    var list = parseList(u.contacts).filter(function (c) { return c && (c.phone || c.note); });
    if (!list.length) {
      if (u.emergencyPhone || u.emergencyContact) list.push({ label: '緊急連絡先', phone: u.emergencyPhone || '', note: u.emergencyContact || '' });
      if (u.contact) list.push({ label: '本人', phone: u.contact, note: '' });
      if (u.contact2) list.push({ label: '家族', phone: u.contact2, note: '' });
      if (u.contact3) list.push({ label: '世話人', phone: u.contact3, note: '' });
    }
    return list;
  }
  function relatedOrgs(u) {
    return parseList((u || {}).relatedOrgs).filter(function (ro) {
      return ro && (ro.service || ro.name || ro.person || ro.contact);
    });
  }
  function address(u) {
    u = u || {};
    var list = parseList(u.addresses);
    var a = list.find(function (x) { return x && x.isPickup; }) || list[0];
    if (a) return [a.prefecture, a.city, a.address].filter(Boolean).join('');
    return [u.prefecture, u.city, u.address].filter(Boolean).join('');
  }
  function isEnded(u) {
    if (!u) return true;
    if (u.endDate) return String(u.endDate).slice(0, 10) < today();
    return u.userStatus === '利用終了';
  }
  function css() {
    return '.em-sheet{background:#fff;color:#222;border:2.5px solid #b33a3a;border-radius:8px;padding:18px 20px;max-width:190mm;margin:0 auto;font-family:"Yu Gothic","Meiryo",sans-serif}' +
      '.em-hdr{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:2px solid #b33a3a;padding-bottom:8px;margin-bottom:12px}' +
      '.em-title{font-size:24px;font-weight:800;color:#b33a3a;letter-spacing:.06em}' +
      '.em-sub{font-size:11px;color:#555;text-align:right;line-height:1.6}' +
      '.em-name{font-size:30px;font-weight:800;line-height:1.25}' +
      '.em-furi{font-size:13px;color:#555}' +
      '.em-sec{margin-bottom:12px;break-inside:avoid}' +
      '.em-sec-t{font-size:14px;font-weight:800;color:#fff;background:#b33a3a;border-radius:4px;padding:4px 10px;margin-bottom:6px}' +
      '.em-tbl{width:100%;border-collapse:collapse}' +
      '.em-tbl th,.em-tbl td{border:1px solid #bbb;padding:6px 9px;font-size:13.5px;line-height:1.55;vertical-align:top}' +
      '.em-tbl th{background:#fdf2f2;text-align:left;width:22%;color:#7a1f1f;white-space:nowrap}' +
      '.em-big{font-size:17px;font-weight:800}' +
      '.em-blank{display:block;border-bottom:1px solid #999;min-height:22px}' +
      '.em-blank2{display:block;border-bottom:1px solid #999;min-height:44px}' +
      '.em-ftr{margin-top:12px;font-size:10.5px;color:#555;border-top:1px solid #ddd;padding-top:6px;line-height:1.6}';
  }
  function buildHtml(u, extra) {
    u = u || {}; extra = extra || {};
    var nl = function (t) { return esc(t || '').replace(/\n/g, '<br>'); };
    var val = function (t, tall) { return t ? nl(t) : '<span class="' + (tall ? 'em-blank2' : 'em-blank') + '"></span>'; };
    var cs = contacts(u);
    var contactRows = cs.length
      ? cs.map(function (c) {
          return '<tr><th>' + esc(c.label || '連絡先') + '</th><td>' + (c.note ? esc(c.note) + '　' : '') +
            (c.phone ? '<span class="em-big">' + esc(fixPhone(c.phone)) + '</span>' : val('')) + '</td></tr>';
        }).join('')
      : '<tr><th>氏名・続柄</th><td>' + val('') + '</td></tr><tr><th>電話番号</th><td>' + val('') + '</td></tr>';
    var relOrgs = relatedOrgs(u);
    var relOrgRows = relOrgs.length
      ? relOrgs.map(function (ro) {
          return '<tr><td>' + val(ro.service) + '</td><td>' + val(ro.name) + '</td><td>' + val(ro.person) + '</td><td>' + val(ro.contact) + '</td></tr>';
        }).join('')
      : '<tr><td>' + val('') + '</td><td>' + val('') + '</td><td>' + val('') + '</td><td>' + val('') + '</td></tr>';
    var disText = [u.disability, u.disabilityName].filter(Boolean).join('／');
    var bookText = [u.handicapBook, u.handicapGrade].filter(Boolean).join(' ');
    var birthText = u.birthdate ? fmtDate(u.birthdate) + (age(u.birthdate) ? '（' + age(u.birthdate) + '）' : '') : '';
    /* 確定仕様の項目順: 氏名等 → 住所 → 緊急連絡先 → 関係先事業所 → 既往歴 →
       かかりつけ医 → 障がい種別・手帳 → 意思疎通・注意点 */
    return '<div class="em-sheet">' +
      '<div class="em-hdr"><div><div class="em-title">🚑 救急カード</div><div style="font-size:11px;color:#555">緊急搬送時に救急隊へお渡しください</div></div>' +
      '<div class="em-sub">作成日：' + fmtDate(today()) + '</div></div>' +
      '<div style="margin-bottom:12px">' +
      '<div class="em-furi">' + esc(u.furigana || '') + '</div><div class="em-name">' + esc(u.name || '') + ' 様</div>' +
      '<div style="font-size:14px;margin-top:4px">' + esc([birthText, u.gender].filter(Boolean).join('　')) + '</div></div>' +
      '<div class="em-sec"><table class="em-tbl">' +
      '<tr><th>住所</th><td>' + val(address(u)) + '</td></tr>' +
      '</table></div>' +
      '<div class="em-sec"><div class="em-sec-t">緊急連絡先</div><table class="em-tbl">' + contactRows + '</table></div>' +
      '<div class="em-sec"><div class="em-sec-t">関係先事業所</div><table class="em-tbl">' +
      '<tr><th style="width:auto">サービス</th><th style="width:auto">事業所名</th><th style="width:auto">担当者</th><th style="width:auto">連絡先</th></tr>' +
      relOrgRows + '</table></div>' +
      '<div class="em-sec"><div class="em-sec-t">医療情報</div><table class="em-tbl">' +
      '<tr><th>既往歴</th><td>' + val(u.medicalHistory, true) + '</td></tr>' +
      '<tr><th>かかりつけ医</th><td>' + val(extra.primaryDoctor) + '</td></tr>' +
      '</table></div>' +
      '<div class="em-sec"><div class="em-sec-t">障がい種別・手帳</div><table class="em-tbl">' +
      '<tr><th>障がい種別・疾患名</th><td>' + val(disText) + '</td></tr>' +
      '<tr><th>手帳・等級</th><td>' + val(bookText) + '</td></tr>' +
      '</table></div>' +
      '<div class="em-sec"><div class="em-sec-t">意思疎通・注意点</div><table class="em-tbl">' +
      '<tr><th>意思疎通の方法</th><td>' + val(extra.communication, true) + '</td></tr>' +
      '<tr><th>注意点・発作時の対応</th><td>' + val(extra.cautions, true) + '</td></tr>' +
      '</table></div>' +
      '<div class="em-ftr">※情報は作成日時点のものです。空欄は手書きでご記入ください。個人情報を含むため、取り扱いにご注意ください。</div>' +
      '</div>';
  }
  function printDocumentHtml(u, extra) {
    return '<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><title>救急カード（' + esc((u || {}).name || '') + '様）</title>' +
      '<style>@page{size:A4;margin:10mm}body{margin:0;padding:16px;background:#fff}' +
      '.no-print{display:flex;justify-content:flex-end;gap:8px;margin-bottom:12px;max-width:190mm;margin-left:auto;margin-right:auto}' +
      '.no-print button{padding:8px 18px;border-radius:6px;border:none;cursor:pointer;font-weight:700;font-size:13px}' +
      css() +
      '@media print{body{padding:0}.no-print{display:none!important}}' +
      '</style></head><body>' +
      '<div class="no-print"><button onclick="window.print()" style="background:#b33a3a;color:#fff">🖨️ 印刷 / PDFとして保存</button><button onclick="window.close()" style="background:#eee;color:#333">閉じる</button></div>' +
      buildHtml(u, extra) +
      '<scr' + 'ipt>window.onload=function(){setTimeout(function(){window.print();},300);};</scr' + 'ipt></body></html>';
  }
  function openPrint(u, extra, existingWindow) {
    var w = existingWindow || global.open('', '_blank', 'width=900,height=1100');
    if (!w) return false;
    w.document.open();
    w.document.write(printDocumentHtml(u, extra));
    w.document.close();
    return true;
  }

  var api = {
    esc: esc, today: today, fmtDate: fmtDate, fixPhone: fixPhone,
    key: key, emptyExtra: emptyExtra, parseExtra: parseExtra, readExtra: readExtra,
    serializeExtra: serializeExtra, extraEquals: extraEquals,
    age: age, parseList: parseList, contacts: contacts, relatedOrgs: relatedOrgs,
    address: address, isEnded: isEnded, css: css, buildHtml: buildHtml,
    printDocumentHtml: printDocumentHtml, openPrint: openPrint
  };
  global.EmergencyCard = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
