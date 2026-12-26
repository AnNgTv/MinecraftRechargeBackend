'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { registerPayments } = require('../payments');

const SECRET = 'sepay-integration-test-secret';
const ACCOUNT = '9988776655';
const CODE = 'NTCYT0123456789AB';

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

function signedRequest(payload, overrides = {}) {
  const rawBody = Buffer.from(JSON.stringify(payload));
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = 'sha256=' + crypto.createHmac('sha256', SECRET)
    .update(timestamp + '.').update(rawBody).digest('hex');
  const headers = {
    'x-sepay-timestamp': timestamp,
    'x-sepay-signature': signature,
    'content-type': 'application/json',
    ...overrides.headers
  };
  return {
    rawBody,
    get(name) { return headers[String(name).toLowerCase()] || ''; }
  };
}

async function setup({ order, duplicate = false } = {}) {
  const previous = {
    SEPAY_WEBHOOK_SECRET: process.env.SEPAY_WEBHOOK_SECRET,
    SEPAY_ACCOUNT_NUMBER: process.env.SEPAY_ACCOUNT_NUMBER
  };
  process.env.SEPAY_WEBHOOK_SECRET = SECRET;
  process.env.SEPAY_ACCOUNT_NUMBER = ACCOUNT;

  const state = { eventStatus: null, orderStatus: order?.status || 'pending', needsReview: false,
    commands: 0, commits: 0, rollbacks: 0, releases: 0, duplicate };
  const conn = {
    async beginTransaction() {},
    async commit() { state.commits++; },
    async rollback() { state.rollbacks++; },
    release() { state.releases++; },
    async execute(sql) {
      if (sql.includes('INSERT IGNORE INTO nightmare_payment_events')) {
        return [{ affectedRows: state.duplicate ? 0 : 1 }, []];
      }
      if (sql.includes('SELECT id,username,transaction_type')) {
        return [[order || {
          id: 'order-1', username: 'PlayerOne', transaction_type: 'server',
          amount_vnd: 10000, total_points: 100, status: 'pending', not_expired: 1
        }], []];
      }
      if (sql.includes("SET status='ignored'")) { state.eventStatus = 'ignored'; return [{ affectedRows: 1 }, []]; }
      if (sql.includes("SET status='unmatched'")) { state.eventStatus = 'unmatched'; return [{ affectedRows: 1 }, []]; }
      if (sql.includes("SET status='amount_mismatch'")) { state.eventStatus = 'amount_mismatch'; return [{ affectedRows: 1 }, []]; }
      if (sql.includes("SET status='late_payment_review'")) { state.eventStatus = 'late_payment_review'; return [{ affectedRows: 1 }, []]; }
      if (sql.includes("SET status='needs_review'")) { state.needsReview = true; return [{ affectedRows: 1 }, []]; }
      if (sql.includes("UPDATE nightmare_payment_events SET status='paid'")) { state.eventStatus = 'paid'; return [{ affectedRows: 1 }, []]; }
      if (sql.includes("UPDATE nightmare_payment_orders SET status='paid'")) { state.orderStatus = 'paid'; return [{ affectedRows: 1 }, []]; }
      if (sql.includes('INSERT INTO nightmare_game_commands')) { state.commands++; return [{ affectedRows: 1 }, []]; }
      throw new Error('Unexpected SQL in test: ' + sql);
    }
  };
  const pool = {
    async query() { return [[], []]; },
    async getConnection() { return conn; }
  };
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set('GET ' + path, handlers.at(-1)); },
    post(path, ...handlers) { routes.set('POST ' + path, handlers.at(-1)); }
  };
  await registerPayments(app, pool, (_req, _res, next) => next(), async () => {}, null);
  return {
    handler: routes.get('POST /webhooks/sepay'),
    state,
    restore() {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  };
}

test('ignores a transfer sent to the wrong bank account', async () => {
  const ctx = await setup();
  try {
    const res = response();
    await ctx.handler(signedRequest({
      id: 'tx-wrong-account', transferAmount: 10000, transferType: 'in',
      accountNumber: '0000000000', content: CODE
    }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(ctx.state.eventStatus, 'ignored');
    assert.equal(ctx.state.commands, 0);
  } finally { ctx.restore(); }
});

test('does not query or credit an unmatched payment code', async () => {
  const ctx = await setup();
  try {
    const res = response();
    await ctx.handler(signedRequest({
      id: 'tx-no-code', transferAmount: 10000, transferType: 'in',
      accountNumber: ACCOUNT, content: 'unrelated transfer'
    }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(ctx.state.eventStatus, 'ignored');
    assert.equal(ctx.state.commands, 0);
  } finally { ctx.restore(); }
});

test('records an exact amount mismatch without crediting points', async () => {
  const ctx = await setup();
  try {
    const res = response();
    await ctx.handler(signedRequest({
      id: 'tx-wrong-amount', transferAmount: 20000, transferType: 'in',
      accountNumber: ACCOUNT, content: CODE
    }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.reason, 'amount_mismatch');
    assert.equal(ctx.state.eventStatus, 'amount_mismatch');
    assert.equal(ctx.state.commands, 0);
  } finally { ctx.restore(); }
});

test('marks a late payment for staff review rather than crediting it', async () => {
  const ctx = await setup({ order: {
    id: 'order-late', username: 'PlayerOne', transaction_type: 'server',
    amount_vnd: 10000, total_points: 100, status: 'pending', not_expired: 0
  } });
  try {
    const res = response();
    await ctx.handler(signedRequest({
      id: 'tx-late', transferAmount: 10000, transferType: 'in',
      accountNumber: ACCOUNT, content: CODE
    }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.needsReview, true);
    assert.equal(ctx.state.needsReview, true);
    assert.equal(ctx.state.commands, 0);
    assert.equal(ctx.state.eventStatus, 'late_payment_review');
  } finally { ctx.restore(); }
});

test('credits a valid exact-match server payment once', async () => {
  const ctx = await setup();
  try {
    const res = response();
    await ctx.handler(signedRequest({
      id: 'tx-valid', transferAmount: 10000, transferType: 'in',
      accountNumber: ACCOUNT, content: CODE
    }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.matched, true);
    assert.equal(ctx.state.orderStatus, 'paid');
    assert.equal(ctx.state.eventStatus, 'paid');
    assert.equal(ctx.state.commands, 1);
    assert.equal(ctx.state.commits, 1);
  } finally { ctx.restore(); }
});

test('acknowledges a duplicate provider transaction without crediting twice', async () => {
  const ctx = await setup({ duplicate: true });
  try {
    const res = response();
    await ctx.handler(signedRequest({
      id: 'tx-duplicate', transferAmount: 10000, transferType: 'in',
      accountNumber: ACCOUNT, content: CODE
    }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.duplicate, true);
    assert.equal(ctx.state.commands, 0);
    assert.equal(ctx.state.commits, 1);
  } finally { ctx.restore(); }
});
