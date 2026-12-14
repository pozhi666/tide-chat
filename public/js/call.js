import { assessQuality, nextMaxBitrate, shouldDowngradeToAudio, qualityLabel } from './call-quality.js';
import { createSfuClient } from './sfu.js';
/* WebRTC 通话：支持 1:1 呼叫、房间内多人 mesh 通话、屏幕共享。
   信令全部走 Tide WebSocket；ICE 配置由 /api/rtc-config 下发（可含 TURN）。 */
export class CallManager {
  constructor({ socket, getIceServers, onUpdate, onIncoming, onEnd, sfuFactory = createSfuClient }) {
    this.socket = socket;
    // SFU 客户端工厂：测试可以注入假实现
    this.sfuFactory = sfuFactory;
    this.sfu = null;
    this.getIceServers = getIceServers;
    this.onUpdate = onUpdate || (() => {});
    this.onIncoming = onIncoming || (() => {});
    this.onEnd = onEnd || (() => {});

    this.peers = new Map(); // userId -> { user, pc, stream, media, screen, state, initiator }
    this.localStream = null;
    this.screenStream = null;
    this.callId = null;
    this.roomId = null;
    this.mode = null;      // 'direct' | 'room'
    this.transport = null; // { id: 'mesh' | 'sfu', name, serverMedia }
    this.media = 'audio';
    this.muted = false;
    this.cameraOff = true;
    this.screenOn = false;
    this.iceServers = null;
    this.pendingInvite = null;
    this.generation = 0;
    this.directPeerId = null;
    this.callConnectTimer = null;
    this.directNotice = null;
    this.stats = null;
    this.startedAt = null;
    this._statsTimer = null;
    this._lastBytes = new Map();
    this._lastAt = 0;
  }

  /** 每 2 秒采样一次连接质量：RTT、丢包率、下行码率、分辨率 */
  startStats() {
    if (this._statsTimer) return;
    this._statsTimer = setInterval(() => this.pollStats(), 2000);
  }

  stopStats() {
    if (this._statsTimer) clearInterval(this._statsTimer);
    this._statsTimer = null;
    this.stats = null;
    this._lastBytes.clear();
  }

  async pollStats() {
    if (!this.peers.size) return;
    const now = Date.now();
    const elapsed = this._lastAt ? (now - this._lastAt) / 1000 : 0;
    const agg = { rtt: null, loss: 0, kbps: 0, width: 0, height: 0, quality: 'good', peers: this.peers.size };

    for (const [userId, entry] of this.peers) {
      let report;
      try { report = await entry.pc.getStats(); } catch { continue; }
      report.forEach((r) => {
        if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.currentRoundTripTime != null) {
          agg.rtt = Math.max(agg.rtt || 0, Math.round(r.currentRoundTripTime * 1000));
        }
        if (r.type === 'inbound-rtp') {
          if (r.packetsLost != null && r.packetsReceived != null) {
            const total = r.packetsLost + r.packetsReceived;
            if (total > 0) agg.loss = Math.max(agg.loss, Math.round((r.packetsLost / total) * 1000) / 10);
          }
          if (r.kind === 'video' && r.frameWidth) { agg.width = Math.max(agg.width, r.frameWidth); agg.height = Math.max(agg.height, r.frameHeight || 0); }
          if (r.bytesReceived != null) {
            const prev = this._lastBytes.get(userId) || 0;
            if (elapsed > 0 && r.bytesReceived >= prev) agg.kbps += Math.round(((r.bytesReceived - prev) * 8) / elapsed / 1000);
            this._lastBytes.set(userId, r.bytesReceived);
          }
        }
      });
    }
    this._lastAt = now;
    const bad = (agg.rtt || 0) > 300 || agg.loss > 8;
    const mid = (agg.rtt || 0) > 150 || agg.loss > 3;
    agg.quality = bad ? 'poor' : mid ? 'fair' : 'good';
    this.stats = agg;
    this.emit();
  }

  get active() { return this.peers.size > 0 || !!this.localStream; }

  snapshot() {
    return {
      active: this.active,
      callId: this.callId,
      roomId: this.roomId,
      mode: this.mode,
      transport: this.transport || null,
      muted: this.muted,
      cameraOff: this.cameraOff,
      screenOn: this.screenOn,
      localStream: this.localStream,
      screenStream: this.screenStream,
      stats: this.stats,
      startedAt: this.startedAt,
      peers: [...this.peers.values()].map((p) => ({
        user: p.user, stream: p.stream, media: p.media, screen: p.screen, state: p.state,
      })),
    };
  }

  emit() { this.onUpdate(this.snapshot()); }

  async loadIce() {
    if (this.iceServers) return this.iceServers;
    let cfg = { iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }] };
    try {
      const res = await fetch('/api/rtc-config', {
        headers: (() => {
          const t = localStorage.getItem('tide.token');
          return t ? { Authorization: `Bearer ${t}` } : {};
        })(),
      });
      if (res.ok) cfg = await res.json();
    } catch { /* 用默认 STUN 兜底 */ }
    this.iceServers = cfg;
    return cfg;
  }

  async ensureMedia(media, { video = false } = {}) {
    const generation = this.generation;
    const wantVideo = video || media === 'video';
    if (this.localStream) {
      const hasVideo = this.localStream.getVideoTracks().length > 0;
      if (wantVideo && !hasVideo) {
        const extra = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } } });
        if (generation !== this.generation || !this.localStream) {
          extra.getTracks().forEach(t=>t.stop()); throw Error('通话已结束');
        }
        for (const t of extra.getVideoTracks()) this.localStream.addTrack(t);
      }
      return this.localStream;
    }
    this.media = wantVideo ? 'video' : 'audio';
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: wantVideo ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false,
    });
    if (generation !== this.generation) { stream.getTracks().forEach(t=>t.stop()); throw Error('通话已结束'); }
    this.localStream = stream;
    this.cameraOff = !wantVideo;
    return this.localStream;
  }

  async peerFor(user, { initiator }) {
    const existing = this.peers.get(user.id);
    if (existing && existing.pc) return existing;

    const generation = this.generation;
    const cfg = await this.loadIce();
    if (generation !== this.generation || !this.localStream) throw Error('通话已结束');
    const pc = new RTCPeerConnection({ iceServers: cfg.iceServers });
    const entry = {
      user, pc, stream: new MediaStream(), media: this.media,
      screen: false, state: 'connecting', initiator, videoSender: null,
    };
    this.peers.set(user.id, entry);

    for (const track of this.localStream.getTracks()) {
      const sender = pc.addTrack(track, this.localStream);
      if (track.kind === 'video' && sender) entry.videoSender = sender;
    }

    pc.addEventListener('track', (ev) => {
      const streams = ev.streams && ev.streams.length ? ev.streams : [new MediaStream([ev.track])];
      for (const st of streams) {
        for (const t of st.getTracks()) {
          if (!entry.stream.getTracks().some((x) => x.id === t.id)) entry.stream.addTrack(t);
        }
      }
      if (pc.connectionState === 'connected') entry.state = 'connected';
      this.emit();
    });

    pc.addEventListener('icecandidate', (ev) => {
      if (ev.candidate && this.peers.get(user.id) === entry) {
        this.socket.send('call:ice', {
          to: user.id, candidate: ev.candidate.toJSON(), roomId: this.roomId, callId: this.callId,
        });
      }
    });

    pc.addEventListener('connectionstatechange', () => {
      if (this.peers.get(user.id) !== entry) return;
      entry.state = pc.connectionState === 'connected' ? 'connected' : pc.connectionState;
      if (pc.connectionState === 'failed') entry.state = 'failed';
      if (this.mode === 'direct' && pc.connectionState === 'connected') {
        this.startedAt ??= Date.now();
        clearTimeout(this.callConnectTimer);
        this.callConnectTimer = null;
      }
      this.emit();
      if (pc.connectionState === 'failed' && this.mode === 'direct') this.leave('连接失败');
    });

    this.emit();
    return entry;
  }

  async sendOffer(entry) {
    const offer = await entry.pc.createOffer();
    await entry.pc.setLocalDescription(offer);
    if (this.peers.get(entry.user.id) !== entry) return;
    if (!this.socket.send('call:offer', {
      to: entry.user.id, sdp: entry.pc.localDescription, roomId: this.roomId, callId: this.callId, media: this.media,
    })) throw Error('实时连接已断开');
  }

  /* ------------------------------ 发起 / 加入 ------------------------------ */

  async callUser(peer, { media = 'audio', roomId = null } = {}) {
    if (this.mode || this.pendingInvite || this.active) return this.onIncoming({ type:'already_active' });
    const generation = ++this.generation;
    this.mode = 'direct';
    this.roomId = roomId;
    this.callId = crypto.randomUUID();
    this.directPeerId = peer.id;
    try {
      await this.ensureMedia(media);
      const entry = await this.peerFor(peer,{initiator:true});
      if (generation !== this.generation) return;
      entry.state = 'ringing';
      if (!this.socket.send('call:invite',{to:peer.id,media:this.media,roomId,callId:this.callId})) {
        throw Error('实时连接已断开');
      }
      this.startStats();
      this.emit();
      await this.sendOffer(entry);
    } catch(e) {
      if (generation === this.generation) this.leave(e.message || '无法发起通话');
    }
  }

  /** 接听前后都使用同一个通话标识。阻止迟到的媒体授权复活已结束的通话。 */
  async accept(invite) {
    if (this.pendingInvite !== invite || this.mode) return;
    const generation = ++this.generation;
    this.mode = 'direct';
    this.roomId = invite.roomId;
    this.callId = invite.callId;
    this.directPeerId = invite.from.id;
    try {
      await this.ensureMedia(invite.media || 'audio');
      const entry = await this.peerFor(invite.from,{initiator:false});
      await entry.pc.setRemoteDescription(invite.sdp);
      for (const c of [...(invite.earlyIce || []),...(entry.pendingIce || [])]) {
        await entry.pc.addIceCandidate(c).catch(()=>{});
      }
      entry.pendingIce = [];
      const answer = await entry.pc.createAnswer();
      await entry.pc.setLocalDescription(answer);
      if (generation !== this.generation) return;
      if (!this.socket.send('call:answer',{to:invite.from.id,sdp:entry.pc.localDescription,
        roomId:this.roomId,callId:this.callId,media:this.media})) throw Error('实时连接已断开');
      this.pendingInvite = null;
      this.armDirectConnectTimeout(entry);
      this.startStats();
      this.emit();
    } catch(e) {
      if (generation !== this.generation) return;
      this.rejectInvite('unavailable');
      this.onEnd(e.message || '接听失败');
    }
  }

  rejectInvite(reason = 'declined') {
    const invitation = this.pendingInvite;
    if (!invitation) return;
    this.socket.send('call:reject',{to:invitation.from.id,roomId:invitation.roomId,
      callId:invitation.callId,reason});
    this.cleanup();
  }

  noteIncoming(msg) {
    if (!msg.callId || !msg.roomId || !msg.from?.id || this.mode || this.pendingInvite) return;
    this.directNotice = {roomId:msg.roomId,callId:msg.callId,userId:msg.from.id,ice:[]};
  }

  armDirectConnectTimeout(entry) {
    clearTimeout(this.callConnectTimer);
    if (entry.pc.connectionState === 'connected') return;
    this.callConnectTimer = setTimeout(()=>{
      if (this.peers.get(entry.user.id) === entry && entry.pc.connectionState !== 'connected') {
        this.leave('通话连接超时，请检查网络后重试');
      }
    },20000);
  }

  matchesDirect(msg) {
    const roomId = this.roomId || this.pendingInvite?.roomId;
    const callId = this.callId || this.pendingInvite?.callId;
    return !!roomId && roomId === msg.roomId && !!callId && callId === msg.callId;
  }

  /** 加入房间多人通话 */
  async joinRoom(roomId, { media = 'audio' } = {}) {
    if (this.active || this.mode || this.pendingInvite) return this.onIncoming({ type: 'already_active' });
    const generation = ++this.generation;
    this.mode = 'room';
    this.roomId = roomId;
    try {
      await this.ensureMedia(media);
    } catch (e) {
      if (generation === this.generation) {
        this.cleanup();
        this.onEnd('无法访问麦克风或摄像头');
      }
      return;
    }
    if (generation !== this.generation) return;
    this.emit();
    this.startStats();
    this.startedAt = Date.now();
    if (!this.socket.send('call:join', { roomId, media: this.media })) this.leave('实时连接已断开');
  }

  /** 服务端确认加入：SFU 模式先连媒体服务器，失败就明确回退到 mesh */
  async onJoined(msg) {
    this.callId = msg.callId;
    this.roomId = msg.roomId;
    if (msg.sfu && msg.sfu.token) {
      const ok = await this.connectSfu(msg);
      if (ok) return;
    }
    for (const p of msg.participants || []) {
      if (!p.user || p.user.id === (msg.self || 0)) continue;
      if (this.peers.has(p.user.id)) continue;
      const entry = await this.peerFor(p.user, { initiator: true });
      await this.sendOffer(entry);
    }
    this.emit();
  }

  /** 连接 SFU；成功返回 true，失败返回 false 并让上层回退到 mesh */
  async connectSfu(msg) {
    this.mode = 'sfu';
    this.transport = msg.transport || { id: 'sfu', name: 'SFU' };
    try {
      this.sfu = this.sfuFactory({
        url: msg.sfu.url,
        token: msg.sfu.token,
        room: msg.sfu.room || `tide-${msg.roomId}`,
        onEvent: (ev) => {
          if (ev.type === 'participant:join') this.onSfuParticipant(ev.participant, true);
          if (ev.type === 'participant:leave') this.onSfuParticipant(ev.participant, false);
          if (ev.type === 'state') this.emit();
        },
      });
      await this.sfu.connect();
      this.startStats();
      if (this.localStream) {
        const hasVideo = this.localStream.getVideoTracks().length > 0;
        await this.sfu.publish('audio').catch(() => null);
        if (hasVideo) await this.sfu.publish('video').catch(() => null);
      }
      this.emit();
      return true;
    } catch (e) {
      this.sfu = null;
      this.mode = 'mesh';
      this.transport = null;
      this.onUpdate({ phase: 'fallback', message: `SFU 连接失败，已回退到点对点模式：${e.message || e.code || '未知错误'}` });
      return false;
    }
  }

  /** SFU 模式下参与者列表（远端不再走 PeerConnection） */
  onSfuParticipant(participant, joined) {
    if (!participant || !participant.id) return;
    const id = String(participant.id);
    if (joined) {
      if (!this.peers.has(id)) this.peers.set(id, { user: participant, pc: null, sfu: true, state: 'connected' });
    } else {
      this.peers.delete(id);
    }
    this.emit();
  }

  async onOffer(msg) {
    if (!msg.from || !msg.sdp) return;
    if (this.mode === 'direct' && !this.matchesDirect(msg) || this.mode === 'room' && msg.roomId !== this.roomId ||
        this.pendingInvite && !this.matchesDirect(msg)) {
      this.socket.send('call:reject',{to:msg.from.id,roomId:msg.roomId,callId:msg.callId,reason:'busy'});
      return;
    }
    if (this.pendingInvite) return;
    // 已经在和这个人通话：直接当作重协商处理
    const existing = this.peers.get(msg.from.id);
    if (existing && existing.pc) {
      await existing.pc.setRemoteDescription(msg.sdp).catch(() => {});
      if (msg.sdp.type === 'offer') {
        const answer = await existing.pc.createAnswer();
        await existing.pc.setLocalDescription(answer);
        this.socket.send('call:answer', { to: msg.from.id, sdp: existing.pc.localDescription, roomId: this.roomId, callId: this.callId });
      }
      return;
    }
    if (!this.active && !this.mode) {
      if (!msg.roomId || !msg.callId || this.pendingInvite) return;
      const notice = this.directNotice;
      const earlyIce = notice?.callId === msg.callId && notice.roomId === msg.roomId && notice.userId === msg.from.id ? notice.ice : [];
      this.directNotice = null;
      this.pendingInvite = {...msg,earlyIce};
      this.onIncoming(this.pendingInvite);
      return;
    }
    // 房间通话中：直接建立（mesh 的常规路径）
    const entry = await this.peerFor(msg.from, { initiator: false });
    await entry.pc.setRemoteDescription(msg.sdp);
    for (const c of entry.pendingIce || []) await entry.pc.addIceCandidate(c).catch(() => {});
    entry.pendingIce = [];
    const answer = await entry.pc.createAnswer();
    await entry.pc.setLocalDescription(answer);
    this.socket.send('call:answer', { to: msg.from.id, sdp: entry.pc.localDescription, roomId: this.roomId, callId: msg.callId || this.callId });
    this.emit();
  }

  async onAnswer(msg) {
    if (this.mode === 'direct' && !this.matchesDirect(msg)) return;
    const entry = msg.from && this.peers.get(msg.from.id);
    if (!entry || !msg.sdp) return;
    await entry.pc.setRemoteDescription(msg.sdp).catch(() => {});
    for (const c of entry.pendingIce || []) await entry.pc.addIceCandidate(c).catch(() => {});
    entry.pendingIce = [];
    if (entry.pc.connectionState !== 'connected') entry.state = 'connecting';
    if (this.mode === 'direct') this.armDirectConnectTimeout(entry);
    this.emit();
  }

  async onIce(msg) {
    if (!msg.candidate || (this.mode === 'direct' || this.pendingInvite) && !this.matchesDirect(msg)) return;
    const entry = msg.from && this.peers.get(msg.from.id);
    if (!entry) {
      if (this.pendingInvite?.earlyIce?.length < 64) this.pendingInvite.earlyIce.push(msg.candidate);
      else if (this.directNotice?.callId === msg.callId && this.directNotice.roomId === msg.roomId &&
        this.directNotice.userId === msg.from?.id && this.directNotice.ice.length < 64) this.directNotice.ice.push(msg.candidate);
      return;
    }
    if (!entry.pc.remoteDescription || !entry.pc.remoteDescription.type) {
      entry.pendingIce = entry.pendingIce || [];
      entry.pendingIce.push(msg.candidate);
      return;
    }
    await entry.pc.addIceCandidate(msg.candidate).catch(() => {});
  }

  onRemoteHangup(msg) {
    if (this.directNotice?.callId === msg.callId && this.directNotice.roomId === msg.roomId) this.directNotice = null;
    if (this.matchesDirect(msg)) {
      this.cleanup();
      this.onEnd(msg.reason === 'answered_elsewhere' ? '已在另一台设备接听' :
        msg.reason === 'disconnected' ? '对方连接中断' : msg.reason === 'no_answer' ? '无人接听' : '对方已结束通话');
      return true;
    }
    if (this.mode !== 'room' || msg.roomId !== this.roomId || !msg.from) return false;
    const entry = this.peers.get(msg.from.id);
    if (entry) { this.peers.delete(msg.from.id); try { entry.pc?.close(); } catch {} this.emit(); }
    return !!entry;
  }

  onPeerLeft(msg) {
    const entry = msg.userId && this.peers.get(Number(msg.userId));
    if (!entry) return;
    try { entry.pc.close(); } catch { /* ignore */ }
    this.peers.delete(Number(msg.userId));
    if (!this.peers.size && this.mode === 'room') this.leave('所有人都离开了');
    else this.emit();
  }

  /* ------------------------------ 设备控制 ------------------------------ */

  toggleMute() {
    this.muted = !this.muted;
    for (const t of this.localStream?.getAudioTracks() || []) t.enabled = !this.muted;
    this.emit();
    return this.muted;
  }

  async toggleCamera() {
    if (!this.localStream) return true;
    let tracks = this.localStream.getVideoTracks();
    if (!tracks.length) {
      const extra = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 } } });
      for (const t of extra.getVideoTracks()) {
        this.localStream.addTrack(t);
        for (const entry of this.peers.values()) entry.pc.addTrack(t, this.localStream);
      }
      tracks = this.localStream.getVideoTracks();
      this.cameraOff = false;
    } else {
      this.cameraOff = !this.cameraOff;
      for (const t of tracks) t.enabled = !this.cameraOff;
    }
    this.emit();
    return this.cameraOff;
  }

  /** 屏幕共享：不重新协商，直接 replaceTrack */
  async toggleScreen() {
    if (this.screenOn) {
      this.screenOn = false;
      for (const t of this.screenStream?.getTracks() || []) t.stop();
      this.screenStream = null;
      const cam = this.localStream?.getVideoTracks()[0] || null;
      for (const entry of this.peers.values()) {
        const sender = entry.pc.getSenders().find((s) => s.track && s.track.kind === 'video');
        if (sender && cam) await sender.replaceTrack(cam).catch(() => {});
      }
      this.socket.send('call:screen', { roomId: this.roomId, on: false });
      this.emit();
      return false;
    }
    if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('当前浏览器不支持屏幕共享');
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    this.screenStream = stream;
    this.screenOn = true;
    const track = stream.getVideoTracks()[0];
    track.addEventListener('ended', () => { this.toggleScreen().catch(() => {}); });
    for (const entry of this.peers.values()) {
      const sender = entry.pc.getSenders().find((s) => s.track && s.track.kind === 'video');
      if (sender) await sender.replaceTrack(track).catch(() => {});
      else entry.pc.addTrack(track, stream);
    }
    this.socket.send('call:screen', { roomId: this.roomId, on: true });
    this.emit();
    return true;
  }

  /* -------------------------------- 收尾 -------------------------------- */

  leave(reason) {
    if (this.mode === 'room' && this.roomId) {
      this.socket.send('call:leave', { roomId: this.roomId });
    } else if (this.pendingInvite && !this.mode) {
      this.rejectInvite(); this.onEnd(reason || ''); return;
    } else if (this.directPeerId && this.roomId && this.callId) {
      this.socket.send('call:hangup',{to:this.directPeerId,roomId:this.roomId,callId:this.callId});
    }
    this.cleanup();
    this.onEnd(reason || '');
  }

  cleanup() {
    this.generation++;
    clearTimeout(this.callConnectTimer);
    this.callConnectTimer = null;
    this.directNotice = null;
    this.directPeerId = null;
    if (this.sfu) {
      try { this.sfu.close(); } catch { /* ignore */ }
      this.sfu = null;
    }
    const oldPeers = [...this.peers.values()];
    this.peers.clear();
    for (const entry of oldPeers) {
      try { entry.pc?.close(); } catch { /* ignore */ }
    }
    for (const t of this.localStream?.getTracks() || []) t.stop();
    for (const t of this.screenStream?.getTracks() || []) t.stop();
    this.localStream = null;
    this.screenStream = null;
    this.callId = null;
    this.roomId = null;
    this.mode = null;
    this.muted = false;
    this.cameraOff = true;
    this.screenOn = false;
    this.pendingInvite = null;
    this.transport = null;
    this.startedAt = null;
    this.stopStats();
    this.emit();
  }
}
