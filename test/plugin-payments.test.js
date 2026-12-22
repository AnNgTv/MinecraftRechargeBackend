'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerPluginPayments } = require('../plugin-payments');

function setup(pool) {
  const routes = new Map();
  const app = {
    post(path, ...handlers) { routes.set('POST ' + path, handlers.at(-1)); },
    get(path, ...handlers) { routes.set('GET ' + path, handlers.at(-1)); }
  };
  registerPluginPayments(app, pool, (_req, _res, next) => next());
  return routes;
}

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test('requires plugin authentication middleware', () => {
  assert.throws(() => registerPluginPayments({ post() {}, get() {} }, {}, null),
    /requires plugin authentication/);
});

test('rejects invalid amount before opening a database connection', async () => {
  let connected = false;
  const routes = setup({ getConnection: async () => { connected = true; } });
  const res = response();
  await routes.get('POST /internal/plugin/payments/orders')(
    { body: { username: 'DuongZX', amount: 12345, destination: 'points' } }, res
  );
  assert.equal(res.statusCode, 400);
  assert.equal(connected, false);
});

test('rejects duplicate active order for the same player', async () => {
  const previous = {
    BANK_BIN: process.env.BANK_BIN,
    BANK_ACCOUNT: process.env.BANK_ACCOUNT,
    BANK_ACCOUNT_NAME: process.env.BANK_ACCOUNT_NAME,
    SEPAY_WEBHOOK_SECRET: process.env.SEPAY_WEBHOOK_SECRET,
    SEPAY_ACCOUNT_NUMBER: process.env.SEPAY_ACCOUNT_NUMBER
  };
  Object.assign(process.env, {
    BANK_BIN: '970422',
    BANK_ACCOUNT: '123456789',
    BANK_ACCOUNT_NAME: 'NIGHTMARE',
    SEPAY_WEBHOOK_SECRET: 'test-secret',
    SEPAY_ACCOUNT_NUMBER: '123456789'
  });
  try {
    const conn = {
      beginTransaction: async () => {},
      rollback: async () => {},
      release: () => {},
      execute: async (sql) => {
        if (sql.includes('SELECT minecraft_uuid')) return [[{ minecraft_uuid: 'uuid' }], []];
        if (sql.includes("status='pending'")) return [[{ id: 'existing-order' }], []];
        throw new Error('Unexpected SQL: ' + sql);
      }
    };
    const routes = setup({ getConnection: async () => conn });
    const res = response();
    await routes.get('POST /internal/plugin/payments/orders')(
      { body: { username: 'DuongZX', amount: 10000, destination: 'points' } }, res
    );
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.pendingOrderId, 'existing-order');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('creates a first-time points order with the configured bonus', async () => {
  const previous = {
    BANK_BIN: process.env.BANK_BIN,
    BANK_ACCOUNT: process.env.BANK_ACCOUNT,
    BANK_ACCOUNT_NAME: process.env.BANK_ACCOUNT_NAME,
    SEPAY_WEBHOOK_SECRET: process.env.SEPAY_WEBHOOK_SECRET,
    SEPAY_ACCOUNT_NUMBER: process.env.SEPAY_ACCOUNT_NUMBER,
    POINTS_PER_1000_VND: process.env.POINTS_PER_1000_VND,
    PAYMENT_EVENT_BONUS_PERCENT: process.env.PAYMENT_EVENT_BONUS_PERCENT
  };
  Object.assign(process.env, {
    BANK_BIN: '970422',
    BANK_ACCOUNT: '123456789',
    BANK_ACCOUNT_NAME: 'NIGHTMARE',
    SEPAY_WEBHOOK_SECRET: 'test-secret',
    SEPAY_ACCOUNT_NUMBER: '123456789',
    POINTS_PER_1000_VND: '10',
    PAYMENT_EVENT_BONUS_PERCENT: '0'
  });
  let inserted;
  const conn = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    execute: async (sql, params) => {
      if (sql.includes('SELECT minecraft_uuid')) return [[{ minecraft_uuid: 'uuid' }], []];
      if (sql.includes("status='pending'")) return [[], []];
      if (sql.includes('nightmare_server_bonus_claims')) return [[], []];
      if (sql.includes("transaction_type IN ('server','donation')")) return [[], []];
      if (sql.includes('INSERT INTO nightmare_payment_orders')) { inserted = params; return [{ affectedRows: 1 }, []]; }
      throw new Error('Unexpected SQL: ' + sql);
    }
  };
  try {
    const routes = setup({ getConnection: async () => conn });
    const res = response();
    await routes.get('POST /internal/plugin/payments/orders')(
      { body: { username: 'DuongZX', amount: 10000, destination: 'points' } }, res
    );
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.order.basePoints, 100);
    assert.equal(res.body.order.bonusPercent, 5);
    assert.equal(res.body.order.totalPoints, 105);
    assert.equal(inserted[3], 'donation');
    assert.equal(inserted[8], 105);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('rejects malformed order id without querying the database', async () => {
  let queried = false;
  const routes = setup({ execute: async () => { queried = true; } });
  const res = response();
  await routes.get('GET /internal/plugin/payments/orders/:id')({ params: { id: 'bad' } }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(queried, false);
});
