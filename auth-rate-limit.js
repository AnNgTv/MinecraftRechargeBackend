'use strict';

function createAuthRateLimiter({ windowMs, limits }) {
  if (!Number.isFinite(windowMs) || windowMs < 1 || !limits || typeof limits !== 'object') {
    throw new TypeError('A positive windowMs and limits map are required.');
  }
  const buckets = new Map();

  return function authRateLimit(req, res, next) {
    const now = Date.now();
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(key);
    }

    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 128);
    const username = typeof req.body?.username === 'string'
      ? req.body.username.trim().toLowerCase().slice(0, 32)
      : '';
    const keys = [{ key: 'ip:' + ip, limit: Number(limits.ip) }];
    if (username) keys.push({ key: 'username:' + username, limit: Number(limits.username) });

    let retryAfter = 0;
    for (const item of keys) {
      if (!Number.isInteger(item.limit) || item.limit < 1) continue;
      const bucket = buckets.get(item.key);
      if (bucket && bucket.count >= item.limit) {
        retryAfter = Math.max(retryAfter, Math.ceil((bucket.resetAt - now) / 1000));
      }
    }
    if (retryAfter > 0) {
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({
        status: 'error',
        message: 'Bạn thao tác quá nhanh. Vui lòng thử lại sau.',
        retryAfter
      });
    }

    for (const item of keys) {
      if (!Number.isInteger(item.limit) || item.limit < 1) continue;
      const bucket = buckets.get(item.key);
      if (bucket) bucket.count += 1;
      else buckets.set(item.key, { count: 1, resetAt: now + windowMs });
    }
    next();
  };
}

module.exports = { createAuthRateLimiter };
