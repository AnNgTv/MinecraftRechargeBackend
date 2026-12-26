'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPool } = require('../db');

test('requires explicit MySQL settings and does not reuse a PostgreSQL DATABASE_URL', () => {
  const saved = {
    MYSQL_URL: process.env.MYSQL_URL,
    MYSQL_HOST: process.env.MYSQL_HOST,
    MYSQL_PORT: process.env.MYSQL_PORT,
    MYSQL_USER: process.env.MYSQL_USER,
    MYSQL_PASSWORD: process.env.MYSQL_PASSWORD,
    MYSQL_DATABASE: process.env.MYSQL_DATABASE,
    DATABASE_URL: process.env.DATABASE_URL
  };
  try {
    for (const key of ['MYSQL_URL','MYSQL_HOST','MYSQL_PORT','MYSQL_USER','MYSQL_PASSWORD','MYSQL_DATABASE']) delete process.env[key];
    process.env.DATABASE_URL = 'postgres://legacy:legacy@localhost:5432/legacy';
    assert.throws(() => createPool(), /MYSQL_URL or MYSQL_HOST/);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('accepts a MySQL URL without opening a network connection', async () => {
  const saved = {
    MYSQL_URL: process.env.MYSQL_URL,
    MYSQL_SSL: process.env.MYSQL_SSL
  };
  let pool;
  try {
    process.env.MYSQL_URL = 'mysql://nightmare:secret@127.0.0.1:3306/nightmare_tcyt';
    process.env.MYSQL_SSL = 'false';
    pool = createPool();
    assert.ok(pool);
  } finally {
    if (pool) await pool.end();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
