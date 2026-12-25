'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPool } = require('../db');

const pool = createPool();
const table = 'nightmare_pg_compat_test';

test('runs translated DDL and queries against a real PostgreSQL database', async () => {
  await pool.query('DROP TABLE IF EXISTS ' + table);
  await pool.query("CREATE TABLE IF NOT EXISTS " + table + " (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, username VARCHAR(32) NOT NULL UNIQUE, status ENUM('pending','done') NOT NULL DEFAULT 'pending', active TINYINT(1) NOT NULL DEFAULT 1, expires_at DATETIME NOT NULL, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, INDEX idx_pg_compat_status (status)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4");

  const expires = await pool.query('SELECT DATE_ADD(NOW(), INTERVAL 30 MINUTE) AS expires_at');
  assert.ok(expires[0][0].expires_at instanceof Date || typeof expires[0][0].expires_at === 'string');

  await pool.execute('INSERT IGNORE INTO ' + table + ' (username,status,expires_at) VALUES (?,?,DATE_ADD(NOW(), INTERVAL 30 MINUTE))', ['player-one', 'pending']);
  await pool.execute('INSERT IGNORE INTO ' + table + ' (username,status,expires_at) VALUES (?,?,DATE_ADD(NOW(), INTERVAL 30 MINUTE))', ['player-one', 'done']);\n  const [beforeUpdate] = await pool.query('SELECT updated_at FROM ' + table + ' WHERE username=?', ['player-one']);\n  await pool.query('SELECT pg_sleep(0.02)');\n  await pool.execute('UPDATE ' + table + ' SET status=? WHERE username=?', ['done', 'player-one']);\n  const [afterUpdate] = await pool.query('SELECT updated_at FROM ' + table + ' WHERE username=?', ['player-one']);\n  assert.ok(new Date(afterUpdate[0].updated_at) > new Date(beforeUpdate[0].updated_at));

  const [afterIgnore] = await pool.query('SELECT COUNT(*) AS total FROM ' + table);
  const [active] = await pool.query('SELECT active FROM ' + table + ' WHERE username=?', ['player-one']);
  assert.equal(Number(active[0].active), 1);
  assert.equal(Number(afterIgnore[0].total), 1);

  await pool.execute('INSERT INTO ' + table + ' (username,status,expires_at) VALUES (?,?,DATE_ADD(NOW(), INTERVAL 30 MINUTE)) ON CONFLICT (username) DO UPDATE SET status=EXCLUDED.status', ['player-one', 'done']);
  const [afterUpsert] = await pool.query('SELECT status FROM ' + table + ' WHERE username=?', ['player-one']);
  assert.equal(afterUpsert[0].status, 'done');

  const [sum] = await pool.query("SELECT SUM(status='done') AS total FROM " + table);
  assert.equal(Number(sum[0].total), 1);

  const [recent] = await pool.query('SELECT COUNT(*) AS total FROM ' + table + ' WHERE created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)');
  assert.equal(Number(recent[0].total), 1);

  const [columns] = await pool.query("SHOW COLUMNS FROM " + table + " LIKE 'expires_at'");
  assert.equal(columns.length, 1);
  const [indexes] = await pool.query("SHOW INDEX FROM " + table + " WHERE Key_name='idx_pg_compat_status'");
  assert.equal(indexes.length, 1);

  await pool.query("ALTER TABLE " + table + " MODIFY status ENUM('pending','done','expired') NOT NULL DEFAULT 'pending'");
  await pool.query('DROP TABLE IF EXISTS ' + table);
});

test.after(async () => {
  await pool.end();
});
