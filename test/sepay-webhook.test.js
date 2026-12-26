'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { validSePayWebhook, extractPaymentCode } = require('../payments');

function request(rawBody, timestamp, secret = 'unit-test-secret', signatureOverride) {
  const signature = signatureOverride || 'sha256=' + crypto.createHmac('sha256', secret)
    .update(timestamp + '.').update(rawBody).digest('hex');
  const headers = {
    'x-sepay-timestamp': timestamp,
    'x-sepay-signature': signature
  };
  return {
    rawBody,
    get(name) { return headers[String(name).toLowerCase()] || ''; }
  };
}

test('accepts a correctly signed recent raw request body', () => {
  const previous = process.env.SEPAY_WEBHOOK_SECRET;
  process.env.SEPAY_WEBHOOK_SECRET = 'unit-test-secret';
  try {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const raw = Buffer.from('{"id":123,"transferAmount":10000}');
    assert.equal(validSePayWebhook(request(raw, timestamp)), true);
  } finally {
    if (previous === undefined) delete process.env.SEPAY_WEBHOOK_SECRET;
    else process.env.SEPAY_WEBHOOK_SECRET = previous;
  }
});

test('rejects an invalid signature and a stale timestamp', () => {
  const previous = process.env.SEPAY_WEBHOOK_SECRET;
  process.env.SEPAY_WEBHOOK_SECRET = 'unit-test-secret';
  try {
    const raw = Buffer.from('{"id":123}');
    const now = Math.floor(Date.now() / 1000);
    assert.equal(validSePayWebhook(request(raw, String(now), 'unit-test-secret', 'sha256=bad')), false);
    assert.equal(validSePayWebhook(request(raw, String(now - 301))), false);
  } finally {
    if (previous === undefined) delete process.env.SEPAY_WEBHOOK_SECRET;
    else process.env.SEPAY_WEBHOOK_SECRET = previous;
  }
});

test('rejects missing raw body or missing webhook secret', () => {
  const previous = process.env.SEPAY_WEBHOOK_SECRET;
  delete process.env.SEPAY_WEBHOOK_SECRET;
  try {
    const timestamp = String(Math.floor(Date.now() / 1000));
    assert.equal(validSePayWebhook(request(Buffer.from('{}'), timestamp)), false);
  } finally {
    if (previous === undefined) delete process.env.SEPAY_WEBHOOK_SECRET;
    else process.env.SEPAY_WEBHOOK_SECRET = previous;
  }
});

test('extracts only a valid NIGHTMARE payment code', () => {
  assert.equal(extractPaymentCode({ content: 'Thanh toan NTCYT0123456789AB' }), 'NTCYT0123456789AB');
  assert.equal(extractPaymentCode({ description: 'NTCYT-not-a-code' }), null);
});
