/**
 * ====================================================
 * GATE オーディション管理 - 自動同期 & フォーム連携エンジン
 * Gmail監視 / ハイブリッド解析(Gemini + ルール) / 冪等キュー /
 * Googleフォームトリガー / Upsert重複防止 / カレンダー連動削除
 * ====================================================
 */

const AUTO_SYNC_QUEUE_SHEET = '自動同期キュー';
const AUTO_SYNC_FORM_SHEET_CANDIDATES = [
  'オーディション入力フォーム',
  'フォームの回答 1',
  'フォームの回答1',
  'Form Responses 1'
];
const AUTO_SYNC_ACTIVE_TALENTS = [
  '谷口彩菜',
  '寺崎ひな',
  '島田和奏',
  '中塚智',
  '太田陽菜',
  '相馬寿樹',
  '実倉萌笑'
];
const AUTO_SYNC_TALENT_ALIASES = {
  '谷口彩菜': ['谷口彩菜', '谷口 彩菜', '谷口さん', '谷口様', '谷口'],
  '寺崎ひな': ['寺崎ひな', '寺崎 ひな', '寺崎さん', '寺崎様', '寺崎'],
  '島田和奏': ['島田和奏', '島田 和奏', '島田さん', '島田様', '島田'],
  '中塚智': ['中塚智', '中塚 智', '中塚さん', '中塚様', '中塚'],
  '太田陽菜': ['太田陽菜', '太田 陽菜', '太田さん', '太田様', '太田'],
  '相馬寿樹': ['相馬寿樹', '相馬 寿樹', '相馬さん', '相馬様', '相馬'],
  '実倉萌笑': ['実倉萌笑', '実倉 萌笑', '実倉さん', '実倉様', '実倉']
};
const AUTO_SYNC_CALENDAR_FALLBACK = {
  '谷口彩菜': 'ayana.taniguchi@gate-agency.com',
  '寺崎ひな': 'c_0d35c3b1de728660fc33769fee176a08c64db13b1f35226c317f25cd86023e31@group.calendar.google.com',
  '島田和奏': 'c_5d7a38dfaf1d8bb7a8acabb1c215eef51ce2d60cc832ad87b5c088c21d6bba6d@group.calendar.google.com',
  '中塚智': 'c_6a625bab33bd7888f8595f1188fe23c30cfaaaba9fb4fd10beab6f928b8fb29a@group.calendar.google.com',
  '太田陽菜': 'hina.ota@gate-agency.com',
  '相馬寿樹': 'toshiki.soma@gate-agency.com',
  '実倉萌笑': 'c_b35da37fb70d9b3b6068402f3a59033224ef0382bcfd7ebc60cc820d4f47eeb6@group.calendar.google.com'
};
const AUTO_SYNC_CALENDAR_LEGACY_ALIASES = {
  '寺崎ひな': ['hina.terasaki@gate-agency.com'],
  '島田和奏': ['wakana.shimada@gate-agency.com'],
  '中塚智': ['satoshi.nakatsuka@gate-agency.com'],
  '実倉萌笑': ['moe.mikura@gate-agency.com']
};
const AUTO_SYNC_REJECTION_PREFIXES = ['不合格', '落選', '辞退', '見送り'];
const AUTO_SYNC_API_COMMANDS = [
  'update',
  'upsert',
  'create',
  'delete_row',
  'delete_row_by_index',
  'sync_now',
  'inbox_action',
  'parse_text',
  'update_sales_attack',
  'create_calendar_event',
  'create_allday_event',
  'delete_calendar_events',
  'get_calendar_free_busy',
  'export_obsidian',
  'delete_survey_row',
  'mission_progress',
  'mission_target',
  'init_mission'
];
const AUTO_SYNC_QUEUE_HEADERS = [
  'inboxId',
  'source',
  'externalId',
  'detectedAt',
  'changeType',
  'matchedAuditionId',
  'talentName',
  'auditionName',
  'type',
  'genre',
  'deadline',
  'auditionDate',
  'status',
  'result',
  'nextAction',
  'notes',
  'confidence',
  'summary',
  'rawSnippet',
  'emailSubject',
  'fromAddr',
  'reviewStatus',
  'appliedAuditionId',
  'processedAt',
  'targetSheet',
  'companyName',
  'beforeSnapshot',
  'calendarDeletedMeta'
];

// ============================================================
// 共通ユーティリティ
// ============================================================
function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getTargetSpreadsheet_() {
  return SpreadsheetApp.openById(SPREADSHEET_ID);
}

function isRejectionResult_(val) {
  const s = String(val || '').trim();
  if (!s) return false;
  for (let i = 0; i < AUTO_SYNC_REJECTION_PREFIXES.length; i++) {
    if (s.indexOf(AUTO_SYNC_REJECTION_PREFIXES[i]) === 0) return true;
  }
  return false;
}

function isApiCommandValue_(val) {
  const s = String(val || '').trim();
  return AUTO_SYNC_API_COMMANDS.indexOf(s) !== -1;
}

const AUTO_SYNC_BRAND_SYNONYMS = [
  ['ニッセイ', '日本生命'],
  ['オリエンタルランド', '東京ディズニーランド'],
  ['tdl', '東京ディズニーランド'],
  ['tdr', '東京ディズニーランド'],
  ['セゾン', 'クレディセゾン'],
  ['ざきやまごや', 'ザキ山小屋'],
  ['寺山修司', '身毒丸']
];
const AUTO_SYNC_GENERIC_DOMAINS = [
  'gmail.com',
  'yahoo.co.jp',
  'icloud.com',
  'outlook.com',
  'hotmail.com',
  'live.jp',
  'gate-agency.com',
  'resend.dev',
  'docomo.ne.jp',
  'ezweb.ne.jp',
  'softbank.ne.jp'
];

function extractEmailsFromText_(text) {
  const s = String(text || '').toLowerCase();
  const matches = s.match(/[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}/g) || [];
  const out = [];
  for (let i = 0; i < matches.length; i++) {
    if (out.indexOf(matches[i]) === -1) out.push(matches[i]);
  }
  return out;
}

function getNonGenericDomains_(emails) {
  const domains = [];
  for (let i = 0; i < emails.length; i++) {
    const parts = String(emails[i]).split('@');
    if (parts.length !== 2) continue;
    const dom = parts[1].toLowerCase();
    if (AUTO_SYNC_GENERIC_DOMAINS.indexOf(dom) === -1 && domains.indexOf(dom) === -1) {
      domains.push(dom);
    }
  }
  return domains;
}

function normalizeAuditionTitle_(title) {
  let norm = String(title || '')
    .replace(/^(?:Re|Fwd|FW)[:：\s]+/ig, '')
    .replace(/[【\[《「『（(][^】\]》」』）)]*[】\]》」』）)]/g, ' ')
    .replace(/(?:オーディション|キャスト募集|俳優募集|新規案件|選考結果のご報告|選考結果|結果|のお知らせ|のご案内|のご相談|について|募集|案件|打診)/g, ' ')
    .replace(/[\s　・\/\-_:：!！?？,、。.~〜～◉●★☆]+/g, '')
    .toLowerCase()
    .trim();
  for (let i = 0; i < AUTO_SYNC_BRAND_SYNONYMS.length; i++) {
    const from = AUTO_SYNC_BRAND_SYNONYMS[i][0].toLowerCase();
    const to = AUTO_SYNC_BRAND_SYNONYMS[i][1].toLowerCase();
    if (norm.indexOf(from) !== -1) {
      norm = norm.split(from).join(to);
    }
  }
  return norm;
}

function normalizeCalendarCompareTitle_(title) {
  return String(title || '')
    .replace(/^【?仮】?\s*/g, '')
    .replace(/[\s　・\/\-_:：!！?？「」『』【】（）()]+/g, '')
    .toLowerCase()
    .trim();
}

function extractAuditionKeywords_(auditionName) {
  const raw = String(auditionName || '').trim();
  if (!raw) return [];
  const keywords = [];

  // 『...』や「...」内の作品名を優先抽出
  const quoteRe = /[『「]([^』」]{2,30})[』」]/g;
  let m;
  while ((m = quoteRe.exec(raw)) !== null) {
    const token = String(m[1]).trim();
    if (token.length >= 2 && keywords.indexOf(token) === -1) {
      keywords.push(token);
    }
  }

  // 括弧・汎用ラベルを除いた主要フレーズを抽出
  const cleaned = raw
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .replace(/【[^】]*】/g, ' ')
    .replace(/(?:オーディション|キャスト募集|俳優募集|新規案件|案件|募集|打診|出演のご相談|について|のお知らせ)/g, ' ')
    .trim();

  const parts = cleaned.split(/[\s　・\/：:|｜]+/).filter(function(p) {
    return p && p.length >= 3;
  });
  for (let i = 0; i < parts.length; i++) {
    if (keywords.indexOf(parts[i]) === -1) {
      keywords.push(parts[i]);
    }
  }

  const normalizedFull = normalizeAuditionTitle_(raw);
  if (normalizedFull.length >= 3 && keywords.indexOf(normalizedFull) === -1) {
    keywords.push(normalizedFull);
  }
  return keywords.slice(0, 6);
}

function getNextAuditionId_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return 1;
  const idVals = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  let maxId = 0;
  for (let i = 0; i < idVals.length; i++) {
    const n = Number(idVals[i][0]);
    if (!isNaN(n) && n > maxId) maxId = n;
  }
  return maxId + 1;
}

// ============================================================
// 既存オーディション行の検索 & 共通 Upsert（重複行ゼロ保証）
// ============================================================
function findMatchingAuditionRow_(sheet, params, cachedValues) {
  if (!sheet && !cachedValues) return null;
  const values = cachedValues || (function() {
    const lastRow = sheet.getLastRow();
    return lastRow > 1 ? sheet.getRange(2, 1, lastRow - 1, 17).getValues() : [];
  })();
  if (values.length === 0) return null;

  const targetRowIdx = params.rowIndex ? Number(params.rowIndex) : -1;
  if (targetRowIdx > 1 && targetRowIdx <= values.length + 1) {
    const rowVals = values[targetRowIdx - 2];
    return { rowIndex: targetRowIdx, id: rowVals[0], rowValues: rowVals, matchReason: 'rowIndex' };
  }

  const targetId = String(params.id || '').trim();
  const targetTalent = normalizeTalentName(params.talentName || '');
  const targetAudName = String(params.auditionName || '').trim();
  const targetNormTitle = normalizeAuditionTitle_(targetAudName);
  const matchTalent = normalizeTalentName(params.matchTalent || '');
  const matchName = String(params.matchName || '').trim();

  // Pass 1: ID完全一致
  if (targetId && targetId !== 'undefined') {
    for (let i = 0; i < values.length; i++) {
      const cellId = String(values[i][0]).trim();
      if (cellId && (cellId === targetId || (!isNaN(Number(cellId)) && !isNaN(Number(targetId)) && Number(cellId) === Number(targetId)))) {
        return { rowIndex: i + 2, id: values[i][0], rowValues: values[i], matchReason: 'id' };
      }
    }
  }

  // Pass 2: 明示マッチ条件
  if (matchTalent && matchName) {
    for (let i = values.length - 1; i >= 0; i--) {
      const cellTalent = normalizeTalentName(values[i][1]);
      const cellAud = String(values[i][3] || '').trim();
      if (cellTalent === matchTalent && cellAud.indexOf(matchName) !== -1) {
        return { rowIndex: i + 2, id: values[i][0], rowValues: values[i], matchReason: 'explicit' };
      }
    }
  }

  // Pass 3: 同一タレント × 同一/類似案件名（最新行優先）
  if (targetTalent && targetAudName) {
    let bestFuzzy = null;
    for (let i = values.length - 1; i >= 0; i--) {
      const cellTalent = normalizeTalentName(values[i][1]);
      const cellAud = String(values[i][3] || '').trim();
      if (!cellAud) continue;
      if (cellTalent !== targetTalent) continue;

      if (cellAud === targetAudName) {
        return { rowIndex: i + 2, id: values[i][0], rowValues: values[i], matchReason: 'exact_key' };
      }

      const cellNorm = normalizeAuditionTitle_(cellAud);
      if (cellNorm && targetNormTitle) {
        const minLen = Math.min(cellNorm.length, targetNormTitle.length);
        if (minLen >= 3 && (cellNorm.indexOf(targetNormTitle) !== -1 || targetNormTitle.indexOf(cellNorm) !== -1)) {
          if (!bestFuzzy) {
            bestFuzzy = { rowIndex: i + 2, id: values[i][0], rowValues: values[i], matchReason: 'fuzzy_key' };
          }
        }
      }
    }
    if (bestFuzzy) return bestFuzzy;
  }

  // Pass 4: 備考・アクション内の窓口メールアドレス / 非汎用ドメイン照合
  const contactEmails = Array.isArray(params.contactEmails)
    ? params.contactEmails.map(function(e) { return String(e || '').toLowerCase().trim(); }).filter(Boolean)
    : [];
  if (contactEmails.length > 0) {
    const externalEmails = contactEmails.filter(function(e) { return e.indexOf('@gate-agency.com') === -1; });
    const targetDomains = getNonGenericDomains_(externalEmails);
    let exactEmailCandidates = [];
    let domainCandidates = [];

    for (let i = values.length - 1; i >= 0; i--) {
      const cellTalent = normalizeTalentName(values[i][1]);
      const cellStatus = String(values[i][7] || '').trim();
      const rowContactText = String(values[i][9] || '') + ' ' + String(values[i][11] || '');
      if (rowContactText.indexOf('@') === -1) continue;
      if (targetTalent && cellTalent && cellTalent !== targetTalent) continue;

      const rowEmails = extractEmailsFromText_(rowContactText);
      const hasExactEmail = externalEmails.some(function(em) { return rowEmails.indexOf(em) !== -1; });
      if (hasExactEmail) {
        exactEmailCandidates.push({ rowIndex: i + 2, id: values[i][0], rowValues: values[i], isActive: cellStatus !== '完了', matchReason: 'contact_email' });
        continue;
      }

      if (targetDomains.length > 0 && cellStatus !== '完了') {
        const rowDomains = getNonGenericDomains_(rowEmails);
        const hasDomain = targetDomains.some(function(d) { return rowDomains.indexOf(d) !== -1; });
        if (hasDomain && targetTalent && cellTalent === targetTalent) {
          domainCandidates.push({ rowIndex: i + 2, id: values[i][0], rowValues: values[i], isActive: true, matchReason: 'contact_domain' });
        }
      }
    }

    if (exactEmailCandidates.length > 0) {
      const activeExact = exactEmailCandidates.filter(function(c) { return c.isActive; });
      if (activeExact.length === 1 || (activeExact.length > 0 && targetTalent)) return activeExact[0];
      if (targetTalent) return exactEmailCandidates[0];
    }
    if (domainCandidates.length === 1) {
      return domainCandidates[0];
    }
  }

  return null;
}

function buildAuditionSnapshot_(rowValues) {
  if (!rowValues) return null;
  return {
    id: rowValues[0],
    talentName: String(rowValues[1] || ''),
    type: String(rowValues[2] || ''),
    auditionName: String(rowValues[3] || ''),
    genre: String(rowValues[4] || ''),
    deadline: String(rowValues[5] || ''),
    auditionDate: String(rowValues[6] || ''),
    status: String(rowValues[7] || ''),
    owner: String(rowValues[8] || ''),
    action: String(rowValues[9] || ''),
    result: String(rowValues[10] || ''),
    notes: String(rowValues[11] || '')
  };
}

/**
 * オーディション行を重複ゼロで Upsert し、必要に応じてカレンダー同期・不合格削除を行う
 */
function upsertAuditionRecord_(data, options) {
  const opts = options || {};
  const lock = opts.skipLock ? null : LockService.getScriptLock();
  if (lock) lock.waitLock(10000);

  try {
    const ss = getTargetSpreadsheet_();
    const sheet = ss.getSheetByName(SHEET_NAME);
    if (!sheet) throw new Error('オーディションシートが見つかりません');

    const today = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd');
    const normalizedTalent = data.talentName !== undefined ? normalizeTalentName(data.talentName) : undefined;
    const targetAudName = data.auditionName !== undefined ? String(data.auditionName).trim() : undefined;

    // nextAction優先、actionがAPIコマンド名なら列Jに書き込まない
    let resolvedNextAction = undefined;
    if (data.nextAction !== undefined) {
      resolvedNextAction = String(data.nextAction);
    } else if (data.action !== undefined && !isApiCommandValue_(data.action)) {
      resolvedNextAction = String(data.action);
    }

    const match = findMatchingAuditionRow_(sheet, {
      rowIndex: data.rowIndex,
      id: data.id,
      talentName: normalizedTalent,
      auditionName: targetAudName,
      matchTalent: data.matchTalent,
      matchName: data.matchName
    });

    const explicitUpdate = (data.mode === 'update' || data.action === 'update');
    if (explicitUpdate && !match) {
      throw new Error('更新対象のレコードが見つかりません: ID ' + String(data.id || ''));
    }

    let fileUrl = data.fileUrl || '';
    if (data.fileBase64 && data.fileName && typeof saveFileToDrive === 'function') {
      fileUrl = saveFileToDrive(data.fileBase64, data.fileName, data.fileMimeType);
    }

    let finalId;
    let finalTalent;
    let finalAudName;
    let finalAudDate;
    let finalStatus;
    let finalResult;
    let finalNotes;
    let finalFileUrl;
    let rowIndex;
    let isUpdated = false;

    if (match) {
      const existing = match.rowValues;
      finalId = existing[0] || data.id;
      let origRegDate = today;
      if (existing[12]) {
        try {
          origRegDate = existing[12] instanceof Date
            ? Utilities.formatDate(existing[12], 'Asia/Tokyo', 'yyyy/MM/dd')
            : String(existing[12]);
        } catch (err) {
          origRegDate = String(existing[12]);
        }
      }

      finalTalent = (normalizedTalent !== undefined && normalizedTalent !== '') ? normalizedTalent : String(existing[1] || '');
      finalAudName = (targetAudName !== undefined && targetAudName !== '') ? targetAudName : String(existing[3] || '');
      finalAudDate = (data.auditionDate !== undefined && data.auditionDate !== '') ? data.auditionDate : (data.auditionDate === '' && explicitUpdate ? '' : existing[6]);
      finalResult = data.result !== undefined && data.result !== '' ? String(data.result) : String(existing[10] || '未定');
      finalStatus = data.status !== undefined && data.status !== '' ? String(data.status) : String(existing[7] || '情報収集');
      if (isRejectionResult_(finalResult)) {
        finalStatus = '完了';
      }
      finalNotes = data.notes !== undefined ? String(data.notes) : String(existing[11] || '');
      finalFileUrl = fileUrl || existing[14] || '';

      const rowData = [
        finalId,
        finalTalent,
        data.type !== undefined && data.type !== '' ? data.type : existing[2],
        finalAudName,
        data.genre !== undefined && data.genre !== '' ? data.genre : existing[4],
        data.deadline !== undefined ? data.deadline : existing[5],
        finalAudDate,
        finalStatus,
        data.owner !== undefined && data.owner !== '' ? data.owner : existing[8],
        resolvedNextAction !== undefined ? resolvedNextAction : existing[9],
        finalResult,
        finalNotes,
        origRegDate,
        today,
        finalFileUrl,
        data.resultDate !== undefined ? data.resultDate : existing[15],
        data.releaseDate !== undefined ? data.releaseDate : existing[16]
      ];
      sheet.getRange(match.rowIndex, 1, 1, rowData.length).setValues([rowData]);
      rowIndex = match.rowIndex;
      isUpdated = true;
    } else {
      if (!normalizedTalent && !targetAudName) {
        throw new Error('タレント名またはオーディション名が空のため登録できません');
      }
      finalId = getNextAuditionId_(sheet);
      finalTalent = normalizedTalent || '';
      finalAudName = targetAudName || '';
      finalAudDate = data.auditionDate || '';
      finalResult = data.result || '未定';
      finalStatus = isRejectionResult_(finalResult) ? '完了' : (data.status || '情報収集');
      finalNotes = data.notes || '';
      finalFileUrl = fileUrl;

      const newRow = [
        finalId,
        finalTalent,
        data.type || 'オーディション',
        finalAudName,
        data.genre || '',
        data.deadline || '',
        finalAudDate,
        finalStatus,
        data.owner || 'マネージャー',
        resolvedNextAction !== undefined ? resolvedNextAction : '',
        finalResult,
        finalNotes,
        today,
        today,
        finalFileUrl,
        data.resultDate || '',
        data.releaseDate || ''
      ];
      sheet.appendRow(newRow);
      rowIndex = sheet.getLastRow();
      isUpdated = false;
    }

    // カレンダー連動処理（不合格時は必ず仮予定削除、必要時は重複防止付き登録）
    let calendarCleaned = 0;
    let calendarResult = null;
    if (opts.skipCalendar !== true) {
      if (isRejectionResult_(finalResult)) {
        const cleanRes = cleanupRejectedCalendarEvents_(finalTalent, finalAudName);
        calendarCleaned = cleanRes.deletedCount || 0;
        calendarResult = cleanRes;
      } else if (opts.syncCalendar === true && finalAudDate && finalTalent) {
        calendarResult = syncAuditionCalendarEvent_(finalTalent, finalAudName, finalAudDate, finalStatus, finalNotes);
      }
    }

    return {
      success: true,
      id: finalId,
      updated: isUpdated,
      created: !isUpdated,
      row: rowIndex,
      fileUrl: finalFileUrl,
      status: finalStatus,
      result: finalResult,
      calendarCleaned: calendarCleaned,
      calendarResult: calendarResult
    };
  } finally {
    if (lock) lock.releaseLock();
  }
}

// ============================================================
// Googleカレンダー重複防止 & 不合格時クリーンアップ
// ============================================================
function getCandidateCalendarIdsForTalent_(talentName, includeAliases) {
  const canonical = normalizeTalentName(talentName);
  if (!canonical) return [];
  const calMap = typeof getTalentCalendars === 'function' ? getTalentCalendars() : AUTO_SYNC_CALENDAR_FALLBACK;
  const ids = [];

  if (calMap[canonical] && String(calMap[canonical]).indexOf('@') !== -1) {
    ids.push(String(calMap[canonical]).trim());
  } else if (AUTO_SYNC_CALENDAR_FALLBACK[canonical]) {
    ids.push(AUTO_SYNC_CALENDAR_FALLBACK[canonical]);
  }

  if (includeAliases && AUTO_SYNC_CALENDAR_LEGACY_ALIASES[canonical]) {
    AUTO_SYNC_CALENDAR_LEGACY_ALIASES[canonical].forEach(function(aliasId) {
      if (ids.indexOf(aliasId) === -1) ids.push(aliasId);
    });
  }

  // 在籍タレントは個別カレンダーのみ（primaryへの二重登録厳禁）
  if (ids.length === 0 && AUTO_SYNC_ACTIVE_TALENTS.indexOf(canonical) === -1) {
    ids.push('primary');
  }
  return ids;
}

/**
 * 不合格/落選/辞退時に、対象タレント個別カレンダーから該当案件の仮予定・関連予定を全削除
 */
function cleanupRejectedCalendarEvents_(talentName, auditionName, options) {
  const result = { success: true, action: 'cleanup', deletedCount: 0, deletedTitles: [] };
  const canonical = normalizeTalentName(talentName);
  const keywords = extractAuditionKeywords_(auditionName);
  if (!canonical || keywords.length === 0) return result;

  const opts = options || {};
  const now = new Date();
  const start = opts.startDate ? new Date(opts.startDate) : new Date(now.getTime() - 30 * 86400000);
  const end = opts.endDate ? new Date(opts.endDate) : new Date(now.getTime() + 365 * 86400000);

  const calIds = getCandidateCalendarIdsForTalent_(canonical, true);
  const normAudTitle = normalizeCalendarCompareTitle_(auditionName);

  for (let c = 0; c < calIds.length; c++) {
    try {
      const cal = CalendarApp.getCalendarById(calIds[c]);
      if (!cal) continue;
      const events = cal.getEvents(start, end);
      for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        const title = String(ev.getTitle() || '');
        const normEv = normalizeCalendarCompareTitle_(title);
        if (!normEv) continue;

        let matched = false;
        if (normAudTitle.length >= 4 && (normEv.indexOf(normAudTitle) !== -1 || normAudTitle.indexOf(normEv) !== -1)) {
          matched = true;
        } else {
          for (let k = 0; k < keywords.length; k++) {
            const kwNorm = normalizeCalendarCompareTitle_(keywords[k]);
            if (kwNorm.length >= 3 && normEv.indexOf(kwNorm) !== -1) {
              matched = true;
              break;
            }
          }
        }
        if (!matched) continue;

        const isTentativeOrAudition = /(?:【仮】|仮|キープ|AD|オーディション|撮影|本番|候補)/i.test(title) ||
          (normAudTitle.length >= 6 && normEv.indexOf(normAudTitle) !== -1);
        if (!isTentativeOrAudition) continue;

        ev.deleteEvent();
        result.deletedCount++;
        result.deletedTitles.push(title);
      }
    } catch (err) {
      Logger.log('cleanupRejectedCalendarEvents_ error (' + calIds[c] + '): ' + err.message);
    }
  }
  return result;
}

/**
 * オーディション日程をタレント個別カレンダーへ重複なしで登録（事前検索＋過去不合格残存予定の掃除）
 */
function syncAuditionCalendarEvent_(talentName, auditionName, auditionDateStr, status, notes) {
  const result = { success: true, action: 'sync', createdCount: 0, skippedCount: 0, cleanedStaleCount: 0 };
  const canonical = normalizeTalentName(talentName);
  if (!canonical || !auditionName || !auditionDateStr) return result;

  const dates = typeof extractAllDatesGas_ === 'function' ? extractAllDatesGas_(auditionDateStr) : [];
  if (dates.length === 0) return result;

  const calIds = getCandidateCalendarIdsForTalent_(canonical, false);
  if (calIds.length === 0) return result;

  const cal = CalendarApp.getCalendarById(calIds[0]);
  if (!cal) return { success: false, error: 'カレンダーが見つかりません: ' + calIds[0] };

  const isConfirmed = (status === '受注' || status === '出演確定');
  const titlePrefix = isConfirmed ? '' : '【仮】';
  const summary = titlePrefix + auditionName;
  const normTarget = normalizeCalendarCompareTitle_(auditionName);

  // 最大3日分のみ同期（長期間文字列の過剰登録防止）
  const targetDates = dates.slice(0, 3);
  for (let i = 0; i < targetDates.length; i++) {
    const d = targetDates[i];
    const existing = cal.getEventsForDay(d);
    let alreadyExists = false;

    for (let j = 0; j < existing.length; j++) {
      const evTitle = String(existing[j].getTitle() || '');
      const normEv = normalizeCalendarCompareTitle_(evTitle);
      if (normTarget && normEv && (normEv.indexOf(normTarget) !== -1 || normTarget.indexOf(normEv) !== -1)) {
        alreadyExists = true;
        // 確定ステータスなら【仮】を外す
        if (isConfirmed && evTitle.indexOf('【仮】') !== -1) {
          existing[j].setTitle(evTitle.replace(/【仮】\s*/g, ''));
        }
        result.skippedCount++;
        break;
      }
    }

    if (!alreadyExists) {
      const eventDate = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 9, 0, 0);
      const created = cal.createAllDayEvent(summary, eventDate, {
        description: String(notes || '').substring(0, 500)
      });
      if (created) result.createdCount++;
    }
  }
  return result;
}

// ============================================================
// 自動同期キューシート管理（冪等 externalId 保証）
// ============================================================
function getOrCreateSyncQueueSheet_() {
  const ss = getTargetSpreadsheet_();
  let sheet = ss.getSheetByName(AUTO_SYNC_QUEUE_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(AUTO_SYNC_QUEUE_SHEET);
    sheet.appendRow(AUTO_SYNC_QUEUE_HEADERS);
    sheet.getRange(1, 1, 1, AUTO_SYNC_QUEUE_HEADERS.length).setFontWeight('bold');
    sheet.setFrozenRows(1);
  } else if (sheet.getLastColumn() < AUTO_SYNC_QUEUE_HEADERS.length) {
    // 既存24列シートに新規4列(Y:AB)を非破壊で自動追加
    const existingCols = sheet.getLastColumn();
    const missingHeaders = AUTO_SYNC_QUEUE_HEADERS.slice(existingCols);
    if (missingHeaders.length > 0) {
      sheet.getRange(1, existingCols + 1, 1, missingHeaders.length).setValues([missingHeaders]).setFontWeight('bold');
    }
  }
  return sheet;
}

function formatQueueDateCell_(val) {
  if (val === null || val === undefined || val === '') return '';
  let dt = null;
  if (val instanceof Date && !isNaN(val.getTime())) {
    dt = val;
  } else {
    const s = String(val).trim();
    if (!s) return '';
    if (/GMT[+-]\d{4}/.test(s) || /^[A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{4}/.test(s)) {
      const parsed = new Date(s);
      if (!isNaN(parsed.getTime())) dt = parsed;
    } else {
      return s;
    }
  }
  if (!dt) return String(val || '');
  const hm = Utilities.formatDate(dt, 'Asia/Tokyo', 'HH:mm');
  return hm === '00:00'
    ? Utilities.formatDate(dt, 'Asia/Tokyo', 'yyyy/MM/dd')
    : Utilities.formatDate(dt, 'Asia/Tokyo', 'yyyy/MM/dd HH:mm');
}

function readSyncQueueRows_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return [];
  const colCount = Math.min(Math.max(sheet.getLastColumn(), 24), AUTO_SYNC_QUEUE_HEADERS.length);
  const vals = sheet.getRange(2, 1, lastRow - 1, colCount).getValues();
  return vals.map(function(r, idx) {
    const reviewSt = String(r[21] || 'pending');
    const appliedId = r[22] !== '' && r[22] !== null ? String(r[22]) : null;
    let beforeSnap = null;
    if (r[26]) {
      try { beforeSnap = JSON.parse(String(r[26])); } catch (e) { beforeSnap = String(r[26]); }
    }
    return {
      rowIndex: idx + 2,
      id: String(r[0] || ''),
      source: String(r[1] || 'gmail'),
      externalId: String(r[2] || ''),
      detectedAt: r[3] instanceof Date ? r[3].toISOString() : String(r[3] || ''),
      changeType: String(r[4] || 'create'),
      matchedAuditionId: r[5] !== '' && r[5] !== null ? String(r[5]) : null,
      talentName: String(r[6] || ''),
      auditionName: String(r[7] || ''),
      type: String(r[8] || 'オーディション'),
      genre: String(r[9] || ''),
      deadline: formatQueueDateCell_(r[10]),
      auditionDate: formatQueueDateCell_(r[11]),
      status: String(r[12] || '情報収集'),
      result: String(r[13] || '未定'),
      action: String(r[14] || ''),
      nextAction: String(r[14] || ''),
      notes: String(r[15] || ''),
      confidence: Number(r[16]) || 0,
      summary: String(r[17] || ''),
      rawSnippet: String(r[18] || ''),
      emailSubject: String(r[19] || ''),
      fromAddr: String(r[20] || ''),
      reviewStatus: reviewSt,
      appliedAuditionId: appliedId,
      appliedRowId: appliedId,
      processedAt: r[23] instanceof Date ? r[23].toISOString() : String(r[23] || ''),
      targetSheet: String(r[24] || 'audition'),
      companyName: String(r[25] || ''),
      beforeSnapshot: beforeSnap,
      calendarDeletedMeta: r[27] ? String(r[27]) : '',
      revertible: reviewSt === 'applied' && Boolean(appliedId || r[5])
    };
  });
}

function buildSyncQueueRow_(item) {
  const inboxId = item.id || ('INB-' + Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyyMMddHHmmss') + '-' + Utilities.getUuid().substring(0, 8));
  const beforeStr = item.beforeSnapshot
    ? (typeof item.beforeSnapshot === 'string' ? item.beforeSnapshot : JSON.stringify(item.beforeSnapshot))
    : '';
  const calMetaStr = item.calendarDeletedMeta
    ? (typeof item.calendarDeletedMeta === 'string' ? item.calendarDeletedMeta : JSON.stringify(item.calendarDeletedMeta))
    : '';
  const row = [
    inboxId,
    item.source || 'gmail',
    item.externalId || '',
    item.detectedAt || new Date().toISOString(),
    item.changeType || 'create',
    item.matchedAuditionId || '',
    item.talentName || '',
    item.auditionName || '',
    item.type || 'オーディション',
    item.genre || '',
    item.deadline || '',
    item.auditionDate || '',
    item.status || '情報収集',
    item.result || '未定',
    item.nextAction || item.action || '',
    item.notes || '',
    item.confidence !== undefined ? Number(item.confidence) : 0.7,
    item.summary || '',
    String(item.rawSnippet || '').substring(0, 400),
    item.emailSubject || '',
    item.fromAddr || '',
    item.reviewStatus || 'pending',
    item.appliedAuditionId || '',
    item.processedAt || '',
    item.targetSheet || 'audition',
    item.companyName || '',
    beforeStr,
    calMetaStr
  ];
  return {
    row: row,
    saved: Object.assign({}, item, {
      id: inboxId,
      action: row[14],
      nextAction: row[14],
      reviewStatus: row[21],
      targetSheet: row[24],
      companyName: row[25],
      appliedRowId: row[22] || null,
      revertible: row[21] === 'applied' && Boolean(row[22] || row[5])
    })
  };
}

function appendSyncQueueItem_(sheet, item) {
  const built = buildSyncQueueRow_(item);
  const targetRow = sheet.getLastRow() + 1;
  // 締切日(K列)・オーディション日(L列)を文字列書式に固定し、Sheetsの自動Date変換/TZズレを防止
  const dateRange = sheet.getRange(targetRow, 11, 1, 2);
  if (typeof dateRange.setNumberFormat === 'function') dateRange.setNumberFormat('@');
  sheet.getRange(targetRow, 1, 1, AUTO_SYNC_QUEUE_HEADERS.length).setValues([built.row]);
  return built.saved;
}

function appendSyncQueueBatch_(sheet, items) {
  if (!items || items.length === 0) return [];
  const rows = [];
  const savedList = [];
  for (let i = 0; i < items.length; i++) {
    const built = buildSyncQueueRow_(items[i]);
    rows.push(built.row);
    savedList.push(built.saved);
  }
  const startRow = sheet.getLastRow() + 1;
  const dateRange = sheet.getRange(startRow, 11, rows.length, 2);
  if (typeof dateRange.setNumberFormat === 'function') dateRange.setNumberFormat('@');
  sheet.getRange(startRow, 1, rows.length, AUTO_SYNC_QUEUE_HEADERS.length).setValues(rows);
  return savedList;
}

// ============================================================
// ハイブリッド解析エンジン（Gemini API + 日本語ルールフォールバック）
// ============================================================

/**
 * メール署名（特にGATE所属タレント一覧署名）と引用履歴を除去し、最新本文のみ抽出
 */
function stripEmailSignatureAndQuotes_(bodyText) {
  const raw = String(bodyText || '');
  if (!raw) return '';
  const lines = raw.split(/\r?\n/);
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    // 署名ブロック開始・引用ブロック開始で打ち切り
    if (/^(?:◆所属[、,・]サポート一覧|GATE株式会社\s*取締役|-----\s*Original Message\s*-----|On\s+.+wrote:|20\d{2}年\d{1,2}月\d{1,2}日.+[:：]?$|20\d{2}\/\d{1,2}\/\d{1,2}.+wrote:|--\s*$|━{6,}|─{6,}|={8,})/.test(trimmed)) {
      break;
    }
    if (trimmed.indexOf('>') === 0 || trimmed.indexOf('＞') === 0) {
      continue;
    }
    kept.push(line);
  }
  const result = kept.join('\n').trim();
  return result || raw.substring(0, 800);
}
function isNoiseEmail_(subject, fromAddr, bodyText) {
  const subj = String(subject || '');
  const from = String(fromAddr || '').toLowerCase();
  const body = String(bodyText || '').substring(0, 500);

  if (/(入金アラート|年末入金アラート|請求書|領収書|振込完了|メルマガ|配信停止|年間レポート|年末のご挨拶)/.test(subj)) {
    return true;
  }
  if (/^(?:予定のキャンセル|招待|更新された招待|承諾|辞退|仮承諾)[:：]/.test(subj)) {
    return true;
  }
  if (/(actorshome\.jp|noreply@|no-reply@|mailchimp|rsgsv\.net|updates\.)/.test(from) && from.indexOf('onboarding@resend.dev') === -1) {
    return true;
  }
  if (/クラスのご案内|レッスン.*受講料/.test(subj + ' ' + body)) {
    return true;
  }
  return false;
}

function detectTalentsInText_(text) {
  const s = String(text || '');
  const found = [];
  for (let i = 0; i < AUTO_SYNC_ACTIVE_TALENTS.length; i++) {
    const canonical = AUTO_SYNC_ACTIVE_TALENTS[i];
    const aliases = AUTO_SYNC_TALENT_ALIASES[canonical] || [canonical];
    for (let j = 0; j < aliases.length; j++) {
      if (s.indexOf(aliases[j]) !== -1) {
        if (found.indexOf(canonical) === -1) found.push(canonical);
        break;
      }
    }
  }
  return found;
}

function detectGenreFromText_(text) {
  const s = String(text || '');
  if (/ショートドラマ|縦型ドラマ|TikTokドラマ|BUMP|テラードラマ/i.test(s)) return 'ショートドラマ';
  if (/TV-?CM|WEB-?CM|WEBCM|テレビCM|CM|広告|プロモーション|PR動画|グラフィック/i.test(s)) return 'CM';
  if (/映画|劇場版|長編|短編映画|監督映画/i.test(s)) return '映画';
  if (/ドラマ|ABEMAドラマ|連続ドラマ|配信ドラマ|TVドラマ/i.test(s)) return 'ドラマ';
  if (/舞台|公演|ミュージカル|朗読劇/i.test(s)) return '舞台';
  if (/MV|ミュージックビデオ|音楽映像/i.test(s)) return 'MV';
  if (/バラエティ|番組出演/i.test(s)) return 'バラエティ';
  if (/Web|WEB動画|YouTube|SNS/i.test(s)) return 'Web';
  return '';
}

function cleanAuditionNameFromSubjectOrBody_(subject, body) {
  let title = String(subject || '').trim();
  if (title) {
    title = title
      .replace(/^(?:Re|Fwd|FW)[:：\s]+/ig, '')
      .replace(/^【(?:新規案件|キャスト募集|選考結果のご報告|選考結果|オーディション|打診|急募|募集|GATE)】\s*/g, '')
      .replace(/^新しいお問い合わせ[:：\s]*/g, '')
      .replace(/《[^》]*(?:〆切|締切)[^》]*》/g, '')
      .replace(/[（(][^）)]*(?:〆切|締切)[^）)]*[）)]/g, '')
      .replace(/\s*のお知らせ\s*$/g, '')
      .trim();
  }
  if (!title || /WEBサイトより依頼がありました/.test(title)) {
    const m = String(body || '').match(/(?:件名|案件名|作品名|タイトル|企画名)[:：\s]*([^\n\r]{3,60})/);
    if (m) title = m[1].trim();
  }
  if (!title) {
    const firstLine = String(body || '').split(/\r?\n/).map(function(l) { return l.trim(); }).filter(Boolean)[0] || '';
    title = firstLine.substring(0, 60);
  }
  return title.substring(0, 80);
}

function formatMatchedDate_(dMatch) {
  if (!dMatch) return '';
  const now = new Date();
  let y = dMatch[1] ? Number(dMatch[1]) : now.getFullYear();
  const monthNum = Number(dMatch[2]);
  // 11〜12月時点で年省略の1〜2月日付が出た場合は翌年扱い（誤って過去扱い→自動期限切れになるのを防止）
  if (!dMatch[1] && now.getMonth() >= 10 && monthNum <= 2) {
    y = now.getFullYear() + 1;
  }
  const mo = ('0' + monthNum).slice(-2);
  const da = ('0' + Number(dMatch[3])).slice(-2);
  const tm = dMatch[4] ? (' ' + dMatch[4].replace('：', ':')) : '';
  return y + '/' + mo + '/' + da + tm;
}

function extractLabeledDate_(text, labelRe) {
  const s = String(text || '');
  const m = s.match(labelRe);
  if (!m) return '';
  const segment = m[1] || m[0];
  const dMatch = segment.match(/(?:(20\d{2})[\/\-\.年])?(\d{1,2})[\/\-\.月](\d{1,2})日?(?:\s*[（(][月火水木金土日][）)])?(?:\s*(\d{1,2}[:：]\d{2}))?/);
  if (!dMatch) return '';
  return formatMatchedDate_(dMatch);
}

function extractDeadlineFromText_(text) {
  const s = String(text || '');
  // 1. 「締切：1/15 18:00」「応募〆切 2027/01/06」などラベル先行（必ず実日付を要求）
  const afterLabel = extractLabeledDate_(
    s,
    /(?:応募)?(?:〆切|締切|期限)\s*[:：]?\s*((?:20\d{2}[\/\-\.年])?\d{1,2}[\/\-\.月]\d{1,2}日?(?:\s*[（(][月火水木金土日][）)])?(?:\s*\d{1,2}[:：]\d{2})?)/
  );
  if (afterLabel) return afterLabel;
  // 2. 「12/27(日)16:00〆切」「1/6締切」など日付先行（日付トークン＋直後ラベルに厳格制約）
  return extractLabeledDate_(
    s,
    /((?:20\d{2}[\/\-\.年])?\d{1,2}[\/\-\.月]\d{1,2}日?(?:\s*[（(][月火水木金土日][）)])?(?:\s*\d{1,2}[:：]\d{2})?)\s*(?:まで|迄)?\s*(?:〆切|締切)/
  );
}

/**
 * ルールベース日本語オーディション解析（APIキー不要・実メールパターン準拠）
 */
function parseAuditionTextRuleBased_(text, meta) {
  const m = meta || {};
  const subject = String(m.subject || '').trim();
  const fromAddr = String(m.from || '').trim();
  const isSent = Boolean(m.isSent);
  const rawText = stripEmailSignatureAndQuotes_(text);
  const combined = (subject ? subject + '\n' : '') + rawText;

  if (subject && isNoiseEmail_(subject, fromAddr, rawText)) {
    return { relevant: false, parser: 'rules', items: [] };
  }

  const isWebInquiry = /新しいお問い合わせ|WEBサイトより依頼がありました/.test(combined);
  const isNewCastingSubject = subject && !/^(?:Re|Fwd|FW)[:：\s]/i.test(subject) && /(?:【(?:キャスト募集|新規案件|募集|急募)】|俳優募集|キャスト募集|出演者.*募集|ナレーター募集)/.test(subject);
  const isCastingCall = /(?:キャスト募集|俳優募集|新規案件|オーディション|キャスティング|出演者.*募集|ナレーター募集|モデル募集|出演のご相談|打診)/.test(combined);
  const isResultMail = !isNewCastingSubject && /(?:選考結果|オーディション結果|書類選考|書類通過|監督選考|スケジュールをお戻し|見送り|不合格|落選|出演決定|ご出演をお願い)/.test(combined);
  const isSubmissionSent = isSent && /(?:ご提案させていただ|エントリーいたし|応募いたし|プロフィールをお送り|お見送りさせて)/.test(combined);

  const talents = detectTalentsInText_(combined);
  if (!isWebInquiry && !isCastingCall && !isResultMail && !isSubmissionSent && talents.length === 0) {
    return { relevant: false, parser: 'rules', items: [] };
  }
  if (!isWebInquiry && !isCastingCall && !isResultMail && !isSubmissionSent) {
    // タレント名があるだけで案件ワードが一切ない日常メールを除外
    if (!/(?:撮影|本番|仮押さえ|キープ|台本|役柄|ギャラ|出演料|クライアント|制作|監督)/.test(combined)) {
      return { relevant: false, parser: 'rules', items: [] };
    }
  }

  let result = '未定';
  let status = '情報収集';
  let changeType = 'create';
  let confidence = 0.72;
  let type = isWebInquiry || /(?:オファー|出演のご相談|継続参加.*ご相談)/.test(combined) ? 'オファー' : 'オーディション';
  let summary = '';

  const isReject = !isNewCastingSubject && /(?:スケジュールをお戻し|お戻しさせていただ|今回は見送り|見送りとなりました|お見送り|不合格|落選|ご縁がなかった|残念ながら|見送らせて|仮押さえ.*解除|バラシ)/.test(combined);
  const isPass = !isNewCastingSubject && /(?:出演決定|合格|正式に決定|ご出演をお願い(?:いたし|申し上げ|でき)|起用が決定)/.test(combined);
  const isAdvance = !isNewCastingSubject && /(?:監督選考に残|書類通過|書類選考.*通過|二次選考|2次選考|対面AD|対面オーディション|最終選考|オーディションにお進み|オーディションのご案内)/.test(combined);

  if (isReject) {
    result = (isSent || /お見送りさせていただけますと幸い|辞退/.test(combined)) ? '辞退' : '不合格';
    status = '完了';
    changeType = 'result';
    confidence = 0.9;
    summary = result === '辞退' ? '辞退・見送り返信を検知' : '選考見送り・仮押さえ解除（不合格）を検知';
  } else if (isPass) {
    result = '合格';
    status = '受注';
    changeType = 'result';
    confidence = 0.88;
    summary = '合格・出演決定を検知';
  } else if (isAdvance) {
    result = '未定';
    status = '2次以降AD';
    changeType = 'update';
    confidence = 0.85;
    summary = '書類通過・監督選考/次選考進出を検知';
  } else if (isSubmissionSent) {
    result = '未定';
    status = '書類結果待ち';
    changeType = 'update';
    confidence = 0.84;
    summary = 'タレント提案・応募送付済を検知';
  } else if (isWebInquiry) {
    status = '情報収集';
    changeType = 'create';
    confidence = 0.82;
    summary = 'Web問い合わせ（出演相談/オファー）を検知';
  } else {
    status = '情報収集';
    changeType = 'create';
    confidence = 0.74;
    summary = '新規オーディション/キャスト募集を検知';
  }

  const auditionName = cleanAuditionNameFromSubjectOrBody_(subject, rawText);
  const genre = detectGenreFromText_(combined);
  const deadline = extractDeadlineFromText_(combined);
  const auditionDate = extractLabeledDate_(combined, /(?:オーディション日?|AD日?|撮影(?:日|候補日)?|本番日?|候補日)\s*[:：]?\s*([^\n\r]{3,40})/);

  let nextAction = '';
  if (result === '不合格' || result === '辞退') {
    nextAction = '選考終了（カレンダー仮予定クリーンアップ対象）';
  } else if (result === '合格') {
    nextAction = '出演条件・本番スケジュール確定';
  } else if (status === '2次以降AD') {
    nextAction = '次選考/AD日程確認・タレント共有';
  } else if (status === '書類結果待ち') {
    nextAction = '書類選考結果待ち';
  } else {
    nextAction = deadline ? ('募集要項確認・応募検討（〆' + deadline + '）') : '募集要項確認・応募検討';
  }

  const snippet = rawText.replace(/\s+/g, ' ').substring(0, 260);
  const notesLines = [];
  if (fromAddr) notesLines.push('【送信元】' + fromAddr);
  if (subject) notesLines.push('【件名】' + subject);
  if (snippet) notesLines.push(snippet);
  const notes = notesLines.join('\n').substring(0, 600);

  const targetList = talents.length > 0 ? talents : [''];
  const items = targetList.map(function(tName) {
    return {
      talentName: tName,
      auditionName: auditionName,
      type: type,
      genre: genre,
      deadline: deadline,
      auditionDate: auditionDate,
      status: status,
      result: result,
      action: nextAction,
      nextAction: nextAction,
      notes: notes,
      changeType: changeType,
      confidence: confidence,
      summary: (tName ? (tName + ': ') : '') + summary
    };
  });

  return { relevant: true, parser: 'rules', items: items };
}

/**
 * Gemini API による高精度構造化解析（GEMINI_API_KEY設定時のみ呼出）
 */
function callGeminiAuditionParser_(text, meta) {
  const apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!apiKey) return null;

  const m = meta || {};
  const prompt = [
    'あなたは芸能事務所「GATE株式会社」のマネージャー支援AIです。',
    '以下のメール/打診テキストが「タレントのオーディション・キャスティング・出演オファー・選考結果（通過/合格/不合格/見送り/辞退）」に関連するか判定し、厳密なJSONのみで返してください。Markdownフェンスや解説文は不要です。',
    '',
    '【在籍タレント一覧（正規表記）】',
    AUTO_SYNC_ACTIVE_TALENTS.join('、'),
    '',
    '【業界用語ルール】',
    '- 「スケジュールをお戻し」「お見送り」「ご縁がなかった」「バラシ」「仮押さえ解除」は result="不合格", status="完了", changeType="result"。',
    '- 弊社側から断った場合は result="辞退", status="完了", changeType="result"。',
    '- 「監督選考に残っております」「書類通過」「二次」「対面AD」は status="2次以降AD", result="未定", changeType="update"。',
    '- 「出演決定」「合格」「ご出演をお願い」は status="受注", result="合格", changeType="result"。',
    '- 1通に複数タレント（例: 中塚智と谷口彩菜）が登場する場合は items 配列にタレントごとの要素へ分割する。',
    '- 入金アラート、請求書、レッスン案内、カレンダー自動通知、メルマガ、年末挨拶のみは relevant=false。',
    '',
    '【出力JSON形式】',
    '{"relevant":true,"items":[{"talentName":"在籍タレント名または空文字","auditionName":"簡潔な案件名","type":"オーディション|オファー|レギュラー|イベント|撮影|その他","genre":"映画|ドラマ|舞台|CM|MV|Web|広告|ショートドラマ|バラエティ|空文字","deadline":"yyyy/MM/dd または yyyy/MM/dd HH:mm または空文字","auditionDate":"日付/期間または空文字","status":"情報収集|応募準備|書類結果待ち|2次以降AD|結果待ち|受注|完了","result":"未定|合格|不合格|辞退","nextAction":"次のアクション要約","notes":"制作会社・条件・役柄等の要点","changeType":"create|update|result","confidence":0.85,"summary":"変化点の1行要約"}]}',
    '',
    '【入力情報】',
    '件名: ' + String(m.subject || ''),
    '送信元: ' + String(m.from || ''),
    '日時: ' + String(m.date || ''),
    '自社送信メールか: ' + (m.isSent ? 'はい' : 'いいえ'),
    '本文:',
    String(text || '').substring(0, 3500)
  ].join('\n');

  const models = ['gemini-2.0-flash', 'gemini-1.5-flash'];
  for (let i = 0; i < models.length; i++) {
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + models[i] + ':generateContent?key=' + apiKey;
    try {
      const res = UrlFetchApp.fetch(url, {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.1, responseMimeType: 'application/json' }
        }),
        muteHttpExceptions: true
      });
      if (res.getResponseCode() !== 200) continue;
      const body = JSON.parse(res.getContentText());
      const raw = body && body.candidates && body.candidates[0] && body.candidates[0].content && body.candidates[0].content.parts && body.candidates[0].content.parts[0] && body.candidates[0].content.parts[0].text;
      if (!raw) continue;
      const cleaned = String(raw).replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
      const parsed = JSON.parse(cleaned);
      if (parsed && typeof parsed.relevant === 'boolean') {
        const items = Array.isArray(parsed.items) ? parsed.items.map(function(it) {
          const tName = it.talentName ? normalizeTalentName(it.talentName) : '';
          const resVal = it.result || '未定';
          const stVal = isRejectionResult_(resVal) ? '完了' : (it.status || '情報収集');
          const actVal = it.nextAction || it.action || '';
          return {
            talentName: tName,
            auditionName: String(it.auditionName || '').trim(),
            type: it.type || 'オーディション',
            genre: it.genre || '',
            deadline: it.deadline || '',
            auditionDate: it.auditionDate || '',
            status: stVal,
            result: resVal,
            action: actVal,
            nextAction: actVal,
            notes: it.notes || '',
            changeType: it.changeType || (isRejectionResult_(resVal) || resVal === '合格' ? 'result' : 'create'),
            confidence: Number(it.confidence) || 0.8,
            summary: it.summary || ''
          };
        }) : [];
        return { relevant: parsed.relevant, parser: 'gemini', items: items };
      }
    } catch (err) {
      Logger.log('Gemini parser fallback (' + models[i] + '): ' + err.message);
    }
  }
  return null;
}

function parseAuditionText_(text, meta) {
  const m = meta || {};
  const cleanedText = stripEmailSignatureAndQuotes_(text);
  if (m.subject && isNoiseEmail_(m.subject, m.from, cleanedText)) {
    return { relevant: false, parser: 'rules', items: [] };
  }
  if (m.useGemini !== false) {
    const geminiRes = callGeminiAuditionParser_(cleanedText, m);
    if (geminiRes) return geminiRes;
  }
  return parseAuditionTextRuleBased_(cleanedText, m);
}

// ============================================================
// Gmail 自動同期 & フォーム回答シート補完スキャン
// ============================================================
function getAutoSyncTriggerActive_() {
  try {
    const triggers = ScriptApp.getProjectTriggers();
    for (let i = 0; i < triggers.length; i++) {
      const fn = triggers[i].getHandlerFunction();
      if (fn === 'syncGmailAuditions' || fn === 'syncZeroTouchScheduled') return true;
    }
  } catch (err) {
    // 権限未付与時などはfalse
  }
  return false;
}

function syncGmailAuditions(options) {
  // 既存の15分トリガー（syncGmailAuditions登録済）から直接呼ばれた場合は、
  // 再設定不要で自動的に全5ソースのゼロタッチ同期（syncZeroTouchAll_）へ委譲する
  const isTimeTriggerOrBareCall = (!options || Boolean(options.triggerUid) || (options.year !== undefined && options.day !== undefined));
  if (isTimeTriggerOrBareCall && typeof syncZeroTouchAll_ === 'function') {
    return syncZeroTouchAll_({ days: 7, maxThreads: 20, maxDurationMs: 180000 });
  }
  const opts = options || {};
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);

  try {
    const startedMs = Date.now();
    const ss = getTargetSpreadsheet_();
    const audSheet = ss.getSheetByName(SHEET_NAME);
    const cachedAudValues = (audSheet && audSheet.getLastRow() > 1)
      ? audSheet.getRange(2, 1, audSheet.getLastRow() - 1, 17).getValues()
      : [];
    const queueSheet = getOrCreateSyncQueueSheet_();
    const existingRows = readSyncQueueRows_(queueSheet);
    const processedExternalIds = {};
    const processedBaseMsgIds = {};
    existingRows.forEach(function(r) {
      if (r.externalId) {
        processedExternalIds[r.externalId] = true;
        if (r.source === 'gmail' || r.externalId.indexOf('#') !== -1) {
          processedBaseMsgIds[r.externalId.split('#')[0]] = true;
        }
      }
    });

    const days = Math.min(Math.max(Number(opts.days) || 7, 1), 60);
    const maxThreads = Number(opts.maxThreads) || (days > 7 ? 35 : 20);
    const maxDurationMs = Number(opts.maxDurationMs) || 120000;
    const cutoffDate = new Date(Date.now() - (days + 1) * 86400000);
    const props = PropertiesService.getScriptProperties();
    const autoApplyMode = String(props.getProperty('AUTO_APPLY_MODE') || 'smart').trim();

    let myEmail = '';
    try { myEmail = String(Session.getActiveUser().getEmail() || '').toLowerCase(); } catch (e) {}

    const query = 'newer_than:' + days + 'd -category:promotions -category:social -label:08メルマガ ' +
      '(オーディション OR キャスティング OR 応募 OR 選考 OR 書類通過 OR 見送り OR 不合格 OR 落選 OR スケジュールをお戻し OR キャスト募集 OR 新規案件 OR 俳優募集 OR 打診 OR お問い合わせ OR 出演のご相談)';

    let emailsScanned = 0;
    let autoApplied = 0;
    let pendingAdded = 0;
    const entriesToBatchWrite = [];
    const matchedSnapshots = [];

    if (typeof GmailApp !== 'undefined') {
      const threads = GmailApp.search(query, 0, maxThreads);
      for (let t = 0; t < threads.length; t++) {
        if (Date.now() - startedMs > maxDurationMs) break;
        const allMessages = threads[t].getMessages();
        // 直近期間内のメッセージのみ対象（過去スレッド全履歴の大量展開を防止）
        const recentMessages = allMessages.filter(function(msg) {
          const d = msg.getDate();
          return !d || d >= cutoffDate;
        });
        const targetMessages = (recentMessages.length > 0 ? recentMessages : allMessages.slice(-1)).slice(-2);

        for (let m = 0; m < targetMessages.length; m++) {
          if (Date.now() - startedMs > maxDurationMs) break;
          const msg = targetMessages[m];
          const msgId = String(msg.getId());
          if (processedExternalIds[msgId] || processedBaseMsgIds[msgId]) continue;

          emailsScanned++;
          processedBaseMsgIds[msgId] = true;
          const subject = String(msg.getSubject() || '');
          const fromAddr = String(msg.getFrom() || '');
          const toAddr = typeof msg.getTo === 'function' ? String(msg.getTo() || '') : '';
          const ccAddr = typeof msg.getCc === 'function' ? String(msg.getCc() || '') : '';
          const contactEmails = extractEmailsFromText_(fromAddr + ' ' + toAddr + ' ' + ccAddr);
          const msgDate = msg.getDate();
          const bodyText = stripEmailSignatureAndQuotes_(String(msg.getPlainBody() || '').substring(0, 4000));
          const isSent = myEmail ? fromAddr.toLowerCase().indexOf(myEmail) !== -1 : false;

          let parsed = parseAuditionText_(bodyText, {
            subject: subject,
            from: fromAddr,
            to: toAddr,
            date: msgDate ? Utilities.formatDate(msgDate, 'Asia/Tokyo', 'yyyy/MM/dd HH:mm') : '',
            isSent: isSent
          });

          // 送信済みメールが「応募準備」案件（備考の窓口メール一致等）に該当する場合は書類提出完了を検知
          if (isSent && (!parsed || !parsed.relevant || !parsed.items || parsed.items.length === 0)) {
            const sentMatch = findMatchingAuditionRow_(audSheet, {
              talentName: detectTalentsInText_(subject + '\n' + bodyText)[0] || '',
              auditionName: cleanAuditionNameFromSubjectOrBody_(subject, bodyText),
              contactEmails: contactEmails
            }, cachedAudValues);
            if (sentMatch && String(sentMatch.rowValues[7] || '').trim() === '応募準備') {
              parsed = {
                relevant: true,
                parser: 'rules',
                items: [{
                  talentName: String(sentMatch.rowValues[1] || ''),
                  auditionName: String(sentMatch.rowValues[3] || ''),
                  type: String(sentMatch.rowValues[2] || 'オーディション'),
                  genre: String(sentMatch.rowValues[4] || ''),
                  deadline: '',
                  auditionDate: '',
                  status: '書類結果待ち',
                  result: '未定',
                  action: '応募メール送信完了済 → 書類結果待ち',
                  nextAction: '応募メール送信完了済 → 書類結果待ち',
                  notes: '【送信先】' + toAddr + '\n【件名】' + subject + '\n' + bodyText.replace(/\s+/g, ' ').substring(0, 260),
                  changeType: 'update',
                  confidence: 0.9,
                  summary: String(sentMatch.rowValues[1] || '') + ': 応募メール送信完了を検知（応募準備 → 書類結果待ち）'
                }]
              };
            }
          }

          if (!parsed || !parsed.relevant || !parsed.items || parsed.items.length === 0) {
            continue;
          }

          for (let k = 0; k < parsed.items.length; k++) {
            const item = Object.assign({}, parsed.items[k]);
            const extId = parsed.items.length > 1 ? (msgId + '#' + (item.talentName || k)) : msgId;
            if (processedExternalIds[extId]) continue;
            processedExternalIds[extId] = true;

            const matched = audSheet ? findMatchingAuditionRow_(audSheet, {
              talentName: item.talentName,
              auditionName: item.auditionName,
              contactEmails: contactEmails
            }, cachedAudValues) : null;

            // 送信済メールが「応募準備」の既存行にマッチし、辞退/通過結果でなければ「書類結果待ち」更新に昇格
            if (isSent && matched && String(matched.rowValues[7] || '').trim() === '応募準備' &&
                !isRejectionResult_(item.result) && item.result !== '合格' && item.status !== '2次以降AD' && item.status !== '結果待ち') {
              item.status = '書類結果待ち';
              item.changeType = 'update';
              item.talentName = item.talentName || String(matched.rowValues[1] || '');
              item.auditionName = String(matched.rowValues[3] || item.auditionName);
              item.nextAction = '応募メール送信完了済 → 書類結果待ち';
              item.action = item.nextAction;
              item.confidence = Math.max(Number(item.confidence) || 0, 0.9);
              item.summary = (item.talentName ? (item.talentName + ': ') : '') + '応募メール送信完了を検知（応募準備 → 書類結果待ち）';
            }

            const queueEntry = {
              source: 'gmail',
              externalId: extId,
              detectedAt: msgDate ? msgDate.toISOString() : new Date().toISOString(),
              changeType: matched ? (item.changeType === 'result' ? 'result' : 'update') : item.changeType,
              matchedAuditionId: matched ? String(matched.id) : null,
              talentName: item.talentName,
              auditionName: item.auditionName,
              type: item.type,
              genre: item.genre,
              deadline: item.deadline,
              auditionDate: item.auditionDate,
              status: item.status,
              result: item.result,
              nextAction: item.nextAction,
              notes: item.notes,
              confidence: item.confidence,
              summary: item.summary,
              rawSnippet: bodyText.replace(/\s+/g, ' ').substring(0, 300),
              emailSubject: subject,
              fromAddr: fromAddr,
              reviewStatus: 'pending'
            };

            const shouldAutoApply = Boolean(matched) && (
              (autoApplyMode === 'smart' && (
                (item.changeType === 'result' && item.confidence >= 0.88) ||
                (item.changeType === 'update' && item.confidence >= 0.84)
              )) ||
              (autoApplyMode === 'high_confidence' && item.confidence >= 0.88 && item.changeType === 'result')
            );
            if (shouldAutoApply) {
              const beforeSnap = buildAuditionSnapshot_(matched.rowValues);
              const noteTag = '[自動:Gmail] ' + (item.summary || subject);
              const mergedNotes = typeof appendUniqueNote_ === 'function'
                ? appendUniqueNote_(matched.rowValues[11], noteTag)
                : (String(matched.rowValues[11] || '') ? String(matched.rowValues[11]) + '\n' + noteTag : noteTag);
              const upRes = upsertAuditionRecord_({
                id: matched.id,
                talentName: item.talentName,
                auditionName: item.auditionName,
                status: item.status,
                result: item.result,
                nextAction: item.nextAction,
                notes: mergedNotes
              }, { skipLock: true, syncCalendar: true });
              queueEntry.source = isSent ? 'gmail_sent' : 'gmail';
              queueEntry.targetSheet = 'audition';
              queueEntry.reviewStatus = 'applied';
              queueEntry.appliedAuditionId = String(upRes.id);
              queueEntry.processedAt = new Date().toISOString();
              queueEntry.beforeSnapshot = JSON.stringify(beforeSnap);
              if (upRes.calendarResult && upRes.calendarCleaned > 0) {
                queueEntry.calendarDeletedMeta = JSON.stringify(upRes.calendarResult);
              }
              autoApplied++;
            } else {
              queueEntry.source = isSent ? 'gmail_sent' : 'gmail';
              queueEntry.targetSheet = 'audition';
              pendingAdded++;
            }

            entriesToBatchWrite.push(queueEntry);
            matchedSnapshots.push(matched ? buildAuditionSnapshot_(matched.rowValues) : null);
          }
        }
      }
    }

    const newlyQueuedItems = appendSyncQueueBatch_(queueSheet, entriesToBatchWrite).map(function(saved, idx) {
      if (matchedSnapshots[idx]) saved.existingSnapshot = matchedSnapshots[idx];
      return saved;
    });

    // フォーム回答シートの未処理行も併せて同期
    const formRes = syncFormResponseSheets_(ss, audSheet, queueSheet, processedExternalIds);
    autoApplied += formRes.autoApplied;
    pendingAdded += formRes.pendingAdded;

    const allAfter = readSyncQueueRows_(queueSheet);
    const pendingCount = allAfter.filter(function(r) { return r.reviewStatus === 'pending'; }).length;
    const syncedAt = new Date().toISOString();
    const lastSummary = {
      emailsScanned: emailsScanned,
      formsScanned: formRes.formsScanned,
      created: formRes.created,
      updated: autoApplied,
      pending: pendingAdded
    };

    props.setProperty('LAST_SYNC_AT', syncedAt);
    props.setProperty('LAST_SYNC_SUMMARY', JSON.stringify(lastSummary));

    return {
      success: true,
      syncedAt: syncedAt,
      emailsScanned: emailsScanned,
      formsScanned: formRes.formsScanned,
      autoApplied: autoApplied,
      pendingAdded: pendingAdded,
      pendingCount: pendingCount,
      items: newlyQueuedItems
    };
  } finally {
    lock.releaseLock();
  }
}

// ============================================================
// Googleフォーム連携（onAuditionFormSubmit + シート補完スキャン）
// ============================================================
function mapFormNamedValuesToRecord_(namedValues) {
  function pick(keys) {
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (namedValues[k] !== undefined && namedValues[k] !== null) {
        const v = Array.isArray(namedValues[k]) ? namedValues[k].join(', ') : String(namedValues[k]);
        if (v.trim() !== '') return v.trim();
      }
    }
    return '';
  }

  const talentRaw = pick(['タレント名', 'タレント', '対象タレント', 'talentName', 'talent']);
  const auditionName = pick(['オーディション名', '案件名', '作品名', 'タイトル', 'auditionName']);
  const result = pick(['結果', '合否', 'result']) || '未定';
  const rawStatus = pick(['ステータス', '状況', 'status']) || '情報収集';
  const status = isRejectionResult_(result) ? '完了' : rawStatus;
  const nextAction = pick(['アクション', '次回アクション', '対応内容', 'nextAction', 'action']);

  return {
    id: pick(['ID', '案件ID', 'id']),
    talentName: normalizeTalentName(talentRaw),
    type: pick(['案件種別', '種別', 'type']) || 'オーディション',
    auditionName: auditionName,
    genre: pick(['ジャンル', 'genre']),
    deadline: pick(['締切日', '締切', '〆切', 'deadline']),
    auditionDate: pick(['オーディション日', 'AD日', '候補日', '日程', '撮影日', 'auditionDate']),
    status: status,
    owner: pick(['対応者', '担当者', 'owner']) || 'マネージャー',
    nextAction: nextAction,
    result: result,
    notes: pick(['備考', 'メモ', '詳細', 'notes']),
    fileUrl: pick(['資料リンク', '資料URL', 'URL', 'fileUrl']),
    resultDate: pick(['結果発表', '結果発表日', 'resultDate']),
    releaseDate: pick(['公開日', 'OA日', 'releaseDate']),
    timestamp: pick(['タイムスタンプ', 'Timestamp', '送信日時'])
  };
}

/**
 * Googleフォーム送信トリガー用ハンドラ（Code.js の onFormSubmit との衝突回避名）
 */
function onAuditionFormSubmit(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (!e || !e.namedValues) return { success: false, error: 'no form event data' };
    const record = mapFormNamedValuesToRecord_(e.namedValues);
    if (!record.talentName && !record.auditionName) {
      return { success: false, skipped: true, reason: 'not an audition form payload' };
    }

    const ss = getTargetSpreadsheet_();
    const audSheet = ss.getSheetByName(SHEET_NAME);
    const queueSheet = getOrCreateSyncQueueSheet_();
    const existingRows = readSyncQueueRows_(queueSheet);

    const extId = 'form_' + String(record.timestamp || new Date().toISOString()) + '_' + record.talentName + '_' + record.auditionName;
    for (let i = 0; i < existingRows.length; i++) {
      if (existingRows[i].externalId === extId) {
        return { success: true, deduplicated: true };
      }
    }

    const matched = audSheet ? findMatchingAuditionRow_(audSheet, record) : null;
    const formMode = String(PropertiesService.getScriptProperties().getProperty('FORM_AUTO_APPLY') || 'true').trim();

    if (formMode === 'review' || formMode === 'false') {
      const queued = appendSyncQueueItem_(queueSheet, {
        source: 'form',
        externalId: extId,
        detectedAt: new Date().toISOString(),
        changeType: matched ? (isRejectionResult_(record.result) || record.result === '合格' ? 'result' : 'update') : 'create',
        matchedAuditionId: matched ? String(matched.id) : null,
        talentName: record.talentName,
        auditionName: record.auditionName,
        type: record.type,
        genre: record.genre,
        deadline: record.deadline,
        auditionDate: record.auditionDate,
        status: record.status,
        result: record.result,
        nextAction: record.nextAction,
        notes: record.notes,
        confidence: 1.0,
        summary: 'フォーム送信（承認待ち）',
        rawSnippet: record.notes || record.auditionName,
        reviewStatus: 'pending'
      });
      return { success: true, queued: true, inboxId: queued.id };
    }

    const upRes = upsertAuditionRecord_(record, { skipLock: true, syncCalendar: true });
    appendSyncQueueItem_(queueSheet, {
      source: 'form',
      externalId: extId,
      detectedAt: new Date().toISOString(),
      changeType: upRes.updated ? (isRejectionResult_(record.result) ? 'result' : 'update') : 'create',
      matchedAuditionId: matched ? String(matched.id) : String(upRes.id),
      talentName: record.talentName,
      auditionName: record.auditionName,
      type: record.type,
      genre: record.genre,
      deadline: record.deadline,
      auditionDate: record.auditionDate,
      status: upRes.status,
      result: upRes.result,
      nextAction: record.nextAction,
      notes: record.notes,
      confidence: 1.0,
      summary: upRes.updated ? 'フォーム入力から既存案件を自動更新' : 'フォーム入力から新規案件を自動登録',
      rawSnippet: record.notes || record.auditionName,
      reviewStatus: 'applied',
      appliedAuditionId: String(upRes.id),
      processedAt: new Date().toISOString()
    });
    return upRes;
  } finally {
    lock.releaseLock();
  }
}

function syncFormResponseSheets_(ss, audSheet, queueSheet, processedExternalIds) {
  let formsScanned = 0;
  let autoApplied = 0;
  let pendingAdded = 0;
  let created = 0;

  for (let c = 0; c < AUTO_SYNC_FORM_SHEET_CANDIDATES.length; c++) {
    const fSheet = ss.getSheetByName(AUTO_SYNC_FORM_SHEET_CANDIDATES[c]);
    if (!fSheet || fSheet.getLastRow() <= 1) continue;

    const vals = fSheet.getDataRange().getValues();
    const headers = vals[0].map(function(h) { return String(h || '').trim(); });
    for (let r = 1; r < vals.length; r++) {
      const named = {};
      for (let col = 0; col < headers.length; col++) {
        if (headers[col]) named[headers[col]] = [String(vals[r][col] || '')];
      }
      const record = mapFormNamedValuesToRecord_(named);
      if (!record.talentName && !record.auditionName) continue;

      const extId = 'form_' + String(record.timestamp || ('row' + (r + 1))) + '_' + record.talentName + '_' + record.auditionName;
      if (processedExternalIds[extId]) continue;
      processedExternalIds[extId] = true;
      formsScanned++;

      const matched = audSheet ? findMatchingAuditionRow_(audSheet, record) : null;
      const formMode = String(PropertiesService.getScriptProperties().getProperty('FORM_AUTO_APPLY') || 'true').trim();

      if (formMode === 'review' || formMode === 'false') {
        pendingAdded++;
        appendSyncQueueItem_(queueSheet, {
          source: 'form',
          externalId: extId,
          detectedAt: new Date().toISOString(),
          changeType: matched ? (isRejectionResult_(record.result) || record.result === '合格' ? 'result' : 'update') : 'create',
          matchedAuditionId: matched ? String(matched.id) : null,
          talentName: record.talentName,
          auditionName: record.auditionName,
          type: record.type,
          genre: record.genre,
          deadline: record.deadline,
          auditionDate: record.auditionDate,
          status: record.status,
          result: record.result,
          nextAction: record.nextAction,
          notes: record.notes,
          confidence: 1.0,
          summary: 'フォーム回答シート（承認待ち）',
          rawSnippet: record.notes || record.auditionName,
          reviewStatus: 'pending'
        });
        continue;
      }

      const upRes = upsertAuditionRecord_(record, { skipLock: true, syncCalendar: true });
      autoApplied++;
      if (upRes.created) created++;

      appendSyncQueueItem_(queueSheet, {
        source: 'form',
        externalId: extId,
        detectedAt: new Date().toISOString(),
        changeType: upRes.updated ? (isRejectionResult_(record.result) ? 'result' : 'update') : 'create',
        matchedAuditionId: matched ? String(matched.id) : String(upRes.id),
        talentName: record.talentName,
        auditionName: record.auditionName,
        type: record.type,
        genre: record.genre,
        deadline: record.deadline,
        auditionDate: record.auditionDate,
        status: upRes.status,
        result: upRes.result,
        nextAction: record.nextAction,
        notes: record.notes,
        confidence: 1.0,
        summary: upRes.updated ? 'フォーム回答シートから自動更新' : 'フォーム回答シートから自動登録',
        rawSnippet: record.notes || record.auditionName,
        reviewStatus: 'applied',
        appliedAuditionId: String(upRes.id),
        processedAt: new Date().toISOString()
      });
    }
  }
  return { formsScanned: formsScanned, autoApplied: autoApplied, pendingAdded: pendingAdded, created: created };
}

// ============================================================
// WebApp API ハンドラ群（doGet / doPost から呼び出し）
// ============================================================
function getSyncStatusPayload_() {
  const props = PropertiesService.getScriptProperties();
  const lastSyncedAt = props.getProperty('LAST_SYNC_AT') || null;
  const autoApplyMode = String(props.getProperty('AUTO_APPLY_MODE') || 'smart').trim();
  let lastSummary = { emailsScanned: 0, formsScanned: 0, created: 0, updated: 0, pending: 0 };
  try {
    const raw = props.getProperty('LAST_SYNC_SUMMARY');
    if (raw) lastSummary = Object.assign(lastSummary, JSON.parse(raw));
  } catch (e) {}

  const ss = getTargetSpreadsheet_();
  const queueSheet = ss.getSheetByName(AUTO_SYNC_QUEUE_SHEET);
  const rows = queueSheet ? readSyncQueueRows_(queueSheet) : [];
  let pendingCount = 0;
  let appliedCount = 0;
  let dismissedCount = 0;
  let expiredCount = 0;

  const srcStats = {
    gmail: { active: true, lastAt: lastSyncedAt, count: 0 },
    calendar: { active: true, lastAt: lastSyncedAt, count: 0 },
    sales: { active: true, lastAt: lastSyncedAt, count: 0 },
    agentHub: { active: Boolean(props.getProperty('GITHUB_TOKEN')), configured: Boolean(props.getProperty('GITHUB_TOKEN')), lastAt: props.getProperty('LAST_AGENT_HUB_AT') || null, count: 0 },
    autoExpire: { active: true, lastAt: props.getProperty('LAST_EXPIRE_AT') || null, closedCount: 0 }
  };

  const recentAppliedAll = [];
  rows.forEach(function(r) {
    if (r.reviewStatus === 'pending') pendingCount++;
    else if (r.reviewStatus === 'applied') {
      appliedCount++;
      recentAppliedAll.push(r);
      if (r.source === 'auto_expire') {
        expiredCount++;
        srcStats.autoExpire.closedCount++;
      } else if (r.targetSheet === 'sales_attack') {
        srcStats.sales.count++;
        if (r.source === 'calendar') srcStats.calendar.count++;
        else if (r.source === 'gmail' || r.source === 'gmail_sent' || r.source === 'gmail_draft') srcStats.gmail.count++;
      } else if (r.source === 'calendar') {
        srcStats.calendar.count++;
      } else if (r.source === 'agent_hub') {
        srcStats.agentHub.count++;
      } else if (r.source === 'gmail' || r.source === 'gmail_sent' || r.source === 'gmail_draft') {
        srcStats.gmail.count++;
      }
    } else if (r.reviewStatus === 'dismissed') {
      dismissedCount++;
    }
  });

  recentAppliedAll.sort(function(a, b) {
    return String(b.processedAt || b.detectedAt).localeCompare(String(a.processedAt || a.detectedAt));
  });

  return {
    success: true,
    lastSyncedAt: lastSyncedAt,
    autoSyncEnabled: getAutoSyncTriggerActive_(),
    autoApplyMode: autoApplyMode,
    pendingCount: pendingCount,
    appliedCount: appliedCount,
    dismissedCount: dismissedCount,
    expiredCount: expiredCount,
    lastSummary: lastSummary,
    sources: srcStats,
    recentApplied: recentAppliedAll.slice(0, 8)
  };
}

function getInboxPayload_(statusFilter, sourceFilter, targetFilter) {
  const filter = String(statusFilter || 'pending').trim().toLowerCase();
  const srcFilter = String(sourceFilter || 'all').trim().toLowerCase();
  const tgtFilter = String(targetFilter || 'all').trim().toLowerCase();
  const ss = getTargetSpreadsheet_();
  const queueSheet = getOrCreateSyncQueueSheet_();
  const audSheet = ss.getSheetByName(SHEET_NAME);
  const rows = readSyncQueueRows_(queueSheet);

  const counts = { pending: 0, applied: 0, dismissed: 0, expired: 0, reverted: 0 };
  rows.forEach(function(r) {
    if (r.reviewStatus === 'pending') counts.pending++;
    else if (r.reviewStatus === 'applied') {
      counts.applied++;
      if (r.source === 'auto_expire') counts.expired++;
    } else if (r.reviewStatus === 'dismissed') counts.dismissed++;
    else if (r.reviewStatus === 'reverted') counts.reverted++;
  });

  const filtered = rows.filter(function(r) {
    if (filter === 'expired') {
      if (!(r.source === 'auto_expire' && r.reviewStatus === 'applied')) return false;
    } else if (filter !== 'all') {
      if (r.reviewStatus !== filter) return false;
    }
    if (srcFilter && srcFilter !== 'all') {
      if (srcFilter === 'gmail') {
        if (['gmail', 'gmail_sent', 'gmail_draft'].indexOf(r.source) === -1) return false;
      } else if (srcFilter === 'sales') {
        if (r.targetSheet !== 'sales_attack') return false;
      } else if (r.source !== srcFilter) {
        return false;
      }
    }
    if (tgtFilter && tgtFilter !== 'all') {
      if (r.targetSheet !== tgtFilter) return false;
    }
    return true;
  });

  filtered.sort(function(a, b) {
    return String(b.processedAt || b.detectedAt).localeCompare(String(a.processedAt || a.detectedAt));
  });

  // オーディションシートを1回だけ一括読込（N+1 RPC解消）
  const cachedAudValues = (audSheet && audSheet.getLastRow() > 1)
    ? audSheet.getRange(2, 1, audSheet.getLastRow() - 1, 17).getValues()
    : [];

  const items = filtered.slice(0, 100).map(function(r) {
    let existingSnapshot = null;
    if (r.targetSheet !== 'sales_attack' && cachedAudValues.length > 0 && (r.matchedAuditionId || (r.talentName && r.auditionName))) {
      const m = findMatchingAuditionRow_(audSheet, {
        id: r.matchedAuditionId,
        talentName: r.talentName,
        auditionName: r.auditionName
      }, cachedAudValues);
      if (m) existingSnapshot = buildAuditionSnapshot_(m.rowValues);
    }
    return Object.assign({}, r, { existingSnapshot: existingSnapshot });
  });

  return {
    success: true,
    counts: counts,
    items: items
  };
}

function handleSyncNow_(data) {
  const days = Math.min(Math.max(Number(data && data.days) || 7, 1), 60);
  if (typeof syncZeroTouchAll_ === 'function') {
    return syncZeroTouchAll_({
      days: days,
      sources: data && data.sources ? data.sources : null,
      maxThreads: data && data.maxThreads ? Number(data.maxThreads) : (days > 7 ? 30 : 15),
      maxDurationMs: data && data.maxDurationMs ? Number(data.maxDurationMs) : (days > 7 ? 24000 : 20000)
    });
  }
  return syncGmailAuditions({
    days: days,
    maxThreads: data && data.maxThreads ? Number(data.maxThreads) : (days > 7 ? 35 : 15),
    maxDurationMs: data && data.maxDurationMs ? Number(data.maxDurationMs) : (days > 7 ? 24000 : 20000)
  });
}

function handleInboxAction_(data) {
  const decision = String(data.decision || '').trim().toLowerCase();
  if (decision !== 'approve' && decision !== 'dismiss' && decision !== 'revert') {
    return { success: false, error: 'decision must be approve, dismiss, or revert' };
  }

  const targetIds = Array.isArray(data.inboxIds) && data.inboxIds.length > 0
    ? data.inboxIds.map(String)
    : (data.inboxId ? [String(data.inboxId)] : []);

  if (targetIds.length === 0) {
    return { success: false, error: 'inboxId or inboxIds is required' };
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const queueSheet = getOrCreateSyncQueueSheet_();
    const rows = readSyncQueueRows_(queueSheet);
    const byId = {};
    rows.forEach(function(r) { byId[r.id] = r; });

    const overrides = data.overrides || {};
    const syncCalendar = data.syncCalendar !== false;
    const nowIso = new Date().toISOString();
    const results = [];

    for (let i = 0; i < targetIds.length; i++) {
      const id = targetIds[i];
      const item = byId[id];
      if (!item) {
        results.push({ success: false, inboxId: id, error: 'inboxId not found' });
        continue;
      }

      if (decision === 'dismiss') {
        queueSheet.getRange(item.rowIndex, 22).setValue('dismissed');
        queueSheet.getRange(item.rowIndex, 24).setValue(nowIso);
        results.push({ success: true, inboxId: id, decision: 'dismiss' });
        continue;
      }

      if (decision === 'revert') {
        if (item.reviewStatus === 'reverted') {
          results.push({ success: true, inboxId: id, decision: 'revert', alreadyReverted: true });
          continue;
        }
        const revRes = revertInboxQueueItem_(queueSheet, item);
        results.push(revRes);
        continue;
      }

      // 既に承認反映済みの項目を再承認して手動編集を上書きする事故を防止（force指定時のみ再適用）
      if (item.reviewStatus === 'applied' && !data.force) {
        results.push({
          success: true,
          inboxId: id,
          decision: 'approve',
          auditionId: item.appliedAuditionId || item.matchedAuditionId || null,
          alreadyApplied: true,
          updated: false,
          created: false,
          calendarCleaned: 0
        });
        continue;
      }

      // 営業アタック項目の承認
      if (item.targetSheet === 'sales_attack') {
        const upSales = upsertSalesAttackRecord_({
          id: overrides.id !== undefined ? overrides.id : (item.matchedAuditionId || ''),
          companyName: overrides.companyName !== undefined ? overrides.companyName : (item.companyName || item.auditionName),
          companyType: overrides.companyType !== undefined ? overrides.companyType : (item.genre || '制作会社'),
          contactName: overrides.contactName !== undefined ? overrides.contactName : '',
          contactInfo: overrides.contactInfo !== undefined ? overrides.contactInfo : item.fromAddr,
          status: overrides.status !== undefined ? overrides.status : item.status,
          talentName: overrides.talentName !== undefined ? overrides.talentName : item.talentName,
          notes: overrides.notes !== undefined ? overrides.notes : item.notes
        }, { skipLock: true, autoIngest: true });

        queueSheet.getRange(item.rowIndex, 22).setValue('applied');
        queueSheet.getRange(item.rowIndex, 23).setValue(String(upSales.id || ''));
        queueSheet.getRange(item.rowIndex, 24).setValue(nowIso);
        if (upSales.beforeSnapshot) {
          queueSheet.getRange(item.rowIndex, 27).setValue(JSON.stringify(upSales.beforeSnapshot));
        }
        results.push({
          success: upSales.success,
          inboxId: id,
          decision: 'approve',
          targetSheet: 'sales_attack',
          auditionId: upSales.id,
          updated: upSales.updated,
          created: upSales.created,
          calendarCleaned: 0
        });
        continue;
      }

      // オーディション項目の承認（beforeSnapshot保存付き）
      const ss = getTargetSpreadsheet_();
      const audSheet = ss.getSheetByName(SHEET_NAME);
      const preMatch = audSheet ? findMatchingAuditionRow_(audSheet, {
        id: overrides.id !== undefined ? overrides.id : (item.matchedAuditionId || ''),
        talentName: overrides.talentName !== undefined ? overrides.talentName : item.talentName,
        auditionName: overrides.auditionName !== undefined ? overrides.auditionName : item.auditionName
      }) : null;
      const beforeSnap = preMatch ? buildAuditionSnapshot_(preMatch.rowValues) : null;

      const merged = {
        id: overrides.id !== undefined ? overrides.id : (item.matchedAuditionId || ''),
        talentName: overrides.talentName !== undefined ? overrides.talentName : item.talentName,
        auditionName: overrides.auditionName !== undefined ? overrides.auditionName : item.auditionName,
        type: overrides.type !== undefined ? overrides.type : item.type,
        genre: overrides.genre !== undefined ? overrides.genre : item.genre,
        deadline: overrides.deadline !== undefined ? overrides.deadline : item.deadline,
        auditionDate: overrides.auditionDate !== undefined ? overrides.auditionDate : item.auditionDate,
        status: overrides.status !== undefined ? overrides.status : item.status,
        owner: overrides.owner !== undefined ? overrides.owner : 'マネージャー',
        nextAction: overrides.nextAction !== undefined ? overrides.nextAction : (overrides.action !== undefined && !isApiCommandValue_(overrides.action) ? overrides.action : item.nextAction),
        result: overrides.result !== undefined ? overrides.result : item.result,
        notes: overrides.notes !== undefined ? overrides.notes : item.notes,
        fileUrl: overrides.fileUrl !== undefined ? overrides.fileUrl : ''
      };

      const upRes = upsertAuditionRecord_(merged, {
        skipLock: true,
        syncCalendar: syncCalendar
      });

      queueSheet.getRange(item.rowIndex, 22).setValue('applied');
      queueSheet.getRange(item.rowIndex, 23).setValue(String(upRes.id));
      queueSheet.getRange(item.rowIndex, 24).setValue(nowIso);
      if (beforeSnap) {
        queueSheet.getRange(item.rowIndex, 27).setValue(JSON.stringify(beforeSnap));
      }
      if (upRes.calendarResult && upRes.calendarCleaned > 0) {
        queueSheet.getRange(item.rowIndex, 28).setValue(JSON.stringify(upRes.calendarResult));
      }

      results.push({
        success: true,
        inboxId: id,
        decision: 'approve',
        targetSheet: 'audition',
        auditionId: upRes.id,
        updated: upRes.updated,
        created: upRes.created,
        calendarCleaned: upRes.calendarCleaned || 0,
        calendarResult: upRes.calendarResult
      });
    }

    if (results.length === 1) {
      return Object.assign({}, results[0], { results: results });
    }
    const allOk = results.every(function(r) { return r.success; });
    return {
      success: allOk,
      decision: decision,
      processed: results.length,
      results: results
    };
  } finally {
    lock.releaseLock();
  }
}

function handleParseText_(data) {
  const text = String((data && data.text) || '').trim();
  if (!text) {
    return { success: false, error: 'text is required' };
  }

  const parsedRes = parseAuditionText_(text, {
    subject: data.subject || '',
    from: data.from || '',
    isSent: Boolean(data.isSent)
  });

  const ss = getTargetSpreadsheet_();
  const audSheet = ss.getSheetByName(SHEET_NAME);
  const items = (parsedRes.items || []).map(function(it) {
    const matched = audSheet ? findMatchingAuditionRow_(audSheet, {
      talentName: it.talentName,
      auditionName: it.auditionName
    }) : null;
    return Object.assign({}, it, {
      matchedAuditionId: matched ? String(matched.id) : null,
      existingRow: matched ? buildAuditionSnapshot_(matched.rowValues) : null
    });
  });

  const primary = items[0] || {
    talentName: '',
    type: 'オーディション',
    auditionName: cleanAuditionNameFromSubjectOrBody_(data.subject || '', text),
    genre: detectGenreFromText_(text),
    deadline: '',
    auditionDate: '',
    status: '情報収集',
    result: '未定',
    action: '',
    nextAction: '',
    notes: text.substring(0, 500),
    matchedAuditionId: null,
    existingRow: null
  };

  return {
    success: true,
    relevant: parsedRes.relevant,
    parser: parsedRes.parser,
    parsed: primary,
    items: items,
    matchedAuditionId: primary.matchedAuditionId || null,
    existingRow: primary.existingRow || null
  };
}

// ============================================================
// トリガー管理（初回1回GASエディタから実行）
// ============================================================
function setupAutoSyncTriggers() {
  const managedHandlers = ['syncGmailAuditions', 'syncZeroTouchScheduled', 'autoExpireOverdueAuditions', 'onAuditionFormSubmit'];
  const existing = ScriptApp.getProjectTriggers();
  for (let i = 0; i < existing.length; i++) {
    if (managedHandlers.indexOf(existing[i].getHandlerFunction()) !== -1) {
      ScriptApp.deleteTrigger(existing[i]);
    }
  }

  // 15分間隔のゼロタッチ全ソース自動収集（Gmail/下書き/営業/カレンダー/AgentHub/フォーム）
  ScriptApp.newTrigger('syncZeroTouchScheduled')
    .timeBased()
    .everyMinutes(15)
    .create();

  // 毎日朝7時の真30日超過自動クローズ＆カレンダー掃除
  ScriptApp.newTrigger('autoExpireOverdueAuditions')
    .timeBased()
    .everyDays(1)
    .atHour(7)
    .create();

  // スプレッドシートのフォーム送信トリガー
  const ss = getTargetSpreadsheet_();
  ScriptApp.newTrigger('onAuditionFormSubmit')
    .forSpreadsheet(ss)
    .onFormSubmit()
    .create();

  Logger.log('Auto-sync triggers configured: syncZeroTouchScheduled (15m), autoExpireOverdueAuditions (daily 7:00), onAuditionFormSubmit (spreadsheet)');
  return { success: true, triggers: ['syncZeroTouchScheduled', 'autoExpireOverdueAuditions', 'onAuditionFormSubmit'] };
}

function removeAutoSyncTriggers() {
  const managedHandlers = ['syncGmailAuditions', 'syncZeroTouchScheduled', 'autoExpireOverdueAuditions', 'onAuditionFormSubmit'];
  const existing = ScriptApp.getProjectTriggers();
  let removed = 0;
  for (let i = 0; i < existing.length; i++) {
    if (managedHandlers.indexOf(existing[i].getHandlerFunction()) !== -1) {
      ScriptApp.deleteTrigger(existing[i]);
      removed++;
    }
  }
  return { success: true, removed: removed };
}
