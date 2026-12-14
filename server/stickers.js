// 内置贴纸包：一套三包，id 全局唯一；服务端据此校验，客户端据此渲染
const PACKS = [
  {
    id: 'tide',
    name: '潮汐日常',
    stickers: [
      { id: 'tide-hi', name: '打招呼' },
      { id: 'tide-ok', name: '收到' },
      { id: 'tide-thx', name: '谢啦' },
      { id: 'tide-lol', name: '笑出声' },
      { id: 'tide-sad', name: '有点丧' },
      { id: 'tide-zzz', name: '困了' },
    ],
  },
  {
    id: 'work',
    name: '上班图鉴',
    stickers: [
      { id: 'work-busy', name: '忙疯' },
      { id: 'work-coffee', name: '续命' },
      { id: 'work-late', name: '又加班' },
      { id: 'work-merge', name: '合了' },
      { id: 'work-bug', name: '有 bug' },
      { id: 'work-off', name: '下班' },
    ],
  },
  {
    id: 'night',
    name: '深夜频道',
    stickers: [
      { id: 'night-moon', name: '月亮' },
      { id: 'night-rain', name: '下雨了' },
      { id: 'night-noodle', name: '泡面' },
      { id: 'night-cat', name: '猫' },
      { id: 'night-nope', name: '算了' },
      { id: 'night-hug', name: '抱一下' },
    ],
  },
];

const INDEX = new Map();
for (const pack of PACKS) {
  for (const s of pack.stickers) INDEX.set(s.id, { ...s, packId: pack.id, packName: pack.name, url: `/stickers/${s.id}.svg` });
}

const listPacks = () => PACKS.map((p) => ({
  id: p.id,
  name: p.name,
  stickers: p.stickers.map((s) => INDEX.get(s.id)),
}));

const getSticker = (id) => (typeof id === 'string' ? INDEX.get(id) || null : null);

module.exports = { listPacks, getSticker, count: INDEX.size };
