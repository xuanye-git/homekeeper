// 到期规则（纯函数，不依赖 DOM，便于单独测试）
// 日期统一用本地日期字符串 "YYYY-MM-DD"

/** 到期前多少个自然月开始提醒 */
export const LEAD_MONTHS = 1;
/** 进入提醒窗口后的后续节点：到期前 N 天 */
export const FOLLOW_UP_DAYS = [21, 14, 7, 3, 1];

export const STAGE_LABELS = [
  '一个月内到期', // 0
  '3 周内到期',   // 1
  '2 周内到期',   // 2
  '1 周内到期',   // 3
  '3 天内到期',   // 4
  '明天到期',     // 5
  '今天到期',     // 6
  '已过期',       // 7
];

export function parseDay(str) {
  const [y, m, d] = str.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function formatDay(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function todayStr(now = new Date()) {
  return formatDay(now);
}

/** 两个本地日期相差的天数（按日历日，不受时区/夏令时影响） */
export function daysBetween(a, b) {
  const ua = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  const ub = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((ub - ua) / 86400000);
}

/** 加减月份，日溢出时取当月最后一天（3/31 往前 1 个月 = 2/28） */
export function addMonthsClamped(date, n) {
  const first = new Date(date.getFullYear(), date.getMonth() + n, 1);
  const lastDay = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  return new Date(first.getFullYear(), first.getMonth(), Math.min(date.getDate(), lastDay));
}

/** 开始提醒的日期 */
export function reminderStart(expiryStr) {
  return formatDay(addMonthsClamped(parseDay(expiryStr), -LEAD_MONTHS));
}

/**
 * @returns {{kind:'none'|'normal'|'soon'|'today'|'expired', days?:number}}
 */
export function expiryStatus(expiryStr, now = new Date()) {
  if (!expiryStr) return { kind: 'none' };
  const today = todayStr(now);
  const days = daysBetween(parseDay(today), parseDay(expiryStr));
  if (days < 0) return { kind: 'expired', days: -days };
  if (days === 0) return { kind: 'today', days: 0 };
  if (today >= reminderStart(expiryStr)) return { kind: 'soon', days };
  return { kind: 'normal', days };
}

export function needsAttention(status) {
  return status.kind === 'soon' || status.kind === 'today' || status.kind === 'expired';
}

/**
 * 当前处于哪个提醒节点，-1 表示还没进入提醒窗口。
 * 节点越往后越接近到期；"已读"只对当前节点生效，进入下一个节点会重新变成未读。
 */
export function reminderStage(expiryStr, now = new Date()) {
  const s = expiryStatus(expiryStr, now);
  if (!needsAttention(s)) return -1;
  if (s.kind === 'expired') return 7;
  if (s.kind === 'today') return 6;
  let stage = 0;
  FOLLOW_UP_DAYS.forEach((d, i) => { if (s.days <= d) stage = i + 1; });
  return stage;
}

/**
 * 计算提醒汇总。
 * @param items   [{id, expiry, leadDays?, ...}]；leadDays 不填 = 到期前 LEAD_MONTHS 个月开始，
 *                填了 = 到期前 leadDays 天开始（之后的节点不变，如红包 3 天：3 天、1 天、当天、过期）
 * @param records Map<itemId, {id, expiry, readStage, deleted}>
 * 标记了「用掉了」（usedAt 有值）的不再提醒
 */
export function buildReminders(items, records, now = new Date()) {
  const list = [];
  for (const item of items) {
    if (!item.expiry || item.usedAt) continue;
    const stage = reminderStage(item.expiry, now);
    if (stage < 0) continue;
    const status = expiryStatus(item.expiry, now);
    if (item.leadDays != null && status.kind !== 'expired' && status.kind !== 'today' && status.days > item.leadDays) continue;
    let rec = records.get(item.id);
    // 到期日改过 → 旧的已读/删除状态作废
    if (rec && rec.expiry !== item.expiry) rec = null;
    if (rec?.deleted) continue;
    list.push({
      item,
      stage,
      status,
      unread: !(rec && rec.readStage >= stage),
    });
  }
  list.sort((a, b) => (a.item.expiry < b.item.expiry ? -1 : a.item.expiry > b.item.expiry ? 1 : 0));
  return list;
}
