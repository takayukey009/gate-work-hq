/**
 * ====================================================
 * GATE オーディション管理 - ゼロタッチ全自動蓄積エンジン
 * 1. 営業アタック正規化Upsert（16列A:P維持・備考追記・ステージ逆戻り防止）
 * 2. 真の30日超過 自動クローズ＆仮予定削除＆復元保護([自動クローズ除外])
 * 3. 5ソース自動収集（Gmail下書き / Gmail営業 / Calendar商談・確定AD /
 *    agent-async-hub ad-event-json Webhook & ポーラー / Googleフォーム）
 * 4. Smart Auto-Apply ＋ 1クリック Undo/Revert ロールバック
 * ====================================================
 */

const ZT_SALES_SHEET = '営業アタック';
const ZT_SALES_COLS = 16;
const ZT_EXPIRE_EXEMPT_TAG = '[自動クローズ除外]';
const ZT_DEFAULT_AGENT_HUB_REPO = 'takayukey009/agent-async-hub';

const ZT_SALES_STAGE_RANK = {
  '休眠': -1,
  '未アプローチ': 0,
  '未着手': 0,
  'コンタクト中': 1,
  '面談済': 2,
  '案件検討中': 3,
  'WS講師依頼済': 3,
  '受注・決定': 4
};

const ZT_VALID_AD_STAGES = [
  'discovered',
  'drafted',
  'submitted_by_human',
  'status_updated'
];

// ============================================================
// 1. 営業アタック 正規化Upsert（重複ゼロ・16列A:P完全維持）
// ============================================================
function normalizeCompanyName_(name) {
  let s = String(name || '').trim();
  if (!s) return '';
  // 全角英数を半角へ
  s = s.replace(/[Ａ-Ｚａ-ｚ０-９]/g, function(ch) {
    return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0);
  });
  return s
    .replace(/株式会社|合同会社|有限会社|一般社団法人|特定非営利活動法人|\(株\)|（株）|㈱|\(有\)|（有）|㈲|\(同\)|（同）/g, '')
    .replace(/\b(?:inc\.?|co\.?,?\s*ltd\.?|ltd\.?|llc\.?|corp\.?)\b/ig, '')
    .replace(/[\s　・\/\-_:：!！?？,、。.~〜～()（）「」『』【】]+/g, '')
    .replace(/(?:さま|さん|様|氏)$/g, '')
    .toLowerCase()
    .trim();
}

function getNextSalesId_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return 1;
  const vals = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  let maxId = 0;
  for (let i = 0; i < vals.length; i++) {
    const n = Number(vals[i][0]);
    if (!isNaN(n) && n > maxId) maxId = n;
  }
  return maxId + 1;
}

function buildSalesSnapshot_(row) {
  if (!row) return null;
  const r = row.slice();
  while (r.length < ZT_SALES_COLS) r.push('');
  return {
    id: r[0],
    companyName: String(r[1] || ''),
    companyType: String(r[2] || ''),
    contactName: String(r[3] || ''),
    contactInfo: String(r[4] || ''),
    lastApproachDate: String(r[5] || ''),
    approachMethod: String(r[6] || ''),
    nextApproachDate: String(r[7] || ''),
    nextApproachAction: String(r[8] || ''),
    status: String(r[9] || ''),
    talentName: String(r[10] || ''),
    rating: String(r[11] || ''),
    notes: String(r[12] || ''),
    regDate: String(r[13] || ''),
    updateDate: String(r[14] || ''),
    tags: String(r[15] || '')
  };
}

function findMatchingSalesRow_(sheet, params, cachedValues) {
  if (!sheet && !cachedValues) return null;
  const values = cachedValues || (function() {
    const lastRow = sheet.getLastRow();
    if (lastRow <= 1) return [];
    const cols = Math.min(Math.max(sheet.getLastColumn(), ZT_SALES_COLS), ZT_SALES_COLS);
    return sheet.getRange(2, 1, lastRow - 1, cols).getValues();
  })();
  if (values.length === 0) return null;

  const targetId = String(params.id || params.ID || '').trim();
  const targetCompRaw = String(params.companyName || '').trim();
  const targetCompNorm = normalizeCompanyName_(targetCompRaw);
  const targetContactNorm = String(params.contactName || '').replace(/[\s　様さまさん氏]+/g, '').toLowerCase();
  const targetEmails = extractEmailsFromText_(String(params.contactInfo || '') + ' ' + (Array.isArray(params.contactEmails) ? params.contactEmails.join(' ') : ''));
  const targetDomains = getNonGenericDomains_(targetEmails);

  // Pass 1: ID完全一致
  if (targetId && targetId !== 'undefined') {
    for (let i = 0; i < values.length; i++) {
      const cId = String(values[i][0] || '').trim();
      if (cId && (cId === targetId || (!isNaN(Number(cId)) && !isNaN(Number(targetId)) && Number(cId) === Number(targetId)))) {
        return { rowIndex: i + 2, id: values[i][0], rowValues: values[i], matchReason: 'id' };
      }
    }
  }

  // Pass 2: 連絡先メールアドレス完全一致
  if (targetEmails.length > 0) {
    for (let i = 0; i < values.length; i++) {
      const rowEmails = extractEmailsFromText_(String(values[i][4] || '') + ' ' + String(values[i][12] || ''));
      if (targetEmails.some(function(em) { return rowEmails.indexOf(em) !== -1; })) {
        return { rowIndex: i + 2, id: values[i][0], rowValues: values[i], matchReason: 'contact_email' };
      }
    }
  }

  // Pass 3: 正規化社名一致（株式会社/(株)/全半角ゆらぎ吸収）
  if (targetCompNorm) {
    let fuzzyHit = null;
    for (let i = 0; i < values.length; i++) {
      const cRaw = String(values[i][1] || '').trim();
      if (!cRaw) continue;
      if (cRaw === targetCompRaw) {
        return { rowIndex: i + 2, id: values[i][0], rowValues: values[i], matchReason: 'company_exact' };
      }
      const cNorm = normalizeCompanyName_(cRaw);
      if (!cNorm) continue;
      if (cNorm === targetCompNorm) {
        return { rowIndex: i + 2, id: values[i][0], rowValues: values[i], matchReason: 'company_normalized' };
      }
      const minLen = Math.min(cNorm.length, targetCompNorm.length);
      if (minLen >= 3 && (cNorm.indexOf(targetCompNorm) !== -1 || targetCompNorm.indexOf(cNorm) !== -1)) {
        if (!fuzzyHit) fuzzyHit = { rowIndex: i + 2, id: values[i][0], rowValues: values[i], matchReason: 'company_fuzzy' };
      }
    }
    if (fuzzyHit) return fuzzyHit;
  }

  // Pass 4: 非汎用ドメイン一致（または担当者名一致）
  if (targetDomains.length > 0) {
    for (let i = 0; i < values.length; i++) {
      const rowDomains = getNonGenericDomains_(extractEmailsFromText_(String(values[i][4] || '')));
      if (targetDomains.some(function(d) { return rowDomains.indexOf(d) !== -1; })) {
        return { rowIndex: i + 2, id: values[i][0], rowValues: values[i], matchReason: 'contact_domain' };
      }
    }
  }

  if (targetContactNorm && targetContactNorm.length >= 2) {
    for (let i = 0; i < values.length; i++) {
      const rowContact = String(values[i][3] || '').replace(/[\s　様さまさん氏]+/g, '').toLowerCase();
      if (rowContact && rowContact === targetContactNorm) {
        return { rowIndex: i + 2, id: values[i][0], rowValues: values[i], matchReason: 'contact_name' };
      }
    }
  }

  return null;
}

function mergeCommaUnique_(curStr, addStr) {
  const parts = (String(curStr || '') + ',' + String(addStr || ''))
    .split(/[,、\n]+/)
    .map(function(s) { return s.trim(); })
    .filter(Boolean);
  const uniq = [];
  for (let i = 0; i < parts.length; i++) {
    if (uniq.indexOf(parts[i]) === -1) uniq.push(parts[i]);
  }
  return uniq.join(', ');
}

function appendUniqueNote_(curNotes, addNote) {
  const cur = String(curNotes || '').trim();
  const add = String(addNote || '').trim();
  if (!add) return cur;
  if (!cur) return add;
  if (cur.indexOf(add) !== -1) return cur;
  return cur + '\n' + add;
}

/**
 * 営業アタックの安全な正規化Upsert（16列A:P完全維持）
 * autoIngest=true 時は上位ステージへの逆戻りを禁止し、備考・タレント・連絡先を追記マージする
 */
function upsertSalesAttackRecord_(data, options) {
  const opts = options || {};
  const lock = opts.skipLock ? null : LockService.getScriptLock();
  if (lock) lock.waitLock(10000);

  try {
    const ss = getTargetSpreadsheet_();
    const sheet = ss.getSheetByName(ZT_SALES_SHEET);
    if (!sheet) {
      return { success: false, error: '営業アタックシートが見つかりません' };
    }

    const today = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd');
    const autoIngest = Boolean(opts.autoIngest);
    const match = findMatchingSalesRow_(sheet, {
      id: data.id || data.ID,
      companyName: data.companyName,
      contactName: data.contactName,
      contactInfo: data.contactInfo,
      contactEmails: data.contactEmails
    });

    if (match) {
      const curCols = Math.max(sheet.getLastColumn(), ZT_SALES_COLS);
      const rawRow = sheet.getRange(match.rowIndex, 1, 1, Math.min(curCols, ZT_SALES_COLS)).getValues()[0];
      while (rawRow.length < ZT_SALES_COLS) rawRow.push('');
      const beforeSnapshot = buildSalesSnapshot_(rawRow);

      const actualId = rawRow[0] || data.id || data.ID;
      let origRegDate = today;
      if (rawRow[13]) {
        origRegDate = rawRow[13] instanceof Date
          ? Utilities.formatDate(rawRow[13], 'Asia/Tokyo', 'yyyy/MM/dd')
          : String(rawRow[13]);
      }

      const curStatus = String(rawRow[9] || '未アプローチ').trim();
      let nextStatus = data.status !== undefined && data.status !== '' ? String(data.status).trim() : curStatus;
      if (autoIngest) {
        const curRank = ZT_SALES_STAGE_RANK[curStatus] !== undefined ? ZT_SALES_STAGE_RANK[curStatus] : 0;
        const newRank = ZT_SALES_STAGE_RANK[nextStatus] !== undefined ? ZT_SALES_STAGE_RANK[nextStatus] : 0;
        // 自動収集では上位ステージ（受注・決定/案件検討中/面談済 等）を絶対に格下げしない
        if (curRank >= 0 && newRank < curRank) {
          nextStatus = curStatus;
        }
      }

      const mergedNotes = (autoIngest || opts.appendNotes)
        ? appendUniqueNote_(rawRow[12], data.notes)
        : (data.notes !== undefined ? String(data.notes) : String(rawRow[12] || ''));

      const mergedContactInfo = autoIngest
        ? mergeCommaUnique_(rawRow[4], data.contactInfo)
        : (data.contactInfo !== undefined ? String(data.contactInfo) : String(rawRow[4] || ''));

      const mergedTalents = autoIngest
        ? mergeCommaUnique_(rawRow[10], data.talentName)
        : (data.talentName !== undefined ? String(data.talentName) : String(rawRow[10] || ''));

      const mergedTags = autoIngest
        ? mergeCommaUnique_(rawRow[15], data.tags)
        : (data.tags !== undefined ? String(data.tags) : String(rawRow[15] || ''));

      const mergedLastDate = (data.lastApproachDate !== undefined && data.lastApproachDate !== '')
        ? (autoIngest && rawRow[5] && String(rawRow[5]) > String(data.lastApproachDate) ? rawRow[5] : data.lastApproachDate)
        : rawRow[5];

      const updatedRow = [
        actualId,
        (!autoIngest && data.companyName !== undefined && data.companyName !== '') ? data.companyName : (rawRow[1] || data.companyName || ''),
        (!autoIngest && data.companyType !== undefined) ? data.companyType : (rawRow[2] || data.companyType || '制作会社'),
        (!autoIngest && data.contactName !== undefined) ? data.contactName : (rawRow[3] || data.contactName || ''),
        mergedContactInfo,
        mergedLastDate,
        (!autoIngest && data.approachMethod !== undefined) ? data.approachMethod : (rawRow[6] || data.approachMethod || ''),
        (!autoIngest && data.nextApproachDate !== undefined) ? data.nextApproachDate : (rawRow[7] || data.nextApproachDate || ''),
        (!autoIngest && data.nextApproachAction !== undefined) ? data.nextApproachAction : (rawRow[8] || data.nextApproachAction || ''),
        nextStatus,
        mergedTalents,
        (!autoIngest && data.rating !== undefined) ? data.rating : (rawRow[11] || data.rating || ''),
        mergedNotes,
        origRegDate,
        today,
        mergedTags
      ];

      sheet.getRange(match.rowIndex, 1, 1, ZT_SALES_COLS).setValues([updatedRow]);
      return {
        success: true,
        id: actualId,
        updated: true,
        created: false,
        row: match.rowIndex,
        status: nextStatus,
        companyName: updatedRow[1],
        beforeSnapshot: beforeSnapshot
      };
    }

    if (!String(data.companyName || '').trim() && !String(data.contactName || '').trim()) {
      return { success: false, error: '社名または担当者名が空のため登録できません' };
    }

    const nextId = getNextSalesId_(sheet);
    const newRow = [
      nextId,
      String(data.companyName || data.contactName || '').trim(),
      data.companyType || '制作会社',
      data.contactName || '',
      data.contactInfo || '',
      data.lastApproachDate || (autoIngest ? today : ''),
      data.approachMethod || '',
      data.nextApproachDate || '',
      data.nextApproachAction || '',
      data.status || (autoIngest ? 'コンタクト中' : '未アプローチ'),
      data.talentName || '',
      data.rating || '',
      data.notes || '',
      today,
      today,
      data.tags || ''
    ];
    const targetRow = sheet.getLastRow() + 1;
    sheet.getRange(targetRow, 1, 1, ZT_SALES_COLS).setValues([newRow]);
    return {
      success: true,
      id: nextId,
      updated: false,
      created: true,
      row: targetRow,
      status: newRow[9],
      companyName: newRow[1],
      beforeSnapshot: null
    };
  } finally {
    if (lock) lock.releaseLock();
  }
}

// ============================================================
// 2. 真の30日超過 自動クローズエンジン（年跨ぎ保護・復元除外永続化）
// ============================================================
function extractAllDatesSafeGas_(val, referenceDate) {
  if (!val) return [];
  if (val instanceof Date) {
    return isNaN(val.getTime()) ? [] : [new Date(val.getFullYear(), val.getMonth(), val.getDate())];
  }
  const str = String(val).trim();
  if (!str) return [];

  const ref = (referenceDate instanceof Date && !isNaN(referenceDate.getTime())) ? referenceDate : new Date();
  const refYear = ref.getFullYear();
  const refMonth = ref.getMonth() + 1; // 1..12

  const dates = [];
  let lastYear = refYear;
  let lastMonth = 0;

  // YYYY/MM/DD | M/D | YYYY年M月(上/中/下旬) | M月(上/中/下旬/末) | YYYY年(春夏秋冬)
  const re = /(?:(20\d{2})[\/\-\.年])(\d{1,2})[\/\-\.月](\d{1,2})日?|(\d{1,2})[\/月](\d{1,2})日?|(?:(20\d{2})年)?(\d{1,2})月(上旬|中旬|下旬|月末|末|頃)|(20\d{2})年(春|夏|秋|冬)/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    let y, mo, day;
    if (m[1]) {
      y = +m[1]; mo = +m[2]; day = +m[3];
      lastYear = y; lastMonth = mo;
    } else if (m[4]) {
      mo = +m[4]; day = +m[5];
      if (lastMonth && mo < lastMonth && lastMonth >= 10 && mo <= 3) {
        y = lastYear + 1;
      } else if (!lastMonth && refMonth >= 10 && mo <= 3) {
        y = refYear + 1;
      } else {
        y = lastYear;
      }
      lastYear = y; lastMonth = mo;
    } else if (m[7]) {
      mo = +m[7];
      if (m[6]) {
        y = +m[6];
      } else if (refMonth >= 10 && mo <= 3) {
        y = refYear + 1;
      } else {
        y = lastYear;
      }
      day = m[8] === '上旬' ? 10 : m[8] === '中旬' ? 20 : new Date(y, mo, 0).getDate();
      lastYear = y; lastMonth = mo;
    } else if (m[9]) {
      y = +m[9];
      const map = { '春': [5, 31], '夏': [8, 31], '秋': [11, 30], '冬': [12, 31] };
      mo = map[m[10]][0]; day = map[m[10]][1];
      lastYear = y; lastMonth = mo;
    }
    if (mo >= 1 && mo <= 12 && day >= 1 && day <= 31) {
      const dt = new Date(y, mo - 1, day);
      if (dt.getMonth() === mo - 1 && dt.getDate() === day) dates.push(dt);
    }
  }
  return dates;
}

/**
 * 真の30日超過 自動クローズエンジン
 * - 締切日/AD日/結果発表/公開日/更新日/登録日の最新日から daysThreshold(30日)以上経過
 * - 未来予定が1つでもあれば絶対にクローズしない（12月→1月年跨ぎも保護）
 * - 受注/出演確定/完了/合格/出演決定/[自動クローズ除外] は絶対にクローズしない
 * - dryRun=true で非破壊プレビュー対応
 */
function runAutoExpireOverdueAuditions_(options) {
  const opts = options || {};
  const daysThreshold = Math.max(Number(opts.days) || 30, 1);
  const dryRun = Boolean(opts.dryRun);
  const lock = (dryRun || opts.skipLock) ? null : LockService.getScriptLock();
  if (lock) lock.waitLock(15000);

  try {
    const ss = getTargetSpreadsheet_();
    const sheet = ss.getSheetByName(SHEET_NAME);
    if (!sheet || sheet.getLastRow() < 2) {
      return { success: true, dryRun: dryRun, days: daysThreshold, closedCount: 0, updated: 0, calendarCleaned: 0, items: [] };
    }

    const now = opts.now ? new Date(opts.now) : new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const todayStr = Utilities.formatDate(now, 'Asia/Tokyo', 'yyyy/MM/dd');
    const maxDt = function(arr) {
      return arr.length ? new Date(Math.max.apply(null, arr.map(function(x) { return x.getTime(); }))) : null;
    };

    const values = sheet.getRange(2, 1, sheet.getLastRow() - 1, 17).getValues();
    const queueSheet = dryRun ? null : getOrCreateSyncQueueSheet_();
    const queueEntries = [];
    const closedItems = [];
    let totalCalCleaned = 0;

    for (let i = 0; i < values.length; i++) {
      const row = values[i];
      const talent = String(row[1] || '').trim();
      const audName = String(row[3] || '').trim();
      if (!talent && !audName) continue;

      const status = String(row[7] || '').trim();
      const result = String(row[10] || '').trim();
      const actionText = String(row[9] || '');
      const notesText = String(row[11] || '');

      // 保護条件: 完了/受注/出演確定/合格/不合格系/手動復元除外タグ
      if (status === '完了' || status === '受注' || status === '出演確定' ||
          result === '合格' || result === '出演決定' || isRejectionResult_(result)) {
        continue;
      }
      if (notesText.indexOf(ZT_EXPIRE_EXEMPT_TAG) !== -1 || actionText.indexOf(ZT_EXPIRE_EXEMPT_TAG) !== -1) {
        continue;
      }

      const metaDts = extractAllDatesSafeGas_(row[13], now).concat(extractAllDatesSafeGas_(row[12], now));
      const refDate = maxDt(metaDts) || now;

      const schedDts = []
        .concat(extractAllDatesSafeGas_(row[5], refDate))
        .concat(extractAllDatesSafeGas_(row[6], refDate))
        .concat(extractAllDatesSafeGas_(row[15], refDate))
        .concat(extractAllDatesSafeGas_(row[16], refDate));

      // 未来の日程が1つでもあれば絶対にクローズしない
      const hasFuture = schedDts.some(function(d) { return d.getTime() >= todayStart.getTime(); });
      if (hasFuture) continue;

      // 最新日付（予定日＋更新日＋登録日すべての中で最も新しい日）から30日以上経過している場合のみクローズ
      const allDts = schedDts.concat(metaDts);
      const latestDt = maxDt(allDts);
      if (!latestDt) continue;

      const elapsedDays = Math.floor((todayStart.getTime() - latestDt.getTime()) / 86400000);
      if (elapsedDays < daysThreshold) continue;

      const rowIdx = i + 2;
      const beforeSnapshot = buildAuditionSnapshot_(row);
      const reasonTag = '[自動クローズ: ' + elapsedDays + '日超過 (' + todayStr + ')]';

      let calClean = { deletedCount: 0, deletedTitles: [] };
      if (!dryRun) {
        const updatedNotes = appendUniqueNote_(notesText, reasonTag);
        sheet.getRange(rowIdx, 8).setValue('完了');
        sheet.getRange(rowIdx, 11).setValue('不合格');
        sheet.getRange(rowIdx, 12).setValue(updatedNotes);
        sheet.getRange(rowIdx, 14).setValue(todayStr);

        try {
          calClean = cleanupRejectedCalendarEvents_(talent, audName);
          totalCalCleaned += calClean.deletedCount || 0;
        } catch (calErr) {
          Logger.log('runAutoExpireOverdueAuditions_ calendar cleanup error: ' + calErr.message);
        }

        queueEntries.push({
          source: 'auto_expire',
          targetSheet: 'audition',
          externalId: 'auto_expire_' + String(row[0] || rowIdx) + '_' + todayStr,
          detectedAt: now.toISOString(),
          changeType: 'result',
          matchedAuditionId: String(row[0] || ''),
          talentName: talent,
          auditionName: audName,
          type: String(row[2] || 'オーディション'),
          genre: String(row[4] || ''),
          deadline: String(row[5] || ''),
          auditionDate: String(row[6] || ''),
          status: '完了',
          result: '不合格',
          nextAction: '最終日から' + elapsedDays + '日超過のため自動クローズ',
          notes: reasonTag,
          confidence: 0.95,
          summary: (talent ? (talent + ': ') : '') + elapsedDays + '日超過のため自動クローズ（1クリック復元可）',
          rawSnippet: '旧ステータス: ' + status + ' / 最終基準日: ' + Utilities.formatDate(latestDt, 'Asia/Tokyo', 'yyyy/MM/dd'),
          reviewStatus: 'applied',
          appliedAuditionId: String(row[0] || ''),
          processedAt: now.toISOString(),
          beforeSnapshot: JSON.stringify(beforeSnapshot),
          calendarDeletedMeta: JSON.stringify(calClean)
        });
      }

      closedItems.push({
        id: String(row[0] || ''),
        rowIndex: rowIdx,
        talentName: talent,
        auditionName: audName,
        previousStatus: status,
        elapsedDays: elapsedDays,
        latestDate: Utilities.formatDate(latestDt, 'Asia/Tokyo', 'yyyy/MM/dd'),
        calendarCleaned: calClean.deletedCount || 0
      });
    }

    if (!dryRun && queueSheet && queueEntries.length > 0) {
      appendSyncQueueBatch_(queueSheet, queueEntries);
    }

    if (!dryRun) {
      const props = PropertiesService.getScriptProperties();
      props.setProperty('LAST_EXPIRE_AT', now.toISOString());
      props.setProperty('LAST_EXPIRE_COUNT', String(closedItems.length));
    }

    return {
      success: true,
      dryRun: dryRun,
      days: daysThreshold,
      closedCount: closedItems.length,
      updated: closedItems.length,
      calendarCleaned: totalCalCleaned,
      items: closedItems
    };
  } finally {
    if (lock) lock.releaseLock();
  }
}

// ============================================================
// 3. Gmail下書きスキャン（応募準備の自動検知）
// ============================================================
function syncGmailDrafts_(ss, audSheet, cachedAudValues, queueSheet, processedExternalIds, autoApplyMode) {
  let draftsScanned = 0;
  let autoApplied = 0;
  let pendingAdded = 0;
  const entriesToWrite = [];

  if (typeof GmailApp === 'undefined' || typeof GmailApp.getDrafts !== 'function') {
    return { draftsScanned: 0, autoApplied: 0, pendingAdded: 0 };
  }

  const drafts = GmailApp.getDrafts().slice(0, 15);
  for (let i = 0; i < drafts.length; i++) {
    const draft = drafts[i];
    const draftId = String(draft.getId());
    const extId = 'draft_' + draftId;
    if (processedExternalIds[extId]) continue;

    const msg = draft.getMessage();
    const subject = String(msg.getSubject() || '');
    const toAddr = typeof msg.getTo === 'function' ? String(msg.getTo() || '') : '';
    const ccAddr = typeof msg.getCc === 'function' ? String(msg.getCc() || '') : '';
    const rawBody = stripEmailSignatureAndQuotes_(String(msg.getPlainBody() || '').substring(0, 2500));

    if (!subject && !rawBody) continue;
    if (/(請求書|領収書|見積書|契約書|入金|振込|メルマガ|年末年始|挨拶)/.test(subject)) continue;

    draftsScanned++;
    const combined = subject + '\n' + rawBody;
    const isAuditionDraft = /(?:オーディション|応募|ご提案|エントリー|ご出演のご相談|出演候補|キャスト)/.test(combined);
    if (!isAuditionDraft) continue;

    const contactEmails = extractEmailsFromText_(toAddr + ' ' + ccAddr);
    const talents = detectTalentsInText_(combined);
    const talentName = talents[0] || '';
    const audName = cleanAuditionNameFromSubjectOrBody_(subject, rawBody);

    const matched = findMatchingAuditionRow_(audSheet, {
      talentName: talentName,
      auditionName: audName,
      contactEmails: contactEmails
    }, cachedAudValues);

    // すでに書類結果待ち以降（送信済/結果待ち/完了/受注）なら下書きの古い残骸なのでスキップ
    if (matched) {
      const curSt = String(matched.rowValues[7] || '').trim();
      if (['書類結果待ち', '2次以降AD', '結果待ち', '受注', '完了'].indexOf(curSt) !== -1) {
        continue;
      }
      if (curSt === '応募準備') continue;
    } else if (!talentName) {
      continue;
    }

    processedExternalIds[extId] = true;
    const msgDate = msg.getDate() ? msg.getDate().toISOString() : new Date().toISOString();
    const summaryText = (talentName ? (talentName + ': ') : '') + 'Gmail下書きから応募準備を自動検知';

    const entry = {
      source: 'gmail_draft',
      targetSheet: 'audition',
      externalId: extId,
      detectedAt: msgDate,
      changeType: matched ? 'update' : 'create',
      matchedAuditionId: matched ? String(matched.id) : null,
      talentName: matched ? String(matched.rowValues[1] || talentName) : talentName,
      auditionName: matched ? String(matched.rowValues[3] || audName) : audName,
      type: /(?:ご相談|オファー)/.test(combined) ? 'オファー' : 'オーディション',
      genre: detectGenreFromText_(combined),
      deadline: extractDeadlineFromText_(combined),
      auditionDate: '',
      status: '応募準備',
      result: '未定',
      nextAction: 'Gmail応募下書き作成済 → 確認後送信',
      notes: '[自動:Gmail下書き] 宛先: ' + toAddr + ' / 件名: ' + subject,
      confidence: matched ? 0.9 : 0.8,
      summary: summaryText,
      rawSnippet: rawBody.replace(/\s+/g, ' ').substring(0, 260),
      emailSubject: subject,
      fromAddr: toAddr,
      reviewStatus: 'pending',
      beforeSnapshot: ''
    };

    if (autoApplyMode === 'smart' && matched) {
      const beforeSnap = buildAuditionSnapshot_(matched.rowValues);
      const upRes = upsertAuditionRecord_({
        id: matched.id,
        status: '応募準備',
        nextAction: entry.nextAction,
        notes: appendUniqueNote_(matched.rowValues[11], entry.notes)
      }, { skipLock: true, skipCalendar: true });
      entry.reviewStatus = 'applied';
      entry.appliedAuditionId = String(upRes.id);
      entry.processedAt = new Date().toISOString();
      entry.beforeSnapshot = JSON.stringify(beforeSnap);
      autoApplied++;
    } else {
      pendingAdded++;
    }
    entriesToWrite.push(entry);
  }

  if (entriesToWrite.length > 0) {
    appendSyncQueueBatch_(queueSheet, entriesToWrite);
  }
  return { draftsScanned: draftsScanned, autoApplied: autoApplied, pendingAdded: pendingAdded };
}

// ============================================================
// 4. Gmail営業アウトリーチ/返信スキャン（営業アタック自動蓄積）
// ============================================================
function guessCompanyFromEmail_(fromOrToStr, bodyText, emailAddr) {
  const body = String(bodyText || '').substring(0, 400);
  // 1. 前置「株式会社○○ / 合同会社○○」を最優先抽出（挨拶文の誤連結を防止）
  const mPrefix = body.match(/((?:株式会社|合同会社|有限会社)[\s　]?[^\s　\n\r。、！!（(【】様さまさん]{2,20})/);
  if (mPrefix && mPrefix[1].indexOf('GATE') === -1) return mPrefix[1].trim();

  // 2. 後置「○○株式会社」（句読点・挨拶語を含まない社名語のみ）
  const mSuffix = body.match(/([A-Za-z0-9ァ-ヶー一-龠]{2,16}(?:株式会社|合同会社|有限会社))/);
  if (mSuffix && mSuffix[1].indexOf('GATE') === -1 && !/(?:お世話|本年|いつも|挨拶|新年|弊社|貴社)/.test(mSuffix[1])) {
    return mSuffix[1].trim();
  }

  // 3. From/To表示名から抽出
  const disp = String(fromOrToStr || '').replace(/<[^>]+>/g, '').replace(/["']/g, '').trim();
  if (disp && disp.indexOf('GATE') === -1 && disp.indexOf('十河') === -1 && disp.length >= 2) {
    return disp.substring(0, 40);
  }

  // 4. 非汎用ドメイン名からフォールバック
  const doms = getNonGenericDomains_([emailAddr]);
  if (doms.length > 0) {
    return doms[0].split('.')[0];
  }
  return '';
}

function guessContactNameFromEmail_(fromOrToStr, bodyText) {
  const body = String(bodyText || '').substring(0, 200);
  const mGreet = body.match(/([^\s　\n\r]{2,10})(?:さま|様)\s*(?:\r?\n|お世話)/);
  if (mGreet && mGreet[1].indexOf('十河') === -1 && mGreet[1].indexOf('担当') === -1 && mGreet[1].indexOf('GATE') === -1) {
    return mGreet[1].trim();
  }
  const disp = String(fromOrToStr || '').replace(/<[^>]+>/g, '').replace(/["']/g, '').trim();
  if (disp && disp.indexOf('GATE') === -1 && disp.indexOf('十河') === -1) {
    return disp.substring(0, 25);
  }
  return '';
}

function syncGmailSales_(ss, queueSheet, processedExternalIds, options) {
  const opts = options || {};
  const startedMs = opts.startedMs || Date.now();
  const maxDurationMs = opts.maxDurationMs || 18000;
  const days = Math.min(Math.max(Number(opts.days) || 7, 1), 60);
  const autoApplyMode = opts.autoApplyMode || 'smart';

  let salesScanned = 0;
  let autoApplied = 0;
  let pendingAdded = 0;
  const entriesToWrite = [];

  if (typeof GmailApp === 'undefined') {
    return { salesScanned: 0, autoApplied: 0, pendingAdded: 0 };
  }

  const salesSheet = ss.getSheetByName(ZT_SALES_SHEET);
  if (!salesSheet) return { salesScanned: 0, autoApplied: 0, pendingAdded: 0 };

  let myEmail = '';
  try { myEmail = String(Session.getActiveUser().getEmail() || '').toLowerCase(); } catch (e) {}

  const query = 'newer_than:' + days + 'd -category:promotions -category:social -label:08メルマガ ' +
    '(プロフィール OR ご紹介 OR お打ち合わせ OR ご挨拶 OR 売り込み OR 1nzC8dsi OR ご出演のご相談 OR キャスティング)';

  const threads = GmailApp.search(query, 0, Number(opts.maxThreads) || 12);
  const cutoffDate = new Date(Date.now() - (days + 1) * 86400000);

  for (let t = 0; t < threads.length; t++) {
    if (Date.now() - startedMs > maxDurationMs) break;
    const msgs = threads[t].getMessages();
    const latest = msgs[msgs.length - 1];
    if (!latest) continue;
    const msgDate = latest.getDate();
    if (msgDate && msgDate < cutoffDate) continue;

    const msgId = String(latest.getId());
    const extId = 'sales_gmail_' + msgId;
    if (processedExternalIds[extId]) continue;

    const subject = String(latest.getSubject() || '');
    const fromAddr = String(latest.getFrom() || '');
    const toAddr = typeof latest.getTo === 'function' ? String(latest.getTo() || '') : '';
    const rawBody = stripEmailSignatureAndQuotes_(String(latest.getPlainBody() || '').substring(0, 2500));

    if (isNoiseEmail_(subject, fromAddr, rawBody)) continue;
    if (/(請求書|領収書|振込|覚書|契約書|サーバー|バックアップ|一斉送信にて失礼|新年のご挨拶|謹賀新年|あけましておめでとう|年賀)/.test(subject + ' ' + rawBody.substring(0, 200))) continue;

    // 社外メールアドレスを抽出（GATE社内・noreply・Resendは除外）
    const allEmails = extractEmailsFromText_(fromAddr + ' ' + toAddr).filter(function(em) {
      return em.indexOf('@gate-agency.com') === -1 &&
        em.indexOf('onboarding@resend.dev') === -1 &&
        em.indexOf('noreply@') === -1 &&
        em.indexOf('no-reply@') === -1;
    });
    if (allEmails.length === 0) continue;

    salesScanned++;
    const externalEmail = allEmails[0];
    const isSent = myEmail ? fromAddr.toLowerCase().indexOf(myEmail) !== -1 : false;
    const counterpartHeader = isSent ? toAddr : fromAddr;
    const companyName = guessCompanyFromEmail_(counterpartHeader, rawBody, externalEmail);
    const contactName = guessContactNameFromEmail_(counterpartHeader, rawBody);
    if (!companyName && !contactName) continue;

    const talents = detectTalentsInText_(subject + '\n' + rawBody);
    const dateStr = msgDate ? Utilities.formatDate(msgDate, 'Asia/Tokyo', 'yyyy/MM/dd') : Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd');
    const isMeetingMention = /(?:お打ち合わせ|面談|ご挨拶|お時間いただき|Zoom|MTG)/.test(subject + ' ' + rawBody);
    const targetStatus = (msgs.length >= 2 && isMeetingMention) ? '面談済' : 'コンタクト中';
    const noteLine = '[自動:Gmail] ' + dateStr + ' ' + (isSent ? '送信' : '受信') + ': ' + subject.substring(0, 60);

    processedExternalIds[extId] = true;

    const salesPayload = {
      companyName: companyName || contactName,
      companyType: /キャスティング|casting/i.test(companyName + ' ' + externalEmail) ? 'キャスティング会社' : '制作会社',
      contactName: contactName,
      contactInfo: externalEmail,
      lastApproachDate: dateStr,
      approachMethod: 'メール',
      status: targetStatus,
      talentName: talents.join(', '),
      notes: noteLine,
      tags: '自動:Gmail',
      contactEmails: [externalEmail]
    };

    const entry = {
      source: 'gmail',
      targetSheet: 'sales_attack',
      companyName: salesPayload.companyName,
      externalId: extId,
      detectedAt: msgDate ? msgDate.toISOString() : new Date().toISOString(),
      changeType: 'update',
      talentName: salesPayload.talentName,
      auditionName: salesPayload.companyName + (contactName ? ('（' + contactName + '）') : ''),
      type: '営業',
      genre: salesPayload.companyType,
      status: targetStatus,
      result: '',
      nextAction: isSent ? '返信待ち・フォロー確認' : '先方返信あり・対応確認',
      notes: noteLine,
      confidence: 0.86,
      summary: '営業メール(' + (isSent ? '送信' : '受信') + ')を営業アタックへ自動反映',
      rawSnippet: rawBody.replace(/\s+/g, ' ').substring(0, 220),
      emailSubject: subject,
      fromAddr: counterpartHeader,
      reviewStatus: 'pending',
      beforeSnapshot: ''
    };

    if (autoApplyMode === 'smart') {
      const upRes = upsertSalesAttackRecord_(salesPayload, { skipLock: true, autoIngest: true });
      if (upRes.success) {
        entry.changeType = upRes.updated ? 'update' : 'create';
        entry.matchedAuditionId = String(upRes.id);
        entry.appliedAuditionId = String(upRes.id);
        entry.companyName = upRes.companyName || salesPayload.companyName;
        entry.reviewStatus = 'applied';
        entry.processedAt = new Date().toISOString();
        entry.beforeSnapshot = upRes.beforeSnapshot ? JSON.stringify(upRes.beforeSnapshot) : '';
        autoApplied++;
      }
    } else {
      pendingAdded++;
    }
    entriesToWrite.push(entry);
  }

  if (entriesToWrite.length > 0) {
    appendSyncQueueBatch_(queueSheet, entriesToWrite);
  }
  return { salesScanned: salesScanned, autoApplied: autoApplied, pendingAdded: pendingAdded };
}

// ============================================================
// 5. Googleカレンダー自動収集（primary→営業アタック / タレント個別→確定AD・撮影）
// ============================================================
function isInternalOrNoiseCalendarEvent_(title) {
  const s = String(title || '').trim();
  if (!s) return true;
  if (/^(?:定例|全体会議|社内|メルマガ|休み|有給|移動|ランチ|美容|病院|歯医者|昼食|夕食|作業|タスク|忘年会|新年会)/.test(s)) return true;
  if (/(?:【放送】|【落選|【仮】|【締切】|生放送出演|ラジオ出演|ロケ\s*#|クラス見学|レッスン|ワークショップ|契約書修正|サーバー移管|バックアップ作業|更新タスク|差戻し|資料準備|覚書)/.test(s)) return true;
  return false;
}

function parseCalendarSalesTitle_(title) {
  const stripped = String(title || '')
    .replace(/^【?社外】?[\s　]*/g, '')
    .replace(/（[^）]*）|\([^)]*\)/g, ' ')
    .replace(/(?:ご挨拶|お打ち合わせ|打ち合わせ|打合せ|面談|商談|顔合わせ|ミーティング|キャスティング|オンライン|MTG|Zoom)/ig, ' ')
    .trim();

  const rawTokens = stripped.split(/[\s　・\/：:|｜]+/).filter(Boolean);
  const companyTokens = [];
  const contactTokens = [];

  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i];
    if (/(?:さま|さん|様|氏)$/.test(tok)) {
      const bare = tok.replace(/(?:さま|さん|様|氏)$/, '').trim();
      if (bare) contactTokens.push(bare);
    } else {
      companyTokens.push(tok);
    }
  }

  const companyName = companyTokens.join(' ').trim() || contactTokens.join(' ').trim() || stripped;
  const contactName = contactTokens.join(' ').trim();
  const allTokens = companyTokens.concat(contactTokens).filter(function(t) { return t && t.length >= 2; });
  return {
    companyName: companyName,
    contactName: contactName,
    allTokens: allTokens
  };
}

function syncCalendarActivities_(ss, audSheet, cachedAudValues, queueSheet, processedExternalIds, options) {
  const opts = options || {};
  const days = Math.min(Math.max(Number(opts.days) || 7, 1), 60);
  const autoApplyMode = opts.autoApplyMode || 'smart';
  const now = new Date();
  const start = new Date(now.getTime() - days * 86400000);
  const end = new Date(now.getTime() + 30 * 86400000);

  let calendarSynced = 0;
  let salesFromCal = 0;
  let audFromCal = 0;
  let autoApplied = 0;
  let pendingAdded = 0;
  const entriesToWrite = [];

  if (typeof CalendarApp === 'undefined') {
    return { calendarSynced: 0, salesFromCal: 0, audFromCal: 0, autoApplied: 0, pendingAdded: 0 };
  }

  // A. primaryカレンダーの社外商談・ご挨拶 → 営業アタック
  try {
    const primaryCal = CalendarApp.getDefaultCalendar();
    if (primaryCal) {
      const pEvents = primaryCal.getEvents(start, end);
      const salesSheet = ss.getSheetByName(ZT_SALES_SHEET);
      const cachedSalesValues = (salesSheet && salesSheet.getLastRow() > 1)
        ? salesSheet.getRange(2, 1, salesSheet.getLastRow() - 1, Math.min(Math.max(salesSheet.getLastColumn(), ZT_SALES_COLS), ZT_SALES_COLS)).getValues()
        : [];

      for (let i = 0; i < pEvents.length; i++) {
        const ev = pEvents[i];
        const title = String(ev.getTitle() || '').trim();
        if (isInternalOrNoiseCalendarEvent_(title)) continue;

        const evId = String(ev.getId());
        const extId = 'cal_sales_' + evId;
        if (processedExternalIds[extId]) continue;

        const isExternalMeeting = /^(?:【?社外】?)/.test(title) || /(?:ご挨拶|面談|商談|打合せ|打ち合わせ|キャスティング)/.test(title);
        const parsedTitle = parseCalendarSalesTitle_(title);
        const attendeeEmails = (typeof ev.getGuestList === 'function')
          ? ev.getGuestList().map(function(g) { return String(g.getEmail() || '').toLowerCase(); }).filter(function(em) { return em && em.indexOf('@gate-agency.com') === -1 && em.indexOf('resource.calendar.google.com') === -1; })
          : [];

        // 社外予定であっても必ず既存の営業アタック行を照合し、重複作成を防止する
        let existingMatch = null;
        if (cachedSalesValues.length > 0) {
          existingMatch = findMatchingSalesRow_(salesSheet, {
            companyName: parsedTitle.companyName,
            contactName: parsedTitle.contactName,
            contactEmails: attendeeEmails
          }, cachedSalesValues);
          if (!existingMatch && parsedTitle.allTokens.length > 1) {
            for (let tk = 0; tk < parsedTitle.allTokens.length; tk++) {
              existingMatch = findMatchingSalesRow_(salesSheet, {
                companyName: parsedTitle.allTokens[tk],
                contactName: parsedTitle.allTokens[tk]
              }, cachedSalesValues);
              if (existingMatch) break;
            }
          }
        }
        if (!isExternalMeeting && !existingMatch) continue;

        processedExternalIds[extId] = true;
        calendarSynced++;
        salesFromCal++;

        const cleanTitle = parsedTitle.companyName;
        const talents = detectTalentsInText_(title + ' ' + String(ev.getDescription() || ''));
        const evDateStr = Utilities.formatDate(ev.getStartTime(), 'Asia/Tokyo', 'yyyy/MM/dd');
        const isPast = ev.getEndTime().getTime() < now.getTime();
        const isOnline = /(?:zoom|meet\.google|teams|オンライン)/i.test(title + ' ' + String(ev.getLocation() || '') + ' ' + String(ev.getDescription() || ''));
        const targetStatus = isPast ? '面談済' : 'コンタクト中';
        const noteLine = '[自動:Calendar] ' + evDateStr + ' ' + title;

        const salesPayload = {
          id: existingMatch ? existingMatch.id : '',
          companyName: existingMatch ? String(existingMatch.rowValues[1] || cleanTitle) : cleanTitle,
          contactName: existingMatch ? String(existingMatch.rowValues[3] || parsedTitle.contactName) : parsedTitle.contactName,
          contactInfo: attendeeEmails.join(', '),
          contactEmails: attendeeEmails,
          lastApproachDate: isPast ? evDateStr : '',
          nextApproachDate: isPast ? '' : evDateStr,
          nextApproachAction: isPast ? '' : title,
          approachMethod: isOnline ? 'オンライン' : '対面',
          status: targetStatus,
          talentName: talents.join(', '),
          notes: noteLine,
          tags: '自動:Calendar'
        };

        const entry = {
          source: 'calendar',
          targetSheet: 'sales_attack',
          companyName: salesPayload.companyName,
          externalId: extId,
          detectedAt: ev.getStartTime().toISOString(),
          changeType: existingMatch ? 'update' : 'create',
          talentName: salesPayload.talentName,
          auditionName: title,
          type: '営業',
          status: targetStatus,
          nextAction: isPast ? '面談済・フォロー検討' : ('予定: ' + evDateStr + ' ' + title),
          notes: noteLine,
          confidence: 0.88,
          summary: 'カレンダー社外予定(' + evDateStr + ')を営業アタックへ自動反映',
          rawSnippet: title,
          reviewStatus: 'pending',
          beforeSnapshot: ''
        };

        if (autoApplyMode === 'smart') {
          const upRes = upsertSalesAttackRecord_(salesPayload, { skipLock: true, autoIngest: true });
          if (upRes.success) {
            entry.matchedAuditionId = String(upRes.id);
            entry.appliedAuditionId = String(upRes.id);
            entry.companyName = upRes.companyName || salesPayload.companyName;
            entry.reviewStatus = 'applied';
            entry.processedAt = new Date().toISOString();
            entry.beforeSnapshot = upRes.beforeSnapshot ? JSON.stringify(upRes.beforeSnapshot) : '';
            if (upRes.created) {
              cachedSalesValues.push([upRes.id, entry.companyName, '', salesPayload.contactName, salesPayload.contactInfo, '', '', '', '', upRes.status, salesPayload.talentName, '', noteLine, '', '', '']);
            }
            autoApplied++;
          }
        } else {
          pendingAdded++;
        }
        entriesToWrite.push(entry);
      }
    }
  } catch (err) {
    Logger.log('syncCalendarActivities_ primary error: ' + err.message);
  }

  // B. タレント個別カレンダーの確定AD/撮影イベント → オーディション自動更新（【仮】は除外・再登録禁止）
  try {
    const calMap = typeof getTalentCalendars === 'function' ? getTalentCalendars() : AUTO_SYNC_CALENDAR_FALLBACK;
    for (const talentName in calMap) {
      const calId = calMap[talentName];
      if (!calId || calId === 'primary') continue;
      let cal = null;
      try { cal = CalendarApp.getCalendarById(calId); } catch (e) { continue; }
      if (!cal) continue;

      const tEvents = cal.getEvents(start, end);
      for (let j = 0; j < tEvents.length; j++) {
        const ev = tEvents[j];
        const title = String(ev.getTitle() || '').trim();
        if (isInternalOrNoiseCalendarEvent_(title)) continue;

        const isConfirmedShoot = /(?:【確定】|^撮影[:：]|撮影$|撮影（|本番)/.test(title);
        const isConfirmedAd = /(?:^AD[:：]|オーディション)/.test(title);
        if (!isConfirmedShoot && !isConfirmedAd) continue;

        const evId = String(ev.getId());
        const extId = 'cal_aud_' + talentName + '_' + evId;
        if (processedExternalIds[extId]) continue;

        const cleanName = title
          .replace(/^【確定】\s*/g, '')
          .replace(/^(?:撮影|AD)[:：]\s*/g, '')
          .replace(/（[^）]*）|\([^)]*\)/g, '')
          .trim();
        if (cleanName.length < 3) continue;

        const matched = findMatchingAuditionRow_(audSheet, {
          talentName: talentName,
          auditionName: cleanName
        }, cachedAudValues);
        // 既存案件にマッチしない単発予定（レギュラー番組ロケ等）で【確定】でないものはスキップ
        if (!matched && title.indexOf('【確定】') === -1) continue;

        // すでに完了・受注済みなら重複更新しない
        if (matched) {
          const curSt = String(matched.rowValues[7] || '').trim();
          if (curSt === '完了' || curSt === '受注') continue;
          if (!isConfirmedShoot && (curSt === '2次以降AD' || curSt === '結果待ち')) continue;
        }

        processedExternalIds[extId] = true;
        calendarSynced++;
        audFromCal++;

        const evDateStr = Utilities.formatDate(ev.getStartTime(), 'Asia/Tokyo', 'yyyy/MM/dd');
        const nextStatus = isConfirmedShoot ? '受注' : '2次以降AD';
        const nextResult = isConfirmedShoot ? '合格' : '未定';
        const noteLine = '[自動:Calendar] ' + evDateStr + ' ' + title;

        const entry = {
          source: 'calendar',
          targetSheet: 'audition',
          externalId: extId,
          detectedAt: ev.getStartTime().toISOString(),
          changeType: matched ? (isConfirmedShoot ? 'result' : 'update') : 'create',
          matchedAuditionId: matched ? String(matched.id) : null,
          talentName: talentName,
          auditionName: matched ? String(matched.rowValues[3] || cleanName) : cleanName,
          type: isConfirmedShoot ? '撮影' : 'オーディション',
          genre: detectGenreFromText_(title),
          auditionDate: evDateStr,
          status: nextStatus,
          result: nextResult,
          nextAction: isConfirmedShoot ? ('撮影確定（' + evDateStr + '）') : ('対面AD予定（' + evDateStr + '）'),
          notes: noteLine,
          confidence: 0.9,
          summary: talentName + ': カレンダー確定予定(' + evDateStr + ')からステータス自動更新',
          rawSnippet: title,
          reviewStatus: 'pending',
          beforeSnapshot: ''
        };

        if (autoApplyMode === 'smart' && matched) {
          const beforeSnap = buildAuditionSnapshot_(matched.rowValues);
          const upRes = upsertAuditionRecord_({
            id: matched.id,
            status: nextStatus,
            result: nextResult,
            auditionDate: matched.rowValues[6] || evDateStr,
            nextAction: entry.nextAction,
            notes: appendUniqueNote_(matched.rowValues[11], noteLine)
          }, { skipLock: true, skipCalendar: true });
          entry.reviewStatus = 'applied';
          entry.appliedAuditionId = String(upRes.id);
          entry.processedAt = new Date().toISOString();
          entry.beforeSnapshot = JSON.stringify(beforeSnap);
          autoApplied++;
        } else {
          pendingAdded++;
        }
        entriesToWrite.push(entry);
      }
    }
  } catch (err) {
    Logger.log('syncCalendarActivities_ talent error: ' + err.message);
  }

  if (entriesToWrite.length > 0) {
    appendSyncQueueBatch_(queueSheet, entriesToWrite);
  }
  return {
    calendarSynced: calendarSynced,
    salesFromCal: salesFromCal,
    audFromCal: audFromCal,
    autoApplied: autoApplied,
    pendingAdded: pendingAdded
  };
}

// ============================================================
// 6. agent-async-hub (muse / grok-bot) ad-event-json 取込 & GitHubポーラー
// ============================================================
function containsSecretPattern_(text) {
  const s = String(text || '');
  return /(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z\-_]{30,}|sk-[A-Za-z0-9]{20,}|xoxb-[0-9A-Za-z\-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/.test(s);
}

function extractAdEventsFromMarkdownGas_(markdownText, meta) {
  const events = [];
  const errors = [];
  const s = String(markdownText || '');
  if (!s) return { events: events, errors: errors };

  const re = /```ad-event-json\s*\r?\n([\s\S]*?)```/g;
  let m;
  let idx = 0;
  while ((m = re.exec(s)) !== null) {
    idx++;
    const rawJson = m[1].trim();
    if (containsSecretPattern_(rawJson)) {
      errors.push({ block: idx, error: 'secret_detected' });
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch (e) {
      errors.push({ block: idx, error: 'invalid_json' });
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push({ block: idx, error: 'invalid_object' });
      continue;
    }
    if (parsed.event_type !== 'ad_event' && parsed.event_type !== 'sales_event') {
      errors.push({ block: idx, error: 'invalid_event_type' });
      continue;
    }
    if (parsed.event_type === 'ad_event') {
      if (!parsed.audition_name || String(parsed.audition_name).trim() === '') {
        errors.push({ block: idx, error: 'missing_audition_name' });
        continue;
      }
      if (ZT_VALID_AD_STAGES.indexOf(parsed.action_stage) === -1) {
        errors.push({ block: idx, error: 'invalid_action_stage' });
        continue;
      }
    }
    events.push(Object.assign({}, parsed, { _meta: meta || {} }));
  }
  return { events: events, errors: errors };
}

function mapAdStageToStatus_(stage, explicitStatus) {
  if (explicitStatus && String(explicitStatus).trim() !== '' && String(explicitStatus).toLowerCase() !== 'unset') {
    return String(explicitStatus).trim();
  }
  if (stage === 'drafted') return '応募準備';
  if (stage === 'submitted_by_human') return '書類結果待ち';
  if (stage === 'status_updated') return '結果待ち';
  return '情報収集';
}

/**
 * POST mode='agent_event' ハンドラ（Webhook / ローカルスクリプト / GitHubポーラー共通）
 */
function ingestAgentEvent_(data, options) {
  const opts = options || {};
  const lock = opts.skipLock ? null : LockService.getScriptLock();
  if (lock) lock.waitLock(10000);

  try {
    let rawEvents = [];
    const baseMeta = {
      agent: String((data && data.agent) || 'agent_hub').trim(),
      dedupe_key: String((data && data.dedupe_key) || '').trim(),
      source: String((data && data.source) || 'agent_hub').trim(),
      created_at: String((data && data.created_at) || new Date().toISOString())
    };

    if (data && data.markdown) {
      const extracted = extractAdEventsFromMarkdownGas_(data.markdown, baseMeta);
      if (extracted.errors.length > 0 && extracted.events.length === 0) {
        return { success: false, error: extracted.errors[0].error, errors: extracted.errors };
      }
      rawEvents = extracted.events;
    } else if (data && data.event && typeof data.event === 'object') {
      if (containsSecretPattern_(JSON.stringify(data.event))) {
        return { success: false, error: 'secret_detected' };
      }
      const evObj = data.event;
      if (evObj.event_type !== 'ad_event' && evObj.event_type !== 'sales_event') {
        return { success: false, error: 'invalid_event_type' };
      }
      if (evObj.event_type === 'ad_event' && (!evObj.audition_name || ZT_VALID_AD_STAGES.indexOf(evObj.action_stage) === -1)) {
        return { success: false, error: 'invalid ad_event schema' };
      }
      rawEvents = [Object.assign({}, evObj, { _meta: baseMeta })];
    } else {
      return { success: false, error: 'event or markdown is required' };
    }

    const ss = getTargetSpreadsheet_();
    const audSheet = ss.getSheetByName(SHEET_NAME);
    const queueSheet = getOrCreateSyncQueueSheet_();
    const existingRows = readSyncQueueRows_(queueSheet);
    const existingExtIds = {};
    existingRows.forEach(function(r) { if (r.externalId) existingExtIds[r.externalId] = true; });

    const autoApplyMode = String(PropertiesService.getScriptProperties().getProperty('AUTO_APPLY_MODE') || 'smart').trim();
    const results = [];

    for (let i = 0; i < rawEvents.length; i++) {
      const ev = rawEvents[i];
      const agentName = String((ev._meta && ev._meta.agent) || ev.agent || 'muse').trim();
      const baseKey = String(ev.dedupe_key || (ev._meta && ev._meta.dedupe_key) || (agentName + '_' + (ev.audition_name || ev.company_name || '') + '_' + (ev.talent || '') + '_' + (ev.action_stage || ''))).trim();
      const extId = 'agent_' + baseKey + (rawEvents.length > 1 ? ('#' + i) : '');

      if (existingExtIds[extId]) {
        results.push({ success: true, deduplicated: true, externalId: extId });
        continue;
      }
      existingExtIds[extId] = true;

      if (ev.event_type === 'sales_event') {
        const comp = String(ev.company_name || ev.companyName || '').trim();
        const noteTag = '[自動:Agent/' + agentName + '] ' + String(ev.memo || ev.notes || '').trim();
        const upRes = upsertSalesAttackRecord_({
          companyName: comp,
          companyType: ev.company_type || '制作会社',
          contactName: ev.contact_name || '',
          contactInfo: ev.contact_info || '',
          status: ev.status || '未アプローチ',
          talentName: ev.talent || '',
          notes: noteTag,
          tags: '自動:Agent'
        }, { skipLock: true, autoIngest: true });

        const saved = appendSyncQueueItem_(queueSheet, {
          source: 'agent_hub',
          targetSheet: 'sales_attack',
          companyName: comp,
          externalId: extId,
          detectedAt: baseMeta.created_at,
          changeType: upRes.updated ? 'update' : 'create',
          matchedAuditionId: String(upRes.id || ''),
          appliedAuditionId: String(upRes.id || ''),
          talentName: String(ev.talent || ''),
          auditionName: comp,
          type: '営業',
          status: upRes.status || '未アプローチ',
          notes: noteTag,
          confidence: 0.92,
          summary: '[' + agentName + '] 営業先を自動反映',
          rawSnippet: noteTag,
          reviewStatus: 'applied',
          processedAt: new Date().toISOString(),
          beforeSnapshot: upRes.beforeSnapshot ? JSON.stringify(upRes.beforeSnapshot) : ''
        });
        results.push({ success: true, targetSheet: 'sales_attack', salesId: upRes.id, inboxId: saved.id, updated: upRes.updated, created: upRes.created });
        continue;
      }

      // ad_event 処理
      const talentName = ev.talent && String(ev.talent).toLowerCase() !== 'unset' ? normalizeTalentName(ev.talent) : '';
      const audName = String(ev.audition_name || '').trim();
      const status = mapAdStageToStatus_(ev.action_stage, ev.status);
      const resultVal = (ev.result && String(ev.result).toLowerCase() !== 'unset') ? String(ev.result).trim() : '未定';
      const deadline = ev.deadline ? String(ev.deadline).replace(/-/g, '/') : '';
      const audDate = ev.audition_date ? String(ev.audition_date).replace(/-/g, '/') : '';
      const noteTag = '[自動:Agent/' + agentName + '] ' + String(ev.memo || '').trim();
      const fileUrl = String(ev.source_url || ev.doc_link || '').trim();

      const matched = audSheet ? findMatchingAuditionRow_(audSheet, {
        talentName: talentName,
        auditionName: audName
      }) : null;

      const shouldAutoApply = (autoApplyMode === 'smart') && (Boolean(talentName) || Boolean(matched));
      const queueItem = {
        source: 'agent_hub',
        targetSheet: 'audition',
        externalId: extId,
        detectedAt: baseMeta.created_at,
        changeType: matched ? (isRejectionResult_(resultVal) || resultVal === '合格' ? 'result' : 'update') : 'create',
        matchedAuditionId: matched ? String(matched.id) : null,
        talentName: talentName,
        auditionName: audName,
        type: ev.project_type || 'オーディション',
        genre: ev.genre || '',
        deadline: deadline,
        auditionDate: audDate,
        status: isRejectionResult_(resultVal) ? '完了' : status,
        result: resultVal,
        nextAction: String(ev.action || ''),
        notes: noteTag,
        confidence: 0.92,
        summary: '[' + agentName + '] ' + (talentName ? (talentName + ': ') : '') + ev.action_stage,
        rawSnippet: noteTag,
        reviewStatus: 'pending',
        beforeSnapshot: ''
      };

      if (shouldAutoApply) {
        const beforeSnap = matched ? buildAuditionSnapshot_(matched.rowValues) : null;
        const upRes = upsertAuditionRecord_({
          id: matched ? matched.id : '',
          talentName: talentName,
          auditionName: audName,
          type: queueItem.type,
          genre: queueItem.genre,
          deadline: deadline,
          auditionDate: audDate,
          status: queueItem.status,
          owner: ev.assignee || ev.owner || 'マネージャー',
          nextAction: queueItem.nextAction,
          result: resultVal,
          notes: matched ? appendUniqueNote_(matched.rowValues[11], noteTag) : noteTag,
          fileUrl: fileUrl,
          resultDate: ev.result_date ? String(ev.result_date).replace(/-/g, '/') : '',
          releaseDate: ev.release_date ? String(ev.release_date).replace(/-/g, '/') : ''
        }, { skipLock: true, syncCalendar: Boolean(audDate && talentName) });

        queueItem.reviewStatus = 'applied';
        queueItem.appliedAuditionId = String(upRes.id);
        queueItem.processedAt = new Date().toISOString();
        queueItem.beforeSnapshot = beforeSnap ? JSON.stringify(beforeSnap) : '';
        if (upRes.calendarResult && upRes.calendarCleaned > 0) {
          queueItem.calendarDeletedMeta = JSON.stringify(upRes.calendarResult);
        }
        const saved = appendSyncQueueItem_(queueSheet, queueItem);
        results.push({ success: true, auditionId: upRes.id, inboxId: saved.id, status: upRes.status, updated: upRes.updated, created: upRes.created });
      } else {
        const saved = appendSyncQueueItem_(queueSheet, queueItem);
        results.push({ success: true, queued: true, inboxId: saved.id, status: 'pending' });
      }
    }

    if (results.length === 1) return results[0];
    return { success: true, processed: results.length, results: results };
  } finally {
    if (lock) lock.releaseLock();
  }
}

/**
 * GitHub API ポーラー（ScriptProperties.GITHUB_TOKEN 設定時のみ稼働・未設定時は安全スキップ）
 */
function syncAgentHubInbox_(options) {
  const props = PropertiesService.getScriptProperties();
  const ghToken = props.getProperty('GITHUB_TOKEN');
  if (!ghToken) {
    return { configured: false, scanned: 0, synced: 0, autoApplied: 0, pendingAdded: 0 };
  }

  const repo = props.getProperty('AGENT_HUB_REPO') || ZT_DEFAULT_AGENT_HUB_REPO;
  const headers = {
    'Authorization': 'Bearer ' + ghToken,
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'GATE-Audition-Dashboard-GAS'
  };

  let scanned = 0;
  let synced = 0;
  let autoApplied = 0;
  let pendingAdded = 0;

  try {
    const idxUrl = 'https://api.github.com/repos/' + repo + '/contents/inbox/INDEX.jsonl';
    const idxRes = UrlFetchApp.fetch(idxUrl, { headers: headers, muteHttpExceptions: true });
    if (idxRes.getResponseCode() !== 200) {
      return { configured: true, scanned: 0, synced: 0, error: 'GitHub HTTP ' + idxRes.getResponseCode() };
    }
    const idxJson = JSON.parse(idxRes.getContentText());
    const rawIndex = Utilities.newBlob(Utilities.base64Decode(String(idxJson.content || '').replace(/\s+/g, ''))).getDataAsString('UTF-8');
    const lines = rawIndex.split(/\r?\n/).map(function(l) { return l.trim(); }).filter(Boolean);

    const queueSheet = getOrCreateSyncQueueSheet_();
    const existing = readSyncQueueRows_(queueSheet);
    const seen = {};
    existing.forEach(function(r) { if (r.externalId) seen[r.externalId] = true; });

    // 最新20件を検査
    const recentEntries = lines.slice(-20);
    for (let i = 0; i < recentEntries.length; i++) {
      let entry;
      try { entry = JSON.parse(recentEntries[i]); } catch (e) { continue; }
      if (!entry || !entry.file || !entry.agent) continue;
      const dedupeKey = String(entry.dedupe_key || entry.src_id || entry.file);
      if (seen['agent_' + dedupeKey] || seen['agent_' + dedupeKey + '#0']) continue;

      scanned++;
      const mdUrl = 'https://api.github.com/repos/' + repo + '/contents/inbox/' + encodeURIComponent(entry.agent) + '/' + encodeURIComponent(entry.file);
      const mdRes = UrlFetchApp.fetch(mdUrl, { headers: headers, muteHttpExceptions: true });
      if (mdRes.getResponseCode() !== 200) continue;

      const mdJson = JSON.parse(mdRes.getContentText());
      const mdText = Utilities.newBlob(Utilities.base64Decode(String(mdJson.content || '').replace(/\s+/g, ''))).getDataAsString('UTF-8');
      if (mdText.indexOf('```ad-event-json') === -1) continue;

      const res = ingestAgentEvent_({
        markdown: mdText,
        agent: entry.agent,
        dedupe_key: dedupeKey,
        created_at: entry.created_at
      }, { skipLock: true });

      if (res && res.success && !res.deduplicated) {
        synced++;
        if (res.queued) pendingAdded++;
        else autoApplied++;
      }
    }

    props.setProperty('LAST_AGENT_HUB_AT', new Date().toISOString());
    return { configured: true, scanned: scanned, synced: synced, autoApplied: autoApplied, pendingAdded: pendingAdded };
  } catch (err) {
    Logger.log('syncAgentHubInbox_ error: ' + err.message);
    return { configured: true, scanned: scanned, synced: synced, error: err.message };
  }
}

// ============================================================
// 7. 1クリック Undo / Revert ロールバックエンジン
// ============================================================
function revertInboxQueueItem_(queueSheet, item) {
  const nowIso = new Date().toISOString();
  const ss = getTargetSpreadsheet_();
  let beforeSnap = null;
  if (item.beforeSnapshot) {
    try {
      beforeSnap = typeof item.beforeSnapshot === 'string' ? JSON.parse(item.beforeSnapshot) : item.beforeSnapshot;
    } catch (e) {
      beforeSnap = null;
    }
  }

  let calendarRestoreWarning = '';
  if (item.calendarDeletedMeta) {
    try {
      const calMeta = typeof item.calendarDeletedMeta === 'string' ? JSON.parse(item.calendarDeletedMeta) : item.calendarDeletedMeta;
      if (calMeta && calMeta.deletedCount > 0) {
        calendarRestoreWarning = '自動削除されたカレンダー仮予定(' + calMeta.deletedCount + '件)は必要に応じて再登録してください';
      }
    } catch (e) {}
  }

  // A. 営業アタックのロールバック
  if (item.targetSheet === 'sales_attack') {
    const salesSheet = ss.getSheetByName(ZT_SALES_SHEET);
    if (!salesSheet) return { success: false, error: '営業アタックシートが見つかりません' };
    const targetId = item.appliedAuditionId || item.matchedAuditionId;
    const match = findMatchingSalesRow_(salesSheet, { id: targetId, companyName: item.companyName });
    if (!match) return { success: false, error: '復元対象の営業アタック行が見つかりません' };

    if (beforeSnap) {
      const restored = [
        beforeSnap.id,
        beforeSnap.companyName,
        beforeSnap.companyType,
        beforeSnap.contactName,
        beforeSnap.contactInfo,
        beforeSnap.lastApproachDate,
        beforeSnap.approachMethod,
        beforeSnap.nextApproachDate,
        beforeSnap.nextApproachAction,
        beforeSnap.status,
        beforeSnap.talentName,
        beforeSnap.rating,
        beforeSnap.notes,
        beforeSnap.regDate,
        Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd'),
        beforeSnap.tags || ''
      ];
      salesSheet.getRange(match.rowIndex, 1, 1, ZT_SALES_COLS).setValues([restored]);
      queueSheet.getRange(item.rowIndex, 22).setValue('reverted');
      queueSheet.getRange(item.rowIndex, 24).setValue(nowIso);
      return {
        success: true,
        inboxId: item.id,
        decision: 'revert',
        reverted: true,
        targetSheet: 'sales_attack',
        restoredId: String(beforeSnap.id),
        restoredStatus: beforeSnap.status
      };
    }

    // 新規自動作成行: 手動編集の形跡がなければ行削除、編集済みなら休眠へ安全退避
    const curNotes = String(match.rowValues[12] || '');
    if (curNotes.indexOf('[自動:') === 0 && curNotes.indexOf('\n') === -1) {
      salesSheet.deleteRow(match.rowIndex);
    } else {
      salesSheet.getRange(match.rowIndex, 10).setValue('休眠');
    }
    queueSheet.getRange(item.rowIndex, 22).setValue('reverted');
    queueSheet.getRange(item.rowIndex, 24).setValue(nowIso);
    return {
      success: true,
      inboxId: item.id,
      decision: 'revert',
      reverted: true,
      targetSheet: 'sales_attack',
      restoredId: String(targetId || ''),
      deletedCreatedRow: curNotes.indexOf('[自動:') === 0 && curNotes.indexOf('\n') === -1
    };
  }

  // B. オーディションのロールバック（auto_expire 復元時は [自動クローズ除外] を永続付与）
  const audSheet = ss.getSheetByName(SHEET_NAME);
  if (!audSheet) return { success: false, error: 'オーディションシートが見つかりません' };
  const targetAudId = item.appliedAuditionId || item.matchedAuditionId;
  const audMatch = findMatchingAuditionRow_(audSheet, {
    id: targetAudId,
    talentName: item.talentName,
    auditionName: item.auditionName
  });
  if (!audMatch) return { success: false, error: '復元対象のオーディション行が見つかりません' };

  if (beforeSnap) {
    const curRow = audSheet.getRange(audMatch.rowIndex, 1, 1, 17).getValues()[0];
    let restoredNotes = String(beforeSnap.notes || '');
    if (item.source === 'auto_expire') {
      restoredNotes = appendUniqueNote_(restoredNotes, ZT_EXPIRE_EXEMPT_TAG);
    }
    const todayStr = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd');
    const restoredRow = [
      curRow[0],
      beforeSnap.talentName !== undefined ? beforeSnap.talentName : curRow[1],
      beforeSnap.type !== undefined ? beforeSnap.type : curRow[2],
      beforeSnap.auditionName !== undefined ? beforeSnap.auditionName : curRow[3],
      beforeSnap.genre !== undefined ? beforeSnap.genre : curRow[4],
      beforeSnap.deadline !== undefined ? beforeSnap.deadline : curRow[5],
      beforeSnap.auditionDate !== undefined ? beforeSnap.auditionDate : curRow[6],
      beforeSnap.status || '情報収集',
      beforeSnap.owner !== undefined ? beforeSnap.owner : curRow[8],
      beforeSnap.action !== undefined ? beforeSnap.action : curRow[9],
      beforeSnap.result || '未定',
      restoredNotes,
      curRow[12],
      todayStr,
      curRow[14],
      curRow[15],
      curRow[16]
    ];
    audSheet.getRange(audMatch.rowIndex, 1, 1, 17).setValues([restoredRow]);
    queueSheet.getRange(item.rowIndex, 22).setValue('reverted');
    queueSheet.getRange(item.rowIndex, 24).setValue(nowIso);
    return {
      success: true,
      inboxId: item.id,
      decision: 'revert',
      reverted: true,
      targetSheet: 'audition',
      restoredId: String(curRow[0]),
      restoredStatus: restoredRow[7],
      exemptedFromAutoExpire: item.source === 'auto_expire',
      calendarRestoreWarning: calendarRestoreWarning
    };
  }

  // 自動作成行の取り消し
  const curAudNotes = String(audMatch.rowValues[11] || '');
  const untouchedAuto = curAudNotes.indexOf('[自動:') === 0 && curAudNotes.indexOf('\n') === -1;
  if (untouchedAuto) {
    audSheet.deleteRow(audMatch.rowIndex);
  } else {
    audSheet.getRange(audMatch.rowIndex, 8).setValue('完了');
    audSheet.getRange(audMatch.rowIndex, 11).setValue('見送り');
  }
  queueSheet.getRange(item.rowIndex, 22).setValue('reverted');
  queueSheet.getRange(item.rowIndex, 24).setValue(nowIso);
  return {
    success: true,
    inboxId: item.id,
    decision: 'revert',
    reverted: true,
    targetSheet: 'audition',
    restoredId: String(targetAudId || ''),
    deletedCreatedRow: untouchedAuto,
    calendarRestoreWarning: calendarRestoreWarning
  };
}

// ============================================================
// 8. 5ソース統合ゼロタッチ同期オーケストレーター
// ============================================================
function syncZeroTouchAll_(options) {
  const opts = options || {};
  const startedMs = Date.now();
  const days = Math.min(Math.max(Number(opts.days) || 7, 1), 60);
  const maxDurationMs = Number(opts.maxDurationMs) || 22000;
  const requestedSources = Array.isArray(opts.sources) && opts.sources.length > 0
    ? opts.sources
    : ['gmail', 'drafts', 'sales', 'calendar', 'agent_hub', 'forms'];

  const props = PropertiesService.getScriptProperties();
  const autoApplyMode = String(props.getProperty('AUTO_APPLY_MODE') || 'smart').trim();

  // 1. Gmail オーディション + フォーム回答シート（既存エンジン）
  let gmailRes = { emailsScanned: 0, formsScanned: 0, autoApplied: 0, pendingAdded: 0, pendingCount: 0, items: [] };
  if (requestedSources.indexOf('gmail') !== -1 || requestedSources.indexOf('forms') !== -1) {
    gmailRes = syncGmailAuditions({
      _fromOrchestrator: true,
      days: days,
      maxThreads: opts.maxThreads ? Number(opts.maxThreads) : (days > 7 ? 25 : 12),
      maxDurationMs: Math.min(12000, Math.floor(maxDurationMs * 0.55))
    });
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const ss = getTargetSpreadsheet_();
    const audSheet = ss.getSheetByName(SHEET_NAME);
    const cachedAudValues = (audSheet && audSheet.getLastRow() > 1)
      ? audSheet.getRange(2, 1, audSheet.getLastRow() - 1, 17).getValues()
      : [];
    const queueSheet = getOrCreateSyncQueueSheet_();
    const existingRows = readSyncQueueRows_(queueSheet);
    const processedExternalIds = {};
    existingRows.forEach(function(r) { if (r.externalId) processedExternalIds[r.externalId] = true; });

    let draftsRes = { draftsScanned: 0, autoApplied: 0, pendingAdded: 0 };
    if (requestedSources.indexOf('drafts') !== -1 && (Date.now() - startedMs < maxDurationMs)) {
      draftsRes = syncGmailDrafts_(ss, audSheet, cachedAudValues, queueSheet, processedExternalIds, autoApplyMode);
    }

    let salesRes = { salesScanned: 0, autoApplied: 0, pendingAdded: 0 };
    if (requestedSources.indexOf('sales') !== -1 && (Date.now() - startedMs < maxDurationMs)) {
      salesRes = syncGmailSales_(ss, queueSheet, processedExternalIds, {
        days: days,
        autoApplyMode: autoApplyMode,
        startedMs: startedMs,
        maxDurationMs: maxDurationMs,
        maxThreads: days > 7 ? 15 : 8
      });
    }

    let calRes = { calendarSynced: 0, salesFromCal: 0, audFromCal: 0, autoApplied: 0, pendingAdded: 0 };
    if (requestedSources.indexOf('calendar') !== -1 && (Date.now() - startedMs < maxDurationMs)) {
      calRes = syncCalendarActivities_(ss, audSheet, cachedAudValues, queueSheet, processedExternalIds, {
        days: days,
        autoApplyMode: autoApplyMode
      });
    }

    let agentRes = { configured: Boolean(props.getProperty('GITHUB_TOKEN')), scanned: 0, synced: 0, autoApplied: 0, pendingAdded: 0 };
    if (requestedSources.indexOf('agent_hub') !== -1 && (Date.now() - startedMs < maxDurationMs)) {
      agentRes = syncAgentHubInbox_({ days: days });
    }

    const syncedAt = new Date().toISOString();
    const totalAutoApplied = (gmailRes.autoApplied || 0) + draftsRes.autoApplied + salesRes.autoApplied + calRes.autoApplied + (agentRes.autoApplied || 0);
    const totalPendingAdded = (gmailRes.pendingAdded || 0) + draftsRes.pendingAdded + salesRes.pendingAdded + calRes.pendingAdded + (agentRes.pendingAdded || 0);

    const allRowsAfter = readSyncQueueRows_(queueSheet);
    const pendingCount = allRowsAfter.filter(function(r) { return r.reviewStatus === 'pending'; }).length;

    const lastSummary = {
      emailsScanned: gmailRes.emailsScanned || 0,
      draftsScanned: draftsRes.draftsScanned,
      salesScanned: salesRes.salesScanned,
      calendarSynced: calRes.calendarSynced,
      agentEventsSynced: agentRes.synced || 0,
      formsScanned: gmailRes.formsScanned || 0,
      created: 0,
      updated: totalAutoApplied,
      pending: totalPendingAdded
    };

    props.setProperty('LAST_SYNC_AT', syncedAt);
    props.setProperty('LAST_SYNC_SUMMARY', JSON.stringify(lastSummary));

    return {
      success: true,
      syncedAt: syncedAt,
      autoApplyMode: autoApplyMode,
      emailsScanned: gmailRes.emailsScanned || 0,
      draftsScanned: draftsRes.draftsScanned,
      salesSynced: salesRes.autoApplied + salesRes.pendingAdded + calRes.salesFromCal,
      calendarSynced: calRes.calendarSynced,
      agentEventsSynced: agentRes.synced || 0,
      agentHubConfigured: agentRes.configured,
      formsScanned: gmailRes.formsScanned || 0,
      autoApplied: totalAutoApplied,
      pendingAdded: totalPendingAdded,
      pendingCount: pendingCount,
      items: gmailRes.items || []
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * 15分間隔の定期トリガーエントリポイント（全5ソース自動収集）
 */
function syncZeroTouchScheduled() {
  return syncZeroTouchAll_({
    days: 7,
    maxThreads: 20,
    maxDurationMs: 180000
  });
}
