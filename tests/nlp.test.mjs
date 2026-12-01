// 一句话识别规则的测试：node tests/nlp.test.mjs
import { parseSentence as p, parseMemo, matchItems, guessByVerb } from '../nlp.js';

const now = new Date(2026, 10, 27, 10); // 固定为 2026-11-27 周五，结果不随运行日期变化

const sentences = [
  // 新增物品
  ['我今日买了一瓶牛奶，放在冰箱，保质期到下周一', { intent: 'add', name: '牛奶', qty: 1, location: '冰箱', expiry: '2026-11-30', type: '食品' }],
  ['买了一瓶牛奶放在冰箱保质期到下周一', { intent: 'add', name: '牛奶', qty: 1, location: '冰箱', expiry: '2026-11-30' }],
  ['买了两盒鸡蛋放冰箱下周三到期', { intent: 'add', name: '鸡蛋', qty: 2, location: '冰箱', expiry: '2026-12-02' }],
  ['新增布洛芬3盒放在客厅抽屉里，保质期到2027年5月', { intent: 'add', name: '布洛芬', qty: 3, location: '客厅抽屉', expiry: '2027-05-31', type: '药品' }],
  ['又买了10瓶牛奶', { intent: 'add', name: '牛奶', qty: 10, expiryMentioned: false }],
  ['买了一袋大米，保质期一年', { intent: 'add', name: '大米', qty: 1, expiry: '2027-11-27' }],
  ['酸奶两盒在冰箱里，还有3天过期', { intent: 'add', name: '酸奶', qty: 2, location: '冰箱', expiry: '2026-11-30' }],
  ['买了洗衣液，放阳台', { intent: 'add', name: '洗衣液', qty: null, location: '阳台', type: '日用' }],
  ['买了面包，12月5号过期', { intent: 'add', name: '面包', expiry: '2026-12-05' }],
  ['买了一箱可乐 保质期12.20', { intent: 'add', name: '可乐', qty: 1, expiry: '2026-12-20', type: '饮品' }],
  ['买了感冒灵，保质期到月底', { intent: 'add', name: '感冒灵', expiry: '2026-11-30' }],
  ['买了奶粉，保质期到2027-03-15', { intent: 'add', name: '奶粉', expiry: '2027-03-15' }],
  ['买了面膜，保质期三个月', { intent: 'add', name: '面膜', expiry: '2027-02-27', type: '护肤' }],
  ['买了牛奶，保质期到那个时候', { intent: 'add', name: '牛奶', expiry: null, expiryMentioned: true }],
  ['买了一瓶牛奶，明天要做蛋糕', { intent: 'add', name: '牛奶', leftover: '明天要做蛋糕' }],
  ['买了一块肥皂', { intent: 'add', name: '肥皂', qty: 1 }],
  ['买了一袋花生', { intent: 'add', name: '花生', qty: 1 }],
  ['买了一包薯片', { intent: 'add', name: '薯片', type: '食品' }],
  ['买了一袋洗衣粉', { intent: 'add', name: '洗衣粉', type: '日用' }],
  ['买了两盒维生素片', { intent: 'add', name: '维生素片', type: '药品' }],
  ['买了一瓶酱油', { intent: 'add', name: '酱油', type: '食品' }],
  // 减库存
  ['今天喝掉一瓶牛奶', { intent: 'consume', name: '牛奶', qty: 1 }],
  ['今天喝掉一瓶', { intent: 'consume', name: '', qty: 1 }],
  ['牛奶喝了两瓶', { intent: 'consume', name: '牛奶', qty: 2 }],
  ['牛奶喝完了', { intent: 'consume', name: '牛奶', qty: null, all: true }],
  ['把过期的酸奶扔了', { intent: 'consume', name: '酸奶' }],
  ['扔了两盒过期的酸奶', { intent: 'consume', name: '酸奶', qty: 2 }],
  ['吃了三个鸡蛋', { intent: 'consume', name: '鸡蛋', qty: 3 }],
  ['用掉一包纸巾', { intent: 'consume', name: '纸巾', qty: 1 }],
  // 记账
  ['午饭花了35', { intent: 'expense', amount: 3500, category: '餐饮', note: '午饭' }],
  ['打车花了二十三块五', { intent: 'expense', amount: 2350, category: '交通', note: '打车' }],
  ['昨天交了房租3000元', { intent: 'expense', amount: 300000, category: '住房', date: '2026-11-26' }],
  ['午饭35块', { intent: 'expense', amount: 3500, category: '餐饮' }],
  ['发工资8000', { intent: 'income', amount: 800000, category: '工资' }],
  ['年终奖20000', { intent: 'income', amount: 2000000, category: '奖金' }],
  ['买了一瓶牛奶花了8块', { intent: 'expense', amount: 800, category: '餐饮' }],
  // 红包
  ['收到红包200元', { intent: 'income', amount: 20000, category: '红包', expiry: null }],
  ['收到红包200，月底到期', { intent: 'income', amount: 20000, category: '红包', expiry: '2026-11-30', note: '' }],
  ['淘宝红包50元，12月10号过期', { intent: 'income', amount: 5000, category: '红包', expiry: '2026-12-10', note: '淘宝' }],
  ['收到红包88.8，有效期到那个时候', { intent: 'income', amount: 8880, category: '红包', expiry: null, expiryText: '有效期到那个时候', note: '' }],
  ['收到红包88.8，有效期7天', { intent: 'income', amount: 8880, category: '红包', expiry: '2026-12-04' }],
  ['收到红包，12月10号到期', { intent: 'income', amount: null, category: '红包', expiry: '2026-12-10' }],
  ['给侄子发红包200', { intent: 'expense', amount: 20000, category: '其他' }],
  ['发了红包100块', { intent: 'expense', amount: 10000, category: '其他' }],
  // 听不懂
  ['你好', { intent: 'unknown' }],
  ['今天天气不错', { intent: 'unknown' }],
  ['牛奶', { intent: 'unknown' }],
];

const memos = [
  ['备忘：周六带孩子打疫苗', '周六带孩子打疫苗'],
  ['备忘录 物业电话 12345678', '物业电话 12345678'],
  ['待办，交水电费', '交水电费'],
  ['帮我存到备忘录：wifi 密码在路由器背面', 'wifi 密码在路由器背面'],
  ['别忘了买牛奶', '别忘了买牛奶'],
  ['提醒我明天交房租3000', '提醒我明天交房租3000'],
  ['备忘', null],
  ['买了一瓶牛奶', null],
  ['午饭花了35', null],
  ['今天喝掉一瓶牛奶', null],
];

let fail = 0;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

for (const [text, want] of sentences) {
  const r = p(text, now);
  const bad = Object.entries(want).filter(([k, v]) => !same(r[k], v));
  if (bad.length) {
    fail++;
    console.log('✗', text, '\n   ', bad.map(([k, v]) => `${k}: 期望 ${JSON.stringify(v)} 实际 ${JSON.stringify(r[k])}`).join(' | '));
  }
}
for (const [text, want] of memos) {
  const got = parseMemo(text);
  if (got !== want) { fail++; console.log('✗ 备忘', text, JSON.stringify(got), '≠', JSON.stringify(want)); }
}

const items = [
  { id: 'a', name: '牛奶', quantity: 3, expiry: '2026-12-05' },
  { id: 'b', name: '牛奶', quantity: 10, expiry: '2026-11-30' },
  { id: 'c', name: '纯牛奶', quantity: 2, expiry: null },
  { id: 'd', name: '鸡蛋', quantity: 6, expiry: null, category: '食品' },
  { id: 'e', name: '可乐', quantity: 0, expiry: null },
];
const check = (label, got, want) => { if (!same(got, want)) { fail++; console.log('✗', label, JSON.stringify(got), '≠', JSON.stringify(want)); } };
check('同名按到期排序', matchItems('牛奶', items).map((x) => x.id), ['b', 'a']);
check('包含匹配', matchItems('纯牛奶', items).map((x) => x.id), ['c']);
check('部分名称', matchItems('蛋', items).map((x) => x.id), ['d']);
check('找不到', matchItems('面包', items).map((x) => x.id), []);
check('喝→饮品', guessByVerb('喝掉', items).map((x) => x.id), ['a', 'b', 'c']);
check('吃→食品', guessByVerb('吃了', items).map((x) => x.id).sort(), ['a', 'b', 'c', 'd']);

const total = sentences.length + memos.length + 6;
console.log(fail ? `失败 ${fail} / ${total}` : `全部通过（${total} 项）`);
process.exit(fail ? 1 : 0);
