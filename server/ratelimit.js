'use strict';

/**
 * 滑动窗口限流器（内存实现，单进程足够）。
 * key 维度限流，支持不同规则。
 */
class RateLimiter {
  constructor() {
    this.buckets = new Map();
    this.lastSweep = Date.now();
  }

  /** 返回 {ok, remaining, retryAfterMs} */
  hit(key, limit, windowMs) {
    const t = Date.now();
    this.sweep(t);
    let b = this.buckets.get(key);
    if (!b) {
      b = { hits: [], blockedUntil: 0 };
      this.buckets.set(key, b);
    }
    if (b.blockedUntil > t) {
      return { ok: false, remaining: 0, retryAfterMs: b.blockedUntil - t };
    }
    b.hits = b.hits.filter((ts) => t - ts < windowMs);
    if (b.hits.length >= limit) {
      // 触发惩罚：等到窗口内最早一次过期
      const retryAfterMs = Math.max(250, windowMs - (t - b.hits[0]));
      return { ok: false, remaining: 0, retryAfterMs };
    }
    b.hits.push(t);
    return { ok: true, remaining: limit - b.hits.length, retryAfterMs: 0 };
  }

  sweep(t) {
    if (t - this.lastSweep < 60000) return;
    this.lastSweep = t;
    for (const [k, b] of this.buckets) {
      const newest = b.hits.length ? b.hits[b.hits.length - 1] : 0;
      if (b.blockedUntil < t && t - newest > 10 * 60000) this.buckets.delete(k);
    }
  }
}

const config = require('./config');

const limiter = new RateLimiter();
const RULES = config.rateLimits;

function check(rule, key) {
  const r = RULES[rule] || RULES.api;
  return limiter.hit(`${rule}:${key}`, r.limit, r.windowMs);
}

module.exports = { check, limiter, RULES };
