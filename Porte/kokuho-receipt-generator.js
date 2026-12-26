/**
 * 国保連レセプト（CSV）出力モジュール
 * 障害福祉サービス（就労継続支援B型 / 居宅介護 / サービス提供実績記録票 等）対応
 * 
 * 参照仕様: 国保連レセプト仕様_コンテキスト.md (docs/kokuho_spec.md)
 * 文字コード: Shift-JIS (CP932)
 * 改行コード: CRLF (\r\n)
 */

(function (global) {
  'use strict';

  var KokuhoReceiptGenerator = {
    // サービス種類コード
    SERVICE_TYPES: {
      KYOTAKU: '11',        // 居宅介護
      JUTO_HOUMON: '12',    // 重度訪問介護
      SEIKATSU: '22',       // 生活介護
      TANKI_NYUSHO: '24',   // 短期入所
      GROUP_HOME: '33',     // 共同生活援助 (グループホーム)
      SHUUKO_IKOU: '43',    // 就労移行支援
      SHUUKO_B: '46',       // 就労継続支援B型
      KEIKAKU_SOUDAN: '52'  // 計画相談支援
    },

    // データ種別
    DATA_TYPES: {
      J11: 'J11', // 介護給付費・訓練等給付費等請求書 (様式461等)
      J21: 'J21', // 介護給付費・訓練等給付費等明細書 (様式462等)
      J61: 'J61', // サービス提供実績記録票 (様式473等)
      K11: 'K11'  // 障害児施設給付費請求書等
    },

    /**
     * 数値のゼロパディング (前ゼロ埋め)
     * @param {number|string} val 
     * @param {number} length 
     * @returns {string}
     */
    padZero: function (val, length) {
      var s = String(val === null || val === undefined ? '' : val).trim();
      while (s.length < length) {
        s = '0' + s;
      }
      return s;
    },

    /**
     * CSV項目エスケープ (ダブルクォーテーション処理)
     * @param {any} val 
     * @returns {string}
     */
    escapeCsvCell: function (val) {
      if (val === null || val === undefined) return '';
      var s = String(val);
      // 数式インジェクション対策: 先頭（空白・タブの後を含む）が = + - @ の文字列は
      // 表計算ソフトで数式として解釈されないよう ' を前置する（純粋な数値は除く）
      if (!/^-?\d+(\.\d+)?$/.test(s.trim()) && /^[ \t]*[=+\-@\t\r]/.test(s)) {
        s = "'" + s;
      }
      // カンマ、スペース、改行、ダブルクォーテーションを含む場合は囲む
      if (/[",\r\n\s]/.test(s) || /[\u3000-\u9FFF]/.test(s)) {
        return '"' + s.replace(/"/g, '""') + '"';
      }
      return s;
    },

    // 単位数設定の検証（正の整数のみ有効。未設定・負数・小数・非数値は null）
    _parseUnitsSetting: function (val) {
      if (val === null || val === undefined || String(val).trim() === '') return null;
      var t = String(val).trim();
      if (!/^\d+$/.test(t)) return null;
      var n = Number(t);
      return (n > 0 && n <= 99999) ? n : null;
    },

    /**
     * 明細書(4620)・請求書(4610)行へ目標工賃達成加算を反映する。
     * 明細の単位数へ 利用日数×加算単位数 を加え、単価と利用者負担上限から
     * 負担額・請求額を再計算し、請求書行の合計も明細合計へ合わせる。
     * 正確に再計算できない場合は理由付きで例外を投げ、出力させない。
     */
    _applyTargetWageAchieveToRows: function (dataRows, achieveUnits, unitPrice, copayLimits) {
      var units = this._parseUnitsSetting(achieveUnits);
      if (!units) {
        throw new Error('目標工賃達成加算が「あり」ですが、その単位数（正の整数）が未設定または不正なため、国保連CSVの出力を停止しました。設定画面の「目標工賃達成加算（単位/日）」に単位数を登録してください');
      }
      var price = Number(unitPrice);
      if (!(price > 0)) {
        throw new Error('目標工賃達成加算を反映するための地域区分単価が未確定のため、国保連CSVの出力を停止しました');
      }
      var rows = (dataRows || []).map(function (r) { return (r || []).slice(); });
      var details = rows.filter(function (r) { return String(r[0]) === '4620'; });
      if (details.length === 0) {
        throw new Error('対象月の請求明細（実績）がないため、国保連CSVの出力を停止しました（対象なし）');
      }
      details.forEach(function (r) {
        var days = Number(r[5]) || 0;
        var newUnits = (Number(r[6]) || 0) + days * units;
        var gross = Math.floor(newUnits * price);
        var recipient = String(r[1] || '');
        if (!copayLimits || !(recipient in copayLimits)) {
          throw new Error('目標工賃達成加算の反映に必要な利用者負担上限額を確認できない対象者がいるため、国保連CSVの出力を停止しました');
        }
        var limit = Number(copayLimits[recipient]) || 0;
        var copay = Math.min(limit, Math.floor(gross * 0.1));
        r[6] = newUnits;
        r[7] = copay;
        r[8] = gross - copay;
      });
      rows.forEach(function (r) {
        if (String(r[0]) !== '4610') return;
        r[4] = details.length;
        r[5] = details.reduce(function (a, d) { return a + (Number(d[5]) || 0); }, 0);
        r[6] = details.reduce(function (a, d) { return a + (Number(d[6]) || 0); }, 0);
        r[7] = details.reduce(function (a, d) { return a + (Number(d[8]) || 0); }, 0);
        r[8] = details.reduce(function (a, d) { return a + (Number(d[7]) || 0); }, 0);
      });
      return rows;
    },

    // CSVテキストを項目配列へ分解（引用符・改行入り項目対応）
    _parseCsvText: function (text) {
      var rows = [], row = [], cur = '', inQ = false, i, ch;
      var t = String(text || '');
      for (i = 0; i < t.length; i++) {
        ch = t.charAt(i);
        if (inQ) {
          if (ch === '"') {
            if (t.charAt(i + 1) === '"') { cur += '"'; i++; } else inQ = false;
          } else cur += ch;
        } else if (ch === '"' && cur === '') inQ = true;
        else if (ch === ',') { row.push(cur); cur = ''; }
        else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
        else if (ch !== '\r') cur += ch;
      }
      if (cur !== '' || row.length > 0) { row.push(cur); rows.push(row); }
      return rows.filter(function (r) { return r.length > 1 || (r[0] !== '' && r[0] !== undefined); });
    },

    /**
     * 生成済み国保連CSVテキストへ目標工賃達成加算を反映して返す。
     * opts: { achieveUnits, unitPrice, copayLimits, hasReduction }
     * 減算設定がある場合は生成側の減算前単位数からでないと正確に反映できないため停止する。
     */
    applyTargetWageAchieveToCsv: function (csvText, opts) {
      opts = opts || {};
      if (opts.hasReduction) {
        throw new Error('目標工賃達成加算が「あり」ですが、体制減算設定と併用されているため、この画面からは正確に反映できません。国保連CSVの出力を停止しました');
      }
      var parsed = this._parseCsvText(csvText);
      var ctrl = parsed.find(function (r) { return String(r[0]) === '1'; });
      var dataRows = parsed.filter(function (r) { return String(r[0]) === '2'; })
        .map(function (r) { return r.slice(2); });
      if (!ctrl || dataRows.length === 0) {
        throw new Error('対象月の実績がないため、国保連CSVの出力を停止しました（対象なし）');
      }
      var adjusted = this._applyTargetWageAchieveToRows(dataRows, opts.achieveUnits, opts.unitPrice, opts.copayLimits);
      return this.buildReceiptCsvText({
        dataType: String(ctrl[4] || 'J11').trim() || 'J11',
        facilityNumber: ctrl[6],
        targetYm: ctrl[9],
        dataRows: adjusted,
        cityNumber: ctrl[5],
        prefectureNumber: ctrl[7]
      });
    },

    /**
     * (1) コントロールレコード (Record Type 1) 生成
     * @param {Object} opts
     * @param {number} opts.dataRecordCount データレコード(種別2)の総件数
     * @param {string} opts.dataType データ種別 (例: 'J11', 'J21', 'J61')
     * @param {string} opts.facilityNumber 事業所番号 (10桁)
     * @param {string} opts.targetYm 処理対象年月 (YYYYMM例: '202603')
     * @param {string} [opts.cityNumber='000000'] 市町村番号 (6桁)
     * @param {string} [opts.prefectureNumber='00'] 都道府県番号 (2桁)
     * @returns {string} CSV行 (CRLF前まで)
     */
    createControlRecord: function (opts) {
      var recordType = '1';
      var recordNo = this.padZero(1, 9);
      var volumeNo = '000';
      var dataCount = this.padZero(opts.dataRecordCount, 9);
      var dataType = (opts.dataType || 'J11').padEnd(3, ' ').substring(0, 3);
      var cityNo = this.padZero(opts.cityNumber || 0, 6);
      var facilityNo = this.padZero(opts.facilityNumber || '', 10);
      var prefNo = this.padZero(opts.prefectureNumber || 0, 2);
      var mediaType = '1'; // インターネット伝送
      var targetYm = String(opts.targetYm || '').replace(/[^0-9]/g, '').substring(0, 6);
      var reserve = '      '; // 6バイトブランク

      return [
        recordType,
        recordNo,
        volumeNo,
        dataCount,
        dataType,
        cityNo,
        facilityNo,
        prefNo,
        mediaType,
        targetYm,
        reserve
      ].join(',');
    },

    /**
     * (2) データレコード (Record Type 2) 行生成
     * @param {number} lineIndex レコード番号通番 (2から始まる数値)
     * @param {Array<any>} fields データ項目配列
     * @returns {string} CSV行
     */
    createDataRecordLine: function (lineIndex, fields) {
      var recordType = '2';
      var recordNo = this.padZero(lineIndex, 9);
      var escapedFields = (fields || []).map(this.escapeCsvCell.bind(this));
      return [recordType, recordNo].concat(escapedFields).join(',');
    },

    /**
     * (3) エンドレコード (Record Type 3) 生成
     * @param {number} totalLineCount ファイル全体の最終行番号 (全行数)
     * @returns {string} CSV行
     */
    createEndRecord: function (totalLineCount) {
      var recordType = '3';
      var recordNo = this.padZero(totalLineCount, 9);
      return [recordType, recordNo].join(',');
    },

    /**
     * コントロール・データ・エンドレコードをまとめた完全な国保連伝送用CSVテキスト文字列(CRLF)の生成
     * @param {Object} params
     * @param {string} params.dataType データ種別 (例: 'J11')
     * @param {string} params.facilityNumber 事業所番号 (10桁)
     * @param {string} params.targetYm 審査対象年月 (YYYYMM)
     * @param {Array<Array<any>>} params.dataRows データレコード配列
     * @param {string} [params.cityNumber='000000']
     * @param {string} [params.prefectureNumber='00']
     * @returns {string} CRLF改行のCSV文字列
     */
    buildReceiptCsvText: function (params) {
      var dataRows = (params.dataRows || []).map(function (r) { return (r || []).slice(); });

      // 実績0（利用日数0かつ単位数0）の明細行は請求対象ではないため行を作らない
      var beforeCount = dataRows.length;
      dataRows = dataRows.filter(function (r) {
        return !(String(r[0]) === '4620' && (Number(r[5]) || 0) === 0 && (Number(r[6]) || 0) === 0);
      });
      var removedDetails = beforeCount - dataRows.length;
      if (removedDetails > 0) {
        dataRows.forEach(function (r) {
          if (String(r[0]) === '4610') r[4] = Math.max(0, (Number(r[4]) || 0) - removedDetails);
        });
      }
      // 請求書行だけ（請求人数0）・データ行なしは「対象なし」として出力しない
      var hasDetail = dataRows.some(function (r) { return String(r[0]) === '4620'; });
      var invoiceOnlyZero = dataRows.length > 0 && !hasDetail && dataRows.every(function (r) {
        return String(r[0]) === '4610' && (Number(r[4]) || 0) === 0;
      });
      if (dataRows.length === 0 || invoiceOnlyZero) {
        throw new Error('対象月の実績がないため、国保連CSVの出力を停止しました（対象なし）');
      }

      // 目標工賃達成加算「あり」は、単位数設定があれば反映し、無ければ理由付きで停止する
      if (params.targetWageAchieve === 'あり') {
        if (hasDetail) {
          dataRows = this._applyTargetWageAchieveToRows(
            dataRows, params.targetWageAchieveUnits, params.unitPrice, params.copayLimits);
        } else if (dataRows.some(function (r) { return String(r[0]) === '4610'; })) {
          throw new Error('目標工賃達成加算が「あり」ですが、明細行がない請求書のみのCSVへは反映できないため、国保連CSVの出力を停止しました。請求書・明細書一体型で出力してください');
        } else if (!this._parseUnitsSetting(params.targetWageAchieveUnits)) {
          throw new Error('目標工賃達成加算が「あり」ですが、その単位数（正の整数）が未設定または不正なため、国保連CSVの出力を停止しました。設定画面の「目標工賃達成加算（単位/日）」に単位数を登録してください');
        }
      } else if (params.targetWageAchieve !== undefined && params.targetWageAchieve !== null &&
        params.targetWageAchieve !== '' && params.targetWageAchieve !== 'なし') {
        throw new Error('目標工賃達成加算の選択値が不正なため、国保連CSVの出力を停止しました');
      }

      var dataRecordCount = dataRows.length;
      
      var lines = [];

      // 1. コントロールレコード (行番号: 1)
      var ctrlRec = this.createControlRecord({
        dataRecordCount: dataRecordCount,
        dataType: params.dataType || 'J11',
        facilityNumber: params.facilityNumber,
        targetYm: params.targetYm,
        cityNumber: params.cityNumber,
        prefectureNumber: params.prefectureNumber
      });
      lines.push(ctrlRec);

      // 2. データレコード (行番号: 2 ～ N-1)
      for (var i = 0; i < dataRows.length; i++) {
        var lineIndex = i + 2;
        var dataLine = this.createDataRecordLine(lineIndex, dataRows[i]);
        lines.push(dataLine);
      }

      // 3. エンドレコード (行番号: N = dataRecordCount + 2)
      var totalLineCount = dataRecordCount + 2;
      var endRec = this.createEndRecord(totalLineCount);
      lines.push(endRec);

      // CRLFで連結
      return lines.join('\r\n') + '\r\n';
    },

    /**
     * 就労継続支援B型（サービスコード 46）用 サービス提供実績記録票 (J61 / 交換識別4611) データ行
     * @param {Object} record
     * @returns {Array<any>}
     */
    formatShuukouBServiceRecordRow: function (record) {
      return [
        '4611',                                       // 交換情報識別 code
        this.padZero(record.recipientNumber || '', 10), // 受給者証番号 (10桁前ゼロ)
        record.userName || '',                         // 利用者氏名
        record.serviceType || '46',                   // サービス種類コード (46: 就労継続支援B型)
        record.date || '',                            // サービス提供年月日 (YYYYMMDD)
        record.startTime || '',                       // 開始時間 (HHMM)
        record.endTime || '',                         // 終了時間 (HHMM)
        record.actualHours || 0,                      // 算定時間
        record.pickupFlag ? '1' : '0',                // 送迎加算フラグ
        record.mealFlag ? '1' : '0',                  // 食事提供加算フラグ
        record.remarks || ''                          // 備考
      ];
    },

    /**
     * 就労継続支援B型（サービスコード 46）用 介護給付費・訓練等給付費等請求書 (J11 / 交換識別4610) データ行
     * @param {Object} record
     * @returns {Array<any>}
     */
    formatShuukouBClaimInvoiceRow: function (record) {
      return [
        '4610',                                       // 交換情報識別 code (請求書)
        this.padZero(record.facilityNumber || '', 10),  // 指定事業所番号 (10桁)
        record.targetYm || '',                        // 請求年月 (YYYYMM)
        record.serviceType || '46',                   // サービス種類コード (46: 就労継続支援B型)
        record.totalUsersCount || 0,                  // 請求人数
        record.totalDaysCount || 0,                   // 請求延日数
        record.totalUnits || 0,                       // 総給付単位数
        record.totalClaimAmount || 0,                 // 請求額 (単位数×単価)
        record.totalCopayAmount || 0                  // 利用者負担額計
      ];
    },

    /**
     * 就労継続支援B型（サービスコード 46）用 介護給付費・訓練等給付費等明細書 (J21 / 交換識別4620) データ行
     * @param {Object} record
     * @returns {Array<any>}
     */
    formatShuukouBClaimDetailRow: function (record) {
      return [
        '4620',                                       // 交換情報識別 code (明細書)
        this.padZero(record.recipientNumber || '', 10), // 受給者証番号 (10桁前ゼロ)
        record.userName || '',                         // 利用者氏名
        record.serviceType || '46',                   // サービス種類コード (46: 就労継続支援B型)
        record.targetYm || '',                        // サービス提供年月 (YYYYMM)
        record.serviceDays || 0,                      // 利用日数
        record.totalUnits || 0,                       // 算定単位数
        record.copayAmount || 0,                      // 利用者負担額
        record.claimAmount || 0                       // 給付費請求額
      ];
    },

    /**
     * UTF-8文字列を Shift-JIS (CP932) ByteArray に変換
     * Browser / Node.js 両対応 (Encoding.js があれば最優先、次いで TextEncoder, またはフォールバック処理)
     * @param {string} str 
     * @returns {Uint8Array}
     */
    _sjisReverseMap: null,
    _buildSjisReverseMap: function () {
      if (this._sjisReverseMap) return this._sjisReverseMap;
      var map = {};
      if (typeof TextDecoder !== 'undefined') {
        var dec = null;
        try { dec = new TextDecoder('shift-jis', { fatal: true }); } catch (e) { dec = null; }
        if (dec) {
          var leads = [];
          var i, j;
          for (i = 0x81; i <= 0x9F; i++) leads.push(i);
          for (i = 0xE0; i <= 0xFC; i++) leads.push(i);
          for (var li = 0; li < leads.length; li++) {
            for (j = 0x40; j <= 0xFC; j++) {
              if (j === 0x7F) continue;
              try {
                var ch = dec.decode(new Uint8Array([leads[li], j]));
                if (ch && ch.length === 1 && !(ch in map)) map[ch] = [leads[li], j];
              } catch (e) { /* 未定義コードは飛ばす */ }
            }
          }
          for (i = 0xA1; i <= 0xDF; i++) {
            try {
              var hk = dec.decode(new Uint8Array([i]));
              if (hk && hk.length === 1 && !(hk in map)) map[hk] = [i];
            } catch (e) { }
          }
        }
      }
      this._sjisReverseMap = map;
      return map;
    },

    encodeShiftJIS: function (str) {
      if (typeof global.Encoding !== 'undefined' && global.Encoding.convert) {
        var unicodeArray = global.Encoding.stringToCode(str);
        var sjisBytes = global.Encoding.convert(unicodeArray, { to: 'SJIS', from: 'UNICODE' });
        return new Uint8Array(sjisBytes);
      }
      var map = this._buildSjisReverseMap();
      var bytes = [];
      var unmappable = 0;
      for (var i = 0; i < str.length; i++) {
        var code = str.charCodeAt(i);
        var ch = str.charAt(i);
        if (code < 0x80) { bytes.push(code); continue; }
        if (ch === '\u00A5') { bytes.push(0x5C); continue; }
        if (ch === '\u203E') { bytes.push(0x7E); continue; }
        var pair = map[ch];
        if (pair) { for (var k = 0; k < pair.length; k++) bytes.push(pair[k]); }
        else unmappable++;
      }
      if (unmappable > 0) {
        throw new Error('Shift-JISに変換できない文字が' + unmappable + '文字あるため、CSVの出力を停止しました（文字化けしたまま提出しないため）');
      }
      return new Uint8Array(bytes);
    },

    /**
     * ブラウザ上で CSV ファイルのダウンロードを実行
     * @param {string} csvText 
     * @param {string} filename 
     */
    downloadCsv: function (csvText, filename) {
      var sjisUint8 = this.encodeShiftJIS(csvText);
      var blob = new Blob([sjisUint8], { type: 'text/csv;charset=shift-jis;' });
      var defaultFilename = filename || ('kokuho_receipt_' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '.CSV');

      if (navigator.msSaveBlob) { // IE 10+
        navigator.msSaveBlob(blob, defaultFilename);
      } else {
        var link = document.createElement('a');
        if (link.download !== undefined) {
          var url = URL.createObjectURL(blob);
          link.setAttribute('href', url);
          link.setAttribute('download', defaultFilename);
          link.style.visibility = 'hidden';
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);
          setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
        }
      }
    }
  };

  // Export module for Browser & Node
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = KokuhoReceiptGenerator;
  } else {
    global.KokuhoReceiptGenerator = KokuhoReceiptGenerator;
  }

})(typeof window !== 'undefined' ? window : this);
