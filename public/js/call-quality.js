/* 通话质量评估与码率自适应：纯函数，方便单独测试。
   输入是 WebRTC getStats 采出来的裸指标，输出是给人看的等级和给 setParameters 用的码率。 */

export const QUALITY_LEVELS = ['good', 'fair', 'poor'];

/** 综合 RTT、丢包率、可用带宽给一个等级 */
export function assessQuality({ rtt = null, loss = 0, kbps = 0, availableKbps = 0 } = {}) {
  const badRtt = rtt != null && rtt > 300;
  const midRtt = rtt != null && rtt > 150;
  const badLoss = loss > 8;
  const midLoss = loss > 3;
  const thinPipe = availableKbps > 0 && availableKbps < 200;

  if (badRtt || badLoss || thinPipe) return 'poor';
  if (midRtt || midLoss || (availableKbps > 0 && availableKbps < 600)) return 'fair';
  return 'good';
}

/**
 * 下一次要给编码器的最大码率（kbps）。
 * 原则：弱网先降码率保住画面，再考虑分辨率；恢复时慢慢往上爬，避免抖动。
 */
export function nextMaxBitrate(current, { rtt = null, loss = 0, availableKbps = 0, width = 0 } = {}) {
  const cur = Math.max(0, Number(current) || 0);
  const quality = assessQuality({ rtt, loss, kbps: cur, availableKbps });
  const ceiling = availableKbps > 0 ? Math.round(availableKbps * 0.8) : 2500;

  if (quality === 'poor') {
    const floor = 120;
    const target = Math.min(ceiling, Math.round((cur || 400) * 0.6));
    return Math.max(floor, target);
  }
  if (quality === 'fair') {
    const target = Math.min(ceiling, Math.round((cur || 600) * 0.85));
    return Math.max(200, target);
  }
  // good：每次最多涨 20%，上限 2500kbps（720p30 足够）
  const grown = cur ? Math.round(cur * 1.2) : 900;
  return Math.min(2500, ceiling, Math.max(600, grown));
}

/** 弱网时是否应该主动关掉摄像头只留音频 */
export function shouldDowngradeToAudio({ rtt = null, loss = 0, availableKbps = 0, width = 0 } = {}) {
  if (availableKbps > 0 && availableKbps < 120) return true;
  if (loss > 20 && (rtt || 0) > 400) return true;
  if (width >= 1280 && availableKbps > 0 && availableKbps < 300) return true;
  return false;
}

/** 把等级翻译成中文 */
export function qualityLabel(quality) {
  return quality === 'poor' ? '网络较差' : quality === 'fair' ? '网络一般' : '网络良好';
}
