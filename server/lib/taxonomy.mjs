// 统一分类：各采集站的 type_name 五花八门，这里归一到 8 个大类
export const CATS = [
  { key: 'movie', name: '电影', icon: '🎬' },
  { key: 'tv', name: '电视剧', icon: '📺' },
  { key: 'variety', name: '综艺', icon: '🎤' },
  { key: 'anime', name: '动漫', icon: '🌸' },
  { key: 'short', name: '短剧', icon: '⚡' },
  { key: 'doc', name: '纪录片', icon: '🌍' },
  { key: 'sport', name: '体育', icon: '🏆' },
  { key: 'other', name: '其他', icon: '📦' },
];

export const CAT_MAP = Object.fromEntries(CATS.map((c) => [c.key, c]));

const EXACT = {
  movie: [
    '电影', '动作片', '喜剧片', '爱情片', '科幻片', '恐怖片', '剧情片', '战争片', '悬疑片', '犯罪片',
    '奇幻片', '灾难片', '惊悚片', '家庭片', '古装片', '历史片', '短片', '4k电影', 'netflix电影',
    '邵氏电影', '伦理片', '伦理', '韩国伦理', '西方伦理', '日本伦理', '港台三级',
    '两性课堂', '写真热舞',
  ],
  tv: [
    '电视剧', '连续剧', '国产剧', '大陆剧', '内地剧', '欧美剧', '美国剧', '韩剧', '韩国剧', '日剧',
    '日本剧', '泰剧', '泰国剧', '港剧', '香港剧', '台剧', '台湾剧', '港台剧', '港澳剧', '马泰剧',
    '海外剧', 'netflix自制剧', '其他剧',
  ],
  variety: ['综艺', '大陆综艺', '日韩综艺', '港台综艺', '欧美综艺', '演唱会', '影视解说', '科普学习'],
  anime: [
    '动漫', '国产动漫', '日韩动漫', '欧美动漫', '港台动漫', '中国动漫', '日本动漫', '海外动漫',
    '有声动漫', '里番动漫', '漫剧', 'ai漫剧', '动画片', '动画电影', '动漫电影', '儿童儿歌',
  ],
  short: [
    '短剧', '擦边短剧', '反转爽剧', '脑洞悬疑', '古装仙侠', '现代都市', '女频恋爱', '年代穿越',
    '穿越年代', '言情总裁', '重生民国', '爽文短剧', 'ai短剧',
  ],
  doc: ['纪录片', '记录片'],
  sport: ['体育赛事', '体育', '足球', '篮球', '台球', '斯诺克', '其他赛事'],
  other: ['资讯', '公告', '头条', '预告片'],
};

const EXACT_LOOKUP = new Map();
for (const [cat, names] of Object.entries(EXACT)) {
  for (const n of names) EXACT_LOOKUP.set(n.toLowerCase(), cat);
}

const RULES = [
  [/纪录|记录/, 'doc'],
  [/短剧|爽剧|爽文|漫剧(?!.*动漫)/, 'short'],
  [/动漫|动画|里番|番剧/, 'anime'],
  [/综艺|演唱会|真人秀/, 'variety'],
  [/足球|篮球|台球|斯诺克|赛事|体育|网球|赛车|搏击/, 'sport'],
  [/剧/, 'tv'],
  [/电影|片$|片,/, 'movie'],
];

export function classify(typeName, fallback) {
  if (!typeName) return fallback || 'other';
  const key = String(typeName).trim().toLowerCase();
  const exact = EXACT_LOOKUP.get(key);
  if (exact) return exact;
  for (const [re, cat] of RULES) if (re.test(key)) return cat;
  return fallback || 'other';
}

export function catName(key) {
  return (CAT_MAP[key] || CAT_MAP.other).name;
}

/* ---------------- 屏蔽分类（成人/不宜内容） ---------------- */
let BLOCKED = new Set();

/** 由 config/sources.json 的 site.blockedTypes 注入 */
export function setBlocked(list) {
  BLOCKED = new Set((Array.isArray(list) ? list : []).map((s) => String(s).trim().toLowerCase()).filter(Boolean));
  return BLOCKED;
}

export function blockedTypes() {
  return [...BLOCKED];
}

export function isBlocked(typeName) {
  if (!typeName) return false;
  return BLOCKED.has(String(typeName).trim().toLowerCase());
}

