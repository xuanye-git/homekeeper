// 一句话登记：纯规则解析（不联网、不用 AI），不依赖 DOM，便于单独测试
import { formatDay, addMonthsClamped } from './expiry.js';

/* ---------- 数字 ---------- */
const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 俩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const NUM = '(?:\\d+(?:\\.\\d+)?|[零〇一二两俩三四五六七八九十百千]+|半)';

export function cnToNumber(s) {
  if (s == null) return null;
  s = String(s).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s === '半') return 0.5;
  if (!/^[零〇一二两俩三四五六七八九十百千]+$/.test(s)) return null;
  let section = 0;
  let num = 0;
  for (const ch of s) {
    if (ch in CN_DIGIT) num = CN_DIGIT[ch];
    else { section += (num || 1) * { 十: 10, 百: 100, 千: 1000 }[ch]; num = 0; }
  }
  return section + num;
}

const UNITS = '瓶|盒|个|包|袋|罐|支|只|斤|公斤|千克|克|升|毫升|箱|桶|片|粒|板|条|根|件|双|卷|提|打|份|杯|听|颗|枚|本|把|张|台|套|管|贴|块|捆|筒|壶|碗|盘|串|束|副|排|兜';
const PUNCT = '，,。；;！!？?\\s、';

/* ---------- 日期 ---------- */
const WD = { 一: 0, 二: 1, 三: 2, 四: 3, 五: 4, 六: 5, 日: 6, 天: 6, 七: 6 };
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const monthEnd = (y, m) => new Date(y, m + 1, 0); // m 从 0 开始

/** 找出文本里所有日期表达，返回 [{start,end,date}]（重叠时保留更长的） */
export function findDates(text, today) {
  const y = today.getFullYear();
  const mondayOffset = (today.getDay() + 6) % 7; // 周一=0
  const thisMonday = addDays(today, -mondayOffset);
  const num = (s) => cnToNumber(s);
  // 月-日：没写年份时，已过去 60 天以上的算明年
  const md = (m, d) => {
    let date = new Date(y, m - 1, d);
    if (date.getMonth() !== m - 1) return null;
    if (date < addDays(today, -60)) date = new Date(y + 1, m - 1, d);
    return date;
  };
  const rules = [
    [/(\d{4})[年\-/.](\d{1,2})[月\-/.](\d{1,2})[日号]?/g, (m) => {
      const d = new Date(+m[1], +m[2] - 1, +m[3]);
      return d.getMonth() === +m[2] - 1 ? d : null;
    }],
    [/(\d{4})年(\d{1,2}|[一二三四五六七八九十]+)月(?:底|份)?/g, (m) => monthEnd(+m[1], num(m[2]) - 1)],
    [new RegExp(`(明年|今年)?(\\d{1,2}|[一二三四五六七八九十]+)月(\\d{1,2}|[一二三四五六七八九十]+)[日号]?`, 'g'), (m) => {
      const mo = num(m[2]); const d = num(m[3]);
      if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return null;
      if (m[1] === '明年') return new Date(y + 1, mo - 1, d);
      if (m[1] === '今年') return new Date(y, mo - 1, d);
      return md(mo, d);
    }],
    [/(^|[^\d.])(\d{1,2})[./](\d{1,2})(?![\d.])/g, (m) => (+m[2] >= 1 && +m[2] <= 12 ? [md(+m[2], +m[3]), m[1].length] : null)],
    [/(明年|今年)?(\d{1,2}|[一二三四五六七八九十]+)月(?:底|份)/g, (m) => {
      const mo = num(m[2]);
      if (!(mo >= 1 && mo <= 12)) return null;
      let yy = m[1] === '明年' ? y + 1 : y;
      if (!m[1] && monthEnd(yy, mo - 1) < today) yy += 1;
      return monthEnd(yy, mo - 1);
    }],
    [/(下个?月|这个?月|本月)?(\d{1,2}|[一二三四五六七八九十]+)[号日](?!期)/g, (m) => {
      const d = num(m[2]);
      if (!(d >= 1 && d <= 31)) return null;
      const next = m[1]?.startsWith('下') || (!m[1] && d < today.getDate());
      const date = new Date(y, today.getMonth() + (next ? 1 : 0), d);
      return date.getDate() === d ? date : null;
    }],
    [/(下下个?|下个?|这个?|本)?(?:周|星期|礼拜)([一二三四五六日天七])/g, (m) => {
      const w = WD[m[2]];
      if (!m[1]) return addDays(today, (w - mondayOffset + 7) % 7);
      const weeks = m[1].startsWith('下下') ? 2 : m[1].startsWith('下') ? 1 : 0;
      return addDays(thisMonday, weeks * 7 + w);
    }],
    [/下个?月底/g, () => monthEnd(y, today.getMonth() + 1)],
    [/(?:这个?月|本月)?月底/g, () => monthEnd(y, today.getMonth())],
    [/明年底/g, () => new Date(y + 1, 11, 31)],
    [/(?:今年)?年底/g, () => new Date(y, 11, 31)],
    [/大后天/g, () => addDays(today, 3)],
    [/后天/g, () => addDays(today, 2)],
    [/明天|明日/g, () => addDays(today, 1)],
    [/今天|今日/g, () => today],
    [/半个月/g, () => addDays(today, 15)],
    [/半年/g, () => addMonthsClamped(today, 6)],
    [new RegExp(`(${NUM})个?(天|日|周|星期|礼拜)(?:后|以后|之后|内)?`, 'g'), (m) => {
      const n = num(m[1]);
      if (!n || n > 3650) return null;
      return addDays(today, Math.round(m[2] === '天' || m[2] === '日' ? n : n * 7));
    }],
    [new RegExp(`(${NUM})个(?:半)?月(?:后|以后|之后|内)?`, 'g'), (m) => {
      const n = num(m[1]);
      if (!n || n > 120) return null;
      return m[0].includes('个半月') ? addDays(addMonthsClamped(today, n), 15) : addMonthsClamped(today, n);
    }],
    [new RegExp(`(${NUM})年(?:后|以后|之后|内)?(?!\\d|[一二三四五六七八九十]+月)`, 'g'), (m) => {
      const n = num(m[1]);
      if (!n || n > 30 || /^\d{4}$/.test(m[1])) return null;
      return addMonthsClamped(today, Math.round(n * 12));
    }],
  ];
  const found = [];
  for (const [re, fn] of rules) {
    for (const m of text.matchAll(re)) {
      let date = fn(m);
      let skip = 0;
      if (Array.isArray(date)) [date, skip] = date;
      if (date) found.push({ start: m.index + skip, end: m.index + m[0].length, date: formatDay(date), text: m[0].slice(skip) });
    }
  }
  found.sort((a, b) => (b.end - b.start) - (a.end - a.start));
  const kept = [];
  for (const f of found) if (!kept.some((k) => f.start < k.end && k.start < f.end)) kept.push(f);
  return kept.sort((a, b) => a.start - b.start);
}

/* ---------- 分类词库 ---------- */
const ITEM_TYPES = [ // 顺序有意义：专用词在前，宽泛的食品放最后
  ['药品', /药|胶囊|颗粒|口服液|布洛芬|阿莫西林|感冒|退烧|止咳|维生素|钙片|鱼油|创可贴|碘伏|酒精棉|棉签|口罩|体温计|眼药水|膏药|喷剂/],
  ['护肤', /面膜|面霜|乳液|精华|爽肤水|防晒|口红|洗面奶|卸妆|眼霜|护手霜|香水|粉底/],
  ['日用', /纸|巾|洗衣|洗洁精|洗涤|牙膏|牙刷|牙线|洗发|护发|沐浴|香皂|肥皂|洗手液|垃圾袋|保鲜|电池|灯泡|卫生巾|尿不湿|消毒|清洁|拖把|抹布|刀片|剃须|棉柔巾|湿巾|蚊香|驱蚊|滤芯/],
  ['饮品', /饮料|可乐|雪碧|啤酒|白酒|红酒|葡萄酒|黄酒|茶叶|茶包|咖啡|果汁|矿泉水|纯净水|苏打水|气泡水|豆浆|椰汁|奶茶|红牛|酸梅汤/],
  ['食品', /奶|蛋|面包|米|面|粉|油|盐|糖|醋|酱|调料|料酒|肉|鸡|鸭|鱼|虾|蟹|菜|果|瓜|梨|桃|橙|橘|柚|莓|蕉|葡萄|零食|饼干|薯片|巧克力|坚果|奶酪|芝士|黄油|饺子|汤圆|馄饨|包子|豆腐|火腿|香肠|培根|罐头|方便面|泡面|麦片|燕麦|蜂蜜|果酱|冰淇淋|雪糕/],
];
export function guessItemType(name) {
  for (const [type, re] of ITEM_TYPES) if (re.test(name)) return type;
  return '';
}

const EXPENSE_CATS = [
  ['餐饮', /饭|餐|早点|外卖|奶茶|咖啡|饮料|零食|水果|买菜|菜钱|聚餐|火锅|烧烤|小吃|夜宵|食堂|面包|蛋糕|牛奶/],
  ['交通', /打车|滴滴|出租|地铁|公交|高铁|火车|机票|飞机|油费|加油|充电|停车|过路|车票|共享单车|骑车/],
  ['住房', /房租|租金|水费|电费|燃气|煤气|物业|水电|暖气|宽带/],
  ['通讯', /话费|流量|手机费|充值话费/],
  ['医疗', /药|医院|看病|挂号|体检|牙|诊所|医/],
  ['娱乐', /电影|游戏|ktv|KTV|唱歌|旅游|门票|演唱会|会员|视频/],
  ['教育', /书|课|学费|培训|考试|文具/],
  ['日用', /纸|洗衣|牙膏|日用|超市|垃圾袋|洗洁精|沐浴/],
  ['购物', /衣服|裤|鞋|包|化妆|护肤|淘宝|京东|网购|数码|电器|家具/],
];
const INCOME_CATS = [
  ['红包', /红包/],
  ['工资', /工资|薪水|薪资/],
  ['奖金', /奖金|年终奖|绩效|提成/],
  ['理财', /利息|分红|理财|基金|股票|收益/],
  ['兼职', /兼职|外快|副业|稿费/],
];
const pickCat = (list, text) => (list.find(([, re]) => re.test(text)) || ['其他'])[0];

/* ---------- 意图 ---------- */
const CONSUME = '喝掉了|喝完了|喝了|喝掉|喝完|吃掉了|吃完了|吃了|吃掉|吃完|用掉了|用完了|用了|用掉|用完|扔掉了|扔了|扔掉|丢掉了|丢了|丢掉|拿走了|拿走|送人了|送人|送了|坏掉了|坏了|消耗了|消耗|减少|减掉|减去|少了|出库|过期扔了';
const ADD = '又买了|又买|买了|买回来|买回|买|补了|补货|补充了|补充|囤了|囤|新增|添加|增加了|增加|加了|放了|入库|进了|拿回来了|拿回来|收到了|收到|送来了|有';
const FILLER = /我们|我|今天|今日|刚刚|刚才|刚|昨天|前天|早上|中午|晚上|上午|下午|已经|一共|总共|共|还有|另外|然后|把|给|帮我|请|记录一下|记一下|登记一下|登记/g;
const TAIL = /[了啦吧呢哦呀的]+$/;
const ADJ = /^(?:过期的?|坏掉?的|剩下的?|剩的|新的|那个|这个|那些|这些|那|这|一些|些)/;

const clean = (s) => s.replace(FILLER, '').replace(new RegExp(`^[${PUNCT}的个]+|[${PUNCT}]+$`, 'g'), '').replace(TAIL, '').replace(ADJ, '').trim();

/** 从文本里挖出数量（返回去掉数量后的文本） */
function takeQty(text) {
  let m = text.match(new RegExp(`(${NUM})(${UNITS})`));
  if (m) return { qty: cnToNumber(m[1]), unit: m[2], rest: text.slice(0, m.index) + text.slice(m.index + m[0].length) };
  m = text.match(new RegExp(`[x×*＊]\\s*(\\d+)|(\\d+)\\s*$`));
  if (m) return { qty: Number(m[1] ?? m[2]), unit: '', rest: text.slice(0, m.index) + text.slice(m.index + m[0].length) };
  return { qty: null, unit: '', rest: text };
}

/**
 * 解析一句话
 * @returns {{intent:'add'|'consume'|'expense'|'income'|'unknown', ...}}
 */
export function parseSentence(input, now = new Date()) {
  const raw = String(input || '').trim();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let text = raw
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/．/g, '.')
    .replace(/[“”"'「」]/g, '');
  if (!text) return { intent: 'unknown', raw };

  /* 记账：有金额就按记账处理 */
  const money = text.match(new RegExp(`(?:花了|花费了?|花|付了|付款|支付了?|支出|消费了?|交了|充了|充值了?)\\s*(${NUM})\\s*(?:块钱|块|元|圆)?(?:(${NUM})(?:毛|角)?)?|(${NUM})\\s*(?:块钱|元|圆|块(?=$|[${PUNCT}]|${NUM}))(?:(${NUM})(?:毛|角)?)?`));
  const incomeKw = /工资|薪水|奖金|年终奖|收入|赚了|进账|红包|报销|利息|分红|兼职|稿费|退款/;
  const incomeAmt = incomeKw.test(text) && text.match(new RegExp(`(\\d+(?:\\.\\d+)?|[零〇一二两三四五六七八九十百千万]+)(?:块钱|块|元)?`));
  if (money || (incomeKw.test(text) && incomeAmt && /\d/.test(text))) {
    const giveRedPacket = /发了?红包|包了?红包|给.{0,8}红包|随礼|份子钱/.test(text);
    const isIncome = incomeKw.test(text) && !giveRedPacket && !/花|付|支出|消费|交了|充/.test(text);
    // 红包常有使用期限：「收到红包200，月底到期」
    let expiry = null;
    let expiryText = '';
    if (isIncome && /红包/.test(text)) {
      const kw = text.match(/到期|过期|有效期|截止|截至|内用完|内使用/);
      if (kw) {
        const k0 = kw.index;
        const k1 = kw.index + kw[0].length;
        const dist = (d) => (d.start >= k1 ? d.start - k1 : d.end <= k0 ? k0 - d.end : 0);
        const near = findDates(text, today).filter((d) => dist(d) <= 6 && !/^(今天|今日)$/.test(d.text)).sort((a, b) => dist(a) - dist(b))[0];
        let s0 = k0;
        let s1 = k1;
        if (near) {
          expiry = near.date;
          expiryText = near.text;
          s0 = Math.min(k0, near.start);
          s1 = Math.max(k1, near.end);
        } else {
          // 没听懂日期：关键词所在的整个分句都当作原话
          const before = text.slice(0, k0).search(new RegExp(`[${PUNCT}][^${PUNCT}]*$`));
          s0 = before >= 0 ? before + 1 : 0;
          const after = text.slice(k1).search(new RegExp(`[${PUNCT}]`));
          s1 = after >= 0 ? k1 + after : text.length;
          expiryText = text.slice(s0, s1);
        }
        text = `${text.slice(0, s0)}，${text.slice(s1)}`;
      }
    }
    let yuan;
    let span;
    if (money && text.indexOf(money[0]) >= 0) money.index = text.indexOf(money[0]); // 去掉到期日后金额位置可能变了
    if (money) {
      const main = cnToNumber(money[1] ?? money[3]);
      const jiao = money[2] ?? money[4];
      yuan = main + (jiao ? cnToNumber(jiao) / 10 : 0);
      span = money;
    } else {
      const all = [...text.matchAll(/\d+(?:\.\d+)?/g)];
      const best = all.sort((a, b) => b[0].length - a[0].length)[0];
      // 数字都在到期日里（「收到红包，12月10号到期」）就算没说金额，不按记账处理
      yuan = best ? Number(best[0]) : NaN;
      span = best || Object.assign([''], { index: 0 });
    }
    const amount = Math.round(yuan * 100);
    let date = formatDay(today);
    if (/前天/.test(text)) date = formatDay(addDays(today, -2));
    else if (/昨天|昨晚|昨日/.test(text)) date = formatDay(addDays(today, -1));
    const rest = (text.slice(0, span.index) + ' ' + text.slice(span.index + span[0].length));
    const cat = isIncome ? pickCat(INCOME_CATS, text) : giveRedPacket ? '其他' : pickCat(EXPENSE_CATS, text);
    const note = clean(rest.replace(/买了?|花了?|付了?|支出|消费|收到|收入|进账/g, ' ')
      .replace(cat === '红包' ? /红包/g : /$^/, '') // 分类已经是红包，备注里不再重复
      .replace(/\s+/g, '')
      .replace(new RegExp(`[${PUNCT}]{2,}`, 'g'), '，'))
      .replace(new RegExp(`^(${NUM})(${UNITS})`), '');
    const hasAmount = amount > 0 && Number.isFinite(amount);
    if (hasAmount || (isIncome && /红包/.test(text))) {
      return {
        intent: isIncome ? 'income' : 'expense',
        raw, amount: hasAmount ? amount : null, date,
        category: cat,
        note: note.slice(0, 100),
        expiry,
        expiryText,
      };
    }
  }

  /* 到期日：找关键词，取离它最近的日期 */
  let expiry = null;
  let expiryMentioned = false;
  let expiryText = '';
  const kw = text.match(/保质期|保鲜期|有效期|到期日?|过期|截止|截至|能放|可以放|保质/);
  if (kw && !/过期扔|过期的/.test(text.slice(Math.max(0, kw.index - 1), kw.index + kw[0].length + 1))) {
    expiryMentioned = true;
    const dates = findDates(text, today);
    const k0 = kw.index;
    const k1 = kw.index + kw[0].length;
    const dist = (d) => (d.start >= k1 ? d.start - k1 : d.end <= k0 ? k0 - d.end : 0);
    const near = dates.filter((d) => dist(d) <= 6 && !(/^(今天|今日)$/.test(d.text) && d.end <= k0 && dist(d) > 0))
      .sort((a, b) => dist(a) - dist(b))[0];
    let s = k0;
    let e = k1;
    if (near) {
      expiry = near.date;
      expiryText = near.text;
      s = Math.min(s, near.start);
      e = Math.max(e, near.end);
    } else {
      // 没听懂日期：把关键词所在的整句当作原话
      const before = text.slice(0, k0).search(new RegExp(`[${PUNCT}][^${PUNCT}]*$`));
      s = before >= 0 ? before + 1 : 0;
      const after = text.slice(k1).search(new RegExp(`[${PUNCT}]`));
      e = after >= 0 ? k1 + after : text.length;
      expiryText = text.slice(s, e);
    }
    // 连带去掉前后的“还有 / 前 / 了”
    if (text.slice(s - 2, s) === '还有') s -= 2;
    text = `${text.slice(0, s)}，${text.slice(e)}`;
  }

  /* 位置 */
  let location = '';
  const locRe = new RegExp(`(?:存放在|放在|放到|放进|放入|放回|存在|搁在|收在|塞进|挂在|放(?![了着])|存放)([^${PUNCT}]{1,12}?)(?:里面|里头|里|上面|上头|上|中|下面|下|内)?[了啦]*(?=[${PUNCT}]|$)`);
  let lm = text.match(locRe);
  if (!lm) {
    const m2 = text.match(new RegExp(`(^|[^现正还实存放搁])在([^${PUNCT}在]{1,12}?)(?:里面|里头|里|上面|上|中|内)[了啦]*(?=[${PUNCT}]|$)`));
    if (m2) lm = Object.assign([m2[0].slice(m2[1].length), m2[2]], { index: m2.index + m2[1].length });
  }
  if (lm) {
    location = lm[1].replace(/^(了|的)/, '').trim();
    text = `${text.slice(0, lm.index)}，${text.slice(lm.index + lm[0].length)}`;
  }

  /* 动作 */
  const verbM = text.match(new RegExp(`${CONSUME}|${ADD}`));
  const isConsume = verbM && new RegExp(`^(?:${CONSUME})$`).test(verbM[0]);
  const intent = verbM ? (isConsume ? 'consume' : 'add') : null;

  /* 名称和数量：在动作所在的分句里找 */
  const clauses = [];
  let idx = 0;
  for (const part of text.split(new RegExp(`[${PUNCT}]`))) {
    clauses.push({ text: part, start: idx });
    idx += part.length + 1;
  }
  let main = verbM ? clauses.find((c) => verbM.index >= c.start && verbM.index < c.start + c.text.length + 1) : null;
  let after = '';
  let before = '';
  if (main) {
    const v = verbM.index - main.start;
    before = main.text.slice(0, v);
    after = main.text.slice(v + verbM[0].length);
  } else {
    main = clauses.find((c) => clean(c.text)) || null;
    after = main ? main.text : '';
  }
  let q = takeQty(after);
  if (q.qty == null) {
    const qb = takeQty(before);
    if (qb.qty != null) { q = { ...q, qty: qb.qty, unit: qb.unit }; before = qb.rest; }
  }
  let name = clean(q.rest) || clean(before);
  name = name.replace(new RegExp(`^(${NUM})(${UNITS})`), '').replace(TAIL, '').slice(0, 30);

  let qty = q.qty;
  const all = intent === 'consume' && qty == null && /完/.test(verbM[0]);
  if (qty != null) qty = Math.max(0, Math.round(qty));

  // 其他没用上的分句
  const leftover = clauses
    .filter((c) => c !== main)
    .map((c) => clean(c.text))
    .filter((s) => s.length >= 2)
    .join('，');

  let finalIntent = intent;
  if (!finalIntent) finalIntent = name && (q.qty != null || location || expiryMentioned) ? 'add' : 'unknown';
  if (finalIntent === 'add' && !name) finalIntent = 'unknown';

  return {
    intent: finalIntent,
    raw,
    verb: verbM?.[0] || '',
    name,
    qty,
    unit: q.unit,
    all,
    location,
    expiry,
    expiryMentioned: finalIntent === 'add' ? expiryMentioned : false,
    expiryText,
    leftover,
    type: guessItemType(name),
  };
}

/** 按名称找物品：先完全相同，再互相包含；同名按到期日从早到晚 */
export function matchItems(name, items) {
  const n = (name || '').trim();
  if (!n) return [];
  const byExpiry = (a, b) => (a.expiry || '9999') < (b.expiry || '9999') ? -1 : (a.expiry || '9999') > (b.expiry || '9999') ? 1 : 0;
  const exact = items.filter((it) => it.name.trim() === n);
  if (exact.length) return exact.sort(byExpiry);
  return items.filter((it) => it.name.includes(n) || n.includes(it.name.trim())).sort(byExpiry);
}

/** 只说了“喝掉一瓶”没说名称时，按动作猜候选 */
export function guessByVerb(verb, items) {
  const drink = /奶|水|酒|茶|汁|咖啡|可乐|饮|浆/;
  let list = items.filter((it) => it.quantity > 0);
  if (/喝/.test(verb)) list = list.filter((it) => drink.test(it.name) || it.category === '饮品');
  else if (/吃/.test(verb)) list = list.filter((it) => (it.category || guessItemType(it.name)) === '食品');
  if (!list.length) list = items.filter((it) => it.quantity > 0);
  return list;
}

/* ---------- 备忘 ---------- */
// 「备忘：xxx」「待办 xxx」去掉前缀存正文；「别忘了 / 提醒我」整句存，读起来更自然
const MEMO_STRIP = /^(?:帮我)?(?:存到备忘录?|记到备忘录?|加到备忘录?|记个备忘|备忘录?|待办|todo)\s*[：:，,、\s]*/i;
const MEMO_KEEP = /^(?:别忘了|别忘记|提醒我|记得)/;
/** 是备忘就返回要存的正文，否则返回 null */
export function parseMemo(input) {
  const t = String(input || '').trim();
  const m = t.match(MEMO_STRIP);
  if (m) return t.slice(m[0].length).trim() || null;
  if (MEMO_KEEP.test(t) && t.length > 3) return t;
  return null;
}
