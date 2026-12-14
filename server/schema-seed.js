'use strict';
/** 首次启动时写入系统房间、管理员与示例内容 */
const { all, get, run } = require('./db');
const U = require('./util');
const { randomBytes } = require('node:crypto');
const repo = require('./repo');
const { ensureBot } = require('./bots');

const SYSTEM_ROOMS = [
  { slug: 'lobby', name: '大厅', topic: '所有人的公共客厅，随便聊', category: 'general', isSystem: true },
  { slug: 'random', name: '随便聊聊', topic: '段子、图、今天吃了什么', category: 'general', isSystem: true },
  { slug: 'tech', name: '技术讨论', topic: '代码、工具、踩坑记录', category: 'tech', isSystem: true },
  { slug: 'dev-log', name: '开发日志', topic: 'Tide 自己的开发进度与决策记录', category: 'tech', isSystem: true },
];

function seed() {
  const now = Date.now();
  const created = [];

  for (const r of SYSTEM_ROOMS) {
    let room = get('SELECT * FROM rooms WHERE slug = ?', r.slug);
    if (!room) {
      room = repo.createRoom({
        ownerId: null,
        name: r.name,
        topic: r.topic,
        description: r.topic,
        category: r.category,
        isSystem: true,
      });
      run('UPDATE rooms SET slug = ?, is_system = 1 WHERE id = ?', r.slug, room.id);
      room = get('SELECT * FROM rooms WHERE id = ?', room.id);
      created.push(room);
    }
  }

  // 本地开发保留示例登录；公网生产实例不可使用可猜测的默认密码。
  let admin = get("SELECT * FROM users WHERE username = 'admin'");
  if (!admin) {
    const configuredPassword = process.env.ADMIN_PASSWORD || undefined;
    const production = process.env.NODE_ENV === 'production';
    if (production && configuredPassword !== undefined && configuredPassword.length < 16) {
      throw new Error('ADMIN_PASSWORD must be at least 16 characters in production');
    }
    const initialPassword = configuredPassword || (production ? randomBytes(32).toString('base64url') : 'admin123');
    admin = get(
      'SELECT * FROM users WHERE id = ?',
      Number(run(
        `INSERT INTO users (username, display_name, password_hash, role, avatar_color, bio, status_text, created_at, last_seen_at)
         VALUES (?, ?, ?, 'admin', ?, ?, ?, ?, ?)`,
        'admin', '管理员', U.hashPassword(initialPassword), '#4a6b7c',
        '这个实例的管理员账号。', '在线守夜', now, now
      ).lastInsertRowid)
    );
  }

  const bot = ensureBot();

  for (const room of all('SELECT * FROM rooms WHERE is_system = 1')) {
    repo.addMember(room.id, admin.id, 'owner');
  }

  // 开发日志里的项目自我介绍
  const devRoom = get("SELECT * FROM rooms WHERE slug = 'dev-log'");
  if (devRoom && !get('SELECT 1 AS x FROM messages WHERE room_id = ?', devRoom.id)) {
    const lines = [
      'Tide 聊天室 v1.0 —— 一天之内从零写出来的实时聊天系统。',
      '后端：Node.js 内置 http + ws + node:sqlite，零原生依赖；前端：手写单页应用，无构建步骤。',
      '功能清单见 README。输入 /help 可以看房间里的斜杠命令。',
    ];
    for (const line of lines) {
      repo.createMessage({ roomId: devRoom.id, userId: bot.id, body: line, meta: { bot: true } });
    }
  }

  // 大厅欢迎语
  const lobby = get("SELECT * FROM rooms WHERE slug = 'lobby'");
  if (lobby && !get('SELECT 1 AS x FROM messages WHERE room_id = ?', lobby.id)) {
    repo.createMessage({
      roomId: lobby.id, userId: bot.id,
      body: '欢迎来到 Tide。左上角可以新建房间，右上角能搜索消息。想私聊就点成员列表里的名字。',
      meta: { bot: true },
    });
  }

  return { rooms: created.length, admin: admin.username, bot: bot.display_name };
}

module.exports = { seed, SYSTEM_ROOMS };
