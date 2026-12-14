'use strict';
/**
 * 房间内的斜杠命令。
 * 所有回复以「潮汐小助手」这个 bot 用户的身份发出，便于前端统一渲染。
 */
const { get, run } = require('./db');
const U = require('./util');
const repo = require('./repo');

const BOT_USERNAME = 'tide_bot';

function botUser() {
  return get('SELECT * FROM users WHERE username = ?', BOT_USERNAME);
}

function ensureBot() {
  let bot = botUser();
  if (bot) return bot;
  const now = Date.now();
  run(
    `INSERT INTO users (username, display_name, is_bot, role, avatar_color, bio, created_at, last_seen_at)
     VALUES (?, ?, 1, 'bot', ?, ?, ?, ?)`,
    BOT_USERNAME, '潮汐小助手', '#3f6a6f',
    '我是房间里的机器助手，输入 /help 看看我能做什么。', now, now
  );
  return botUser();
}

function rollDice(expr) {
  const m = /^(\d*)d(\d+)$/i.exec(expr || '1d6');
  if (!m) return null;
  const count = Math.min(20, Math.max(1, Number(m[1] || 1)));
  const faces = Math.min(1000, Math.max(2, Number(m[2])));
  const rolls = Array.from({ length: count }, () => 1 + Math.floor(Math.random() * faces));
  return { rolls, total: rolls.reduce((a, b) => a + b, 0) };
}

const EIGHT_BALL = [
  '可以，去做吧。', '别急，再等等。', '大概率会成。', '不太乐观。',
  '问问别人更好。', '答案就在你心里。', '再想一晚。', '是的，毫无疑问。',
];

const HELP_TEXT = [
  '可用命令：',
  '/help 显示这份帮助',
  '/me 动作描述 —— 以第三人称播报一个动作',
  '/roll 2d6 掷骰子（支持 1d100、3d8 这种写法）',
  '/8ball 问题 —— 让命运回答你',
  '/shrug 消息 —— 附上 ¯\\_(ツ)_/¯',
  '/time 显示服务器时间',
  '/topic 新话题 —— 房主或管理员修改房间话题',
  '/poll 问题 | 选项1 | 选项2 —— 快速发起投票',
  '/pin 消息ID —— 置顶一条消息（需权限）',
].join('\n');

/**
 * @returns {null | {message: object}} 需要额外广播的消息（已落库）
 */
function handleCommand(room, user, body) {
  if (typeof body !== 'string' || !body.startsWith('/')) return null;
  const bot = ensureBot();
  const [cmdRaw, ...rest] = body.slice(1).split(/\s+/);
  const cmd = (cmdRaw || '').toLowerCase();
  const arg = body.slice(cmdRaw.length + 2).trim();

  const say = (text, meta = {}) => {
    const row = repo.createMessage({
      roomId: room.id,
      userId: bot.id,
      body: text,
      kind: 'text',
      meta: { bot: true, command: cmd, ...meta },
    });
    return repo.hydrateMessages([row], user.id)[0];
  };

  switch (cmd) {
    case 'help':
      return { message: say(HELP_TEXT) };

    case 'roll': {
      const r = rollDice(arg || '1d6');
      if (!r) return { message: say('写法不对，试试 /roll 2d6') };
      return { message: say(`${user.display_name} 掷出了 ${r.rolls.join(' + ')} = ${r.total}`) };
    }

    case '8ball':
      if (!arg) return { message: say('你想问什么？/8ball 明天会下雨吗') };
      return { message: say(`${arg}\n→ ${EIGHT_BALL[Math.floor(Math.random() * EIGHT_BALL.length)]}`) };

    case 'shrug':
      return { message: say(`${arg} ¯\\_(ツ)_/¯`.trim()) };

    case 'me': {
      if (!arg) return { message: say('用法：/me 正在喝咖啡') };
      const row = repo.createMessage({
        roomId: room.id, userId: user.id, body: arg, kind: 'text', meta: { action: true },
      });
      return { message: repo.hydrateMessages([row], user.id)[0] };
    }

    case 'time':
      return {
        message: say(`服务器时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}（Asia/Shanghai）`),
      };

    case 'topic': {
      if (!arg) return { message: say(`当前话题：${room.topic || '（未设置）'}`) };
      if (!repo.canModerate(room, user)) return { message: say('只有房主或管理员能改话题。') };
      repo.updateRoom(room, { topic: arg.slice(0, 200) });
      return { message: say(`话题已更新为：${arg.slice(0, 200)}`), roomUpdated: true };
    }

    case 'poll': {
      const parts = arg.split('|').map((s) => s.trim()).filter(Boolean);
      if (parts.length < 3) return { message: say('用法：/poll 问题 | 选项1 | 选项2') };
      const [question, ...options] = parts;
      const row = repo.createPoll({ roomId: room.id, userId: user.id, question, options });
      return { message: repo.hydrateMessages([row], user.id)[0] };
    }

    case 'pin': {
      if (!repo.canModerate(room, user)) return { message: say('只有房主或管理员能置顶。') };
      const id = Number(arg);
      const target = repo.messageRow(id);
      if (!target || target.room_id !== room.id) return { message: say('没找到这条消息。') };
      repo.setPinned(room.id, id, true, user.id);
      return { message: say(`已置顶消息 #${id}`), pinnedMessageId: id };
    }

    default:
      return { message: say(`未知命令：/${cmd}，输入 /help 查看可用命令`) };
  }
}

module.exports = { handleCommand, ensureBot, BOT_USERNAME };
