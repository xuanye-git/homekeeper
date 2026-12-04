// 到期提醒规则的测试：node tests/expiry.test.mjs
import { buildReminders, reminderStart, STAGE_LABELS } from '../expiry.js';

const now = new Date(2026, 11, 1, 10); // 固定为 2026-12-01
let fail = 0;
const check = (label, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) { fail++; console.log('✗', label, JSON.stringify(got), '≠', JSON.stringify(want)); }
};
const shown = (src, records = new Map()) => {
  const r = buildReminders([src], records, now)[0];
  return r ? STAGE_LABELS[r.stage] : '不提醒';
};

// 物品：到期前 1 个自然月开始
check('物品 1 个月零 1 天后', shown({ id: 'a', expiry: '2027-01-02' }), '不提醒');
check('物品正好 1 个月后（今天开始提醒）', shown({ id: 'a', expiry: '2027-01-01' }), '一个月内到期');
check('物品 1 个月内', shown({ id: 'a', expiry: '2026-12-31' }), '一个月内到期');
check('物品 3 周内', shown({ id: 'a', expiry: '2026-12-20' }), '3 周内到期');
check('物品 5 天后', shown({ id: 'a', expiry: '2026-12-06' }), '1 周内到期');
check('物品 3 天后', shown({ id: 'a', expiry: '2026-12-04' }), '3 天内到期');
check('物品已过期', shown({ id: 'a', expiry: '2026-11-28' }), '已过期');
check('3/31 往前 1 个月 = 2/28', reminderStart('2027-03-31'), '2027-02-28');

// 红包：到期前 3 天开始
const rp = (expiry) => ({ id: 'r', expiry, leadDays: 3 });
check('红包 30 天后', shown(rp('2026-12-31')), '不提醒');
check('红包 5 天后', shown(rp('2026-12-06')), '不提醒');
check('红包 4 天后', shown(rp('2026-12-05')), '不提醒');
check('红包 3 天后', shown(rp('2026-12-04')), '3 天内到期');
check('红包明天', shown(rp('2026-12-02')), '明天到期');
check('红包今天', shown(rp('2026-12-01')), '今天到期');
check('红包已过期', shown(rp('2026-11-20')), '已过期');

// 已读 / 删除记录对红包同样生效
check('红包已读后不再是未读', buildReminders([rp('2026-12-04')], new Map([['r', { id: 'r', expiry: '2026-12-04', readStage: 4, deleted: false }]]), now)[0].unread, false);
check('红包已用掉不再提醒', buildReminders([rp('2026-12-04')], new Map([['r', { id: 'r', expiry: '2026-12-04', readStage: -1, deleted: true }]]), now).length, 0);

// 用掉了：物品和红包都不再提醒，恢复后照常提醒
check('物品用掉了不再提醒', shown({ id: 'a', expiry: '2026-12-04', usedAt: '2026-12-01T02:00:00.000Z' }), '不提醒');
check('红包用掉了不再提醒', shown({ ...rp('2026-12-04'), usedAt: '2026-12-01T02:00:00.000Z' }), '不提醒');
check('已过期的物品用掉了也不提醒', shown({ id: 'a', expiry: '2026-11-28', usedAt: '2026-12-01T02:00:00.000Z' }), '不提醒');
check('取消用掉后恢复提醒', shown({ id: 'a', expiry: '2026-12-04' }), '3 天内到期');

console.log(fail ? `失败 ${fail}` : '提醒规则全部通过');
process.exit(fail ? 1 : 0);
