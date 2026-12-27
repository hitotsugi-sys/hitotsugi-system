/* ai-privacy.js — AI送信前の機械的マスキングと送信前確認（共通）
   氏名・フリガナ・イニシャル・電話・メール・受給者証番号等の識別子を
   画面側で伏せてから送る。サーバー側（ai-generate）でも識別子除去を重ねる。
   氏名が必要な出力は、AIが書く「ご本人様」を画面側で差し戻す。 */
(function (global) {
  'use strict';

  function variantsOf(person) {
    var out = [];
    if (!person) return out;
    var names = [];
    if (typeof person === 'string') names.push(person);
    else {
      if (person.name) names.push(String(person.name));
      if (person.furigana) names.push(String(person.furigana));
      if (person.kana) names.push(String(person.kana));
    }
    names.forEach(function (n) {
      var t = n.trim();
      if (!t) return;
      out.push(t);
      out.push(t.replace(/[\s　]+/g, ''));
      t.split(/[\s　]+/).forEach(function (p) { if (p.length >= 2) out.push(p); });
      // フリガナ（ローマ字）からのイニシャル形: T.T. / T・T / T T
      var parts = t.split(/[\s　]+/).filter(Boolean);
      if (parts.length >= 2 && parts.every(function (p) { return /^[A-Za-z]/.test(p); })) {
        var ini = parts.map(function (p) { return p.charAt(0).toUpperCase(); });
        out.push(ini.join('.') + '.');
        out.push(ini.join('.'));
        out.push(ini.join('・'));
        out.push(ini.join(' '));
      }
    });
    return out;
  }

  function maskGenericIdentifiers(text) {
    var t = String(text == null ? '' : text);
    // ラベル付き識別子は値ごと伏せる
    t = t.replace(/(受給者証番号|受給者番号|マイナンバー|個人番号|保険証番号|被保険者番号|基礎年金番号|年金番号)\s*[:：]?\s*[0-9０-９\-ー ]+/g, '$1：［伏せ字］');
    t = t.replace(/(生年月日|誕生日)\s*[:：]?\s*[0-9０-９年月日\/\-\. ]+/g, '$1：［伏せ字］');
    t = t.replace(/(住所|現住所)\s*[:：][^\n]*/g, '$1：［伏せ字］');
    t = t.replace(/(電話|携帯|連絡先|TEL)\s*[:：]?\s*0[0-9０-９\-ー ]{8,}/gi, '$1：［伏せ字］');
    // メール・電話・郵便番号・長い数字列
    t = t.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '［メール伏せ字］');
    t = t.replace(/〒\s*[0-9０-９]{3}[-ー][0-9０-９]{4}/g, '〒［伏せ字］');
    t = t.replace(/(^|[^\d])0\d{1,4}[-ー]\d{1,4}[-ー]\d{3,4}(?!\d)/g, '$1［電話伏せ字］');
    t = t.replace(/(^|[^\d])0[789]0\d{8}(?!\d)/g, '$1［電話伏せ字］');
    t = t.replace(/\d{7,}/g, '［番号伏せ字］');
    t = t.replace(/\d{4}[-ー]\d{4}[-ー]\d{4}/g, '［番号伏せ字］');
    // イニシャル形（T.T. / T・T / Tさん）
    t = t.replace(/\b[A-Z](?:\.[A-Z])+\.?/g, '対象者');
    t = t.replace(/[A-Z]・[A-Z](?:・[A-Z])*/g, '対象者');
    t = t.replace(/(^|[^A-Za-z])[A-Z](さん|様|氏)/g, '$1対象者$2');
    return t;
  }

  /* opts: { users: [person...], staff: [person...], extraUsers: [name...], extraStaff: [name...] }
     person は {name, furigana} または文字列 */
  function maskText(text, opts) {
    opts = opts || {};
    var t = String(text == null ? '' : text);
    var jobs = [];
    (opts.users || []).concat(opts.extraUsers || []).forEach(function (p) {
      variantsOf(p).forEach(function (v) { jobs.push([v, '対象者']); });
    });
    (opts.staff || []).concat(opts.extraStaff || []).forEach(function (p) {
      variantsOf(p).forEach(function (v) { jobs.push([v, '職員']); });
    });
    // 長いものから置換（部分一致で氏名の片割れを残さない）
    jobs.sort(function (a, b) { return b[0].length - a[0].length; });
    var seen = {};
    jobs.forEach(function (job) {
      var v = job[0];
      if (!v || v.length < 2 || seen[v]) return;
      seen[v] = true;
      if (t.indexOf(v) >= 0) t = t.split(v).join(job[1]);
    });
    return maskGenericIdentifiers(t);
  }

  function maskFields(value, opts) {
    if (typeof value === 'string') return maskText(value, opts);
    if (Array.isArray(value)) return value.map(function (v) { return maskFields(v, opts); });
    if (value && typeof value === 'object') {
      var out = {};
      Object.keys(value).forEach(function (k) { out[k] = maskFields(value[k], opts); });
      return out;
    }
    return value;
  }

  function previewText(fields) {
    var lines = [];
    function walk(v, label) {
      if (v === null || v === undefined || v === '') return;
      if (typeof v === 'string') { lines.push('【' + label + '】' + v); return; }
      if (Array.isArray(v)) {
        v.forEach(function (item, i) { walk(item, label + (v.length > 1 ? ' ' + (i + 1) : '')); });
        return;
      }
      if (typeof v === 'object') {
        Object.keys(v).forEach(function (k) { walk(v[k], label ? label + '・' + k : k); });
        return;
      }
      lines.push('【' + label + '】' + String(v));
    }
    walk(fields, '');
    var text = lines.join('\n');
    if (text.length > 1600) text = text.slice(0, 1600) + '\n…（以下省略）';
    return text || '（送信内容なし）';
  }

  /* 送信前確認。マスキング後の内容そのものを表示し、OKのときだけ送る。 */
  function confirmSend(label, maskedFields) {
    var msg = 'AIへ次の内容を送信します（氏名・イニシャル・番号などは伏せてあります）。\n' +
      '個人が特定できる情報が残っていないか確認してください。\n\n' +
      '■ ' + (label || 'AI生成') + '\n' + previewText(maskedFields) +
      '\n\nこの内容で送信しますか？';
    try { return !!global.confirm(msg); } catch (e) { return false; }
  }

  global.HitotsugiAiPrivacy = {
    maskText: maskText,
    maskFields: maskFields,
    maskGenericIdentifiers: maskGenericIdentifiers,
    confirmSend: confirmSend,
    previewText: previewText
  };
})(typeof window !== 'undefined' ? window : globalThis);
