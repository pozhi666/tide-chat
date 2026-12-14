'use strict';
/* 通话传输层抽象。现在只有 mesh（浏览器之间直连，服务端只转发信令）。
   要接 SFU（LiveKit / mediasoup）时，实现同样的接口后把 RTC_TRANSPORT 改成对应名字即可，
   不需要动信令层和前端。接口约定见 docs/sfu.md。 */
const config = require('./config');
const sfu = require('./sfu-client');

const registry = new Map();

/** 注册一个传输层实现 */
function register(name, impl) {
  registry.set(name, impl);
  return impl;
}

const mesh = register('mesh', {
  id: 'mesh',
  name: '端到端直连（mesh）',
  // 服务端不碰媒体，只在成员之间转发 offer/answer/ICE
  serverMedia: false,
  maxParticipants: () => Number(config.rtc.maxParticipants) || 6,
  describe() {
    return { id: this.id, name: this.name, serverMedia: this.serverMedia, maxParticipants: this.maxParticipants() };
  },
  /** 新成员加入时的初始状态，SFU 实现应返回房间的 SFU 接入信息 */
  joinInfo() {
    return { mode: 'mesh' };
  },
  /** 信令转发目标：mesh 需要把每个人的 offer 精确送到对方 */
  route(fromUserId, payload, participants) {
    return { kind: 'peer', to: payload.to || null, participants };
  },
});

/** SFU 占位实现：没有真实媒体服务器时不假装能用 */
register('sfu', {
  id: 'sfu',
  name: 'SFU（需要外部媒体服务器）',
  serverMedia: true,
  maxParticipants: () => Number(config.rtc.sfuMaxParticipants) || 50,
  describe() {
    return { id: this.id, name: this.name, serverMedia: this.serverMedia, maxParticipants: this.maxParticipants(), configured: !!config.rtc.sfuUrl };
  },
  /** 真的要连 SFU 时才签发凭证；没配地址就明确报错，不假装能用 */
  async joinInfo({ roomId, user } = {}) {
    if (!config.rtc.sfuUrl) {
      const err = new Error('RTC_TRANSPORT=sfu 但没配 RTC_SFU_URL');
      err.code = 'sfu_not_configured';
      throw err;
    }
    if (!roomId) throw Object.assign(new Error('缺少房间号'), { code: 'bad_request' });
    return sfu.joinInfo({ roomId, user });
  },
  route(fromUserId, payload, participants) {
    return { kind: 'broadcast', to: null, participants };
  },
});

function current() {
  const name = (config.rtc.transport || 'mesh').toLowerCase();
  const impl = registry.get(name);
  if (!impl) throw new Error(`未知的通话传输层：${name}`);
  return impl;
}

function list() {
  return [...registry.values()].map((t) => t.describe());
}

module.exports = { register, current, list, mesh };
