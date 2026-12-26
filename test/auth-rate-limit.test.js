'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAuthRateLimiter } = require('../auth-rate-limit');

function response() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    set(name, value) { this.headers[name] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test('allows requests under both IP and username limits', () => {
  const limit = createAuthRateLimiter({ windowMs: 60000, limits: { ip: 3, username: 2 } });
  for (let i = 0; i < 2; i++) {
    const res = response();
    let next = false;
    limit({ ip: '1.2.3.4', body: { username: 'PlayerOne' } }, res, () => { next = true; });
    assert.equal(next, true);
    assert.equal(res.statusCode, 200);
  }
});

test('blocks further attempts for a username and returns Retry-After', () => {
  const limit = createAuthRateLimiter({ windowMs: 60000, limits: { ip: 10, username: 2 } });
  for (let i = 0; i < 2; i++) limit({ ip: '1.2.3.4', body: { username: 'PlayerOne' } }, response(), () => {});
  const res = response();
  let next = false;
  limit({ ip: '5.6.7.8', body: { username: 'playerone' } }, res, () => { next = true; });
  assert.equal(next, false);
  assert.equal(res.statusCode, 429);
  assert.ok(Number(res.headers['Retry-After']) > 0);
});

test('blocks an IP after its configured limit', () => {
  const limit = createAuthRateLimiter({ windowMs: 60000, limits: { ip: 2, username: 10 } });
  for (const username of ['AlphaOne', 'BravoTwo']) {
    limit({ ip: '1.2.3.4', body: { username } }, response(), () => {});
  }
  const res = response();
  let next = false;
  limit({ ip: '1.2.3.4', body: { username: 'Charlie3' } }, res, () => { next = true; });
  assert.equal(next, false);
  assert.equal(res.statusCode, 429);
});
