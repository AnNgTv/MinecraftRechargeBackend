'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { translate, rewriteIntrospection, convertCreateTable } = require('../db');

test('converts MySQL placeholders and common date expressions', () => {
  assert.equal(
    translate('SELECT * FROM orders WHERE id=? AND expires_at > DATE_ADD(NOW(), INTERVAL 30 MINUTE)'),
    "SELECT * FROM orders WHERE id=$1 AND expires_at > (CURRENT_TIMESTAMP + INTERVAL '30 minute')"
  );
});

test('converts DATE_SUB for rolling leaderboard windows', () => {
  assert.equal(
    translate('SELECT * FROM orders WHERE created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)'),
    "SELECT * FROM orders WHERE created_at >= (CURRENT_TIMESTAMP - INTERVAL '7 day')"
  );
});

test('converts MySQL enum, engine, unsigned and update timestamp syntax', () => {
  const sql = translate("CREATE TABLE IF NOT EXISTS example (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, state ENUM('pending','done') NOT NULL DEFAULT 'pending', count BIGINT UNSIGNED NOT NULL DEFAULT 0, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4");
  assert.match(sql, /id BIGSERIAL PRIMARY KEY/i);
  assert.match(sql, /state TEXT NOT NULL/i);
  assert.match(sql, /count NUMERIC\\(20,0\\) NOT NULL/i);
  assert.doesNotMatch(sql, /ENGINE=|CHARSET|ON UPDATE|AUTO_INCREMENT|UNSIGNED/i);
});

test('moves inline indexes out of CREATE TABLE for PostgreSQL', () => {
  const statements = convertCreateTable('CREATE TABLE IF NOT EXISTS sample (id BIGINT PRIMARY KEY, username VARCHAR(16) NOT NULL, INDEX idx_sample_username (username))');
  assert.equal(statements.length, 2);
  assert.match(statements[0], /CREATE TABLE IF NOT EXISTS sample/);
  assert.match(statements[1], /CREATE INDEX IF NOT EXISTS "idx_sample_username" ON "sample" \(username\)/);
});

test('converts INSERT IGNORE and ON DUPLICATE KEY UPDATE', () => {
  assert.equal(
    translate('INSERT IGNORE INTO links(username) VALUES(?)'),
    'INSERT INTO links(username) VALUES($1) ON CONFLICT DO NOTHING'
  );
  assert.equal(
    translate('INSERT INTO links(username) VALUES(?) ON CONFLICT (username) DO UPDATE SET username=EXCLUDED.username'),
    'INSERT INTO links(username) VALUES($1) ON CONFLICT (username) DO UPDATE SET username=EXCLUDED.username'
  );
});

test('converts MySQL conditional SUM and schema introspection', () => {
  assert.equal(translate("SELECT SUM(status='pending') AS pending FROM orders"), "SELECT SUM((status = 'pending')::int) AS pending FROM orders");
  assert.match(rewriteIntrospection("SHOW COLUMNS FROM nightmare_delivery_orders LIKE 'plugin_reference'").sql, /information_schema\.columns/);
  assert.match(rewriteIntrospection("SHOW INDEX FROM nightmare_delivery_orders WHERE Key_name='uq_delivery_plugin_reference'").sql, /pg_indexes/);
});

test('does not guess MySQL upsert conflict keys', () => {
  assert.throws(
    () => translate('INSERT INTO links(username) VALUES(?) ON DUPLICATE KEY UPDATE username=VALUES(username)'),
    /explicit PostgreSQL ON CONFLICT/
  );
});

test('converts ALTER TABLE MODIFY ENUM instead of skipping it', () => {
  const sql = translate("ALTER TABLE nightmare_card_recharges MODIFY source ENUM('live','legacy','plugin') NOT NULL DEFAULT 'live'");
  assert.match(sql, /ALTER COLUMN "source" TYPE TEXT/);
  assert.match(sql, /ALTER COLUMN "source" SET DEFAULT 'live'/);
  assert.match(sql, /ALTER COLUMN "source" SET NOT NULL/);
});

test('does not replace question marks inside SQL strings or comments', () => {
  assert.equal(
    translate("SELECT '?' AS literal, value FROM sample WHERE id=? -- ? is a comment"),
    "SELECT '?' AS literal, value FROM sample WHERE id=$1 -- ? is a comment"
  );
});

test('creates PostgreSQL triggers for MySQL ON UPDATE timestamp columns', () => {
  const original = "CREATE TABLE IF NOT EXISTS sample (id BIGINT PRIMARY KEY, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)";
  const statements = convertCreateTable(translate(original), original);
  assert.equal(statements.length, 4);
  assert.match(statements[1], /CREATE OR REPLACE FUNCTION/);
  assert.match(statements[2], /DROP TRIGGER IF EXISTS/);
  assert.match(statements[3], /CREATE TRIGGER .* BEFORE UPDATE/);
});

test('converts every MySQL TINYINT width to PostgreSQL SMALLINT', () => {
  assert.equal(translate('CREATE TABLE IF NOT EXISTS flags (enabled TINYINT(1), count TINYINT UNSIGNED)'), 'CREATE TABLE IF NOT EXISTS flags (enabled SMALLINT, count SMALLINT)');
});


test('preserves MySQL unsigned integer ranges in PostgreSQL types', () => {
  const sql = translate('CREATE TABLE IF NOT EXISTS amounts (big BIGINT UNSIGNED NOT NULL, medium INT UNSIGNED NOT NULL, small SMALLINT UNSIGNED NOT NULL, tiny TINYINT UNSIGNED NOT NULL)');
  assert.match(sql, /big NUMERIC\(20,0\) NOT NULL/i);
  assert.match(sql, /medium BIGINT NOT NULL/i);
  assert.match(sql, /small INTEGER NOT NULL/i);
  assert.match(sql, /tiny SMALLINT\\s+NOT NULL/i);
});

test('converts MySQL IF expressions used by delivery status updates', () => {
  assert.equal(
    translate("UPDATE orders SET paid=IF(? IN ('done','sent'),'yes',paid), delivered=IF(?='sent' OR ?='done',NOW(),delivered) WHERE id=?"),
    "UPDATE orders SET paid=CASE WHEN $1 IN ('done','sent') THEN 'yes' ELSE paid END, delivered=CASE WHEN $2='sent' OR $3='done' THEN CURRENT_TIMESTAMP ELSE delivered END WHERE id=$4"
  );
});


test('converts nested MySQL IF expressions without changing quoted text', () => {
  assert.equal(
    translate("SELECT IF(status='sent',IF(ready=1,'done','waiting'),'pending') AS state FROM orders WHERE id=?"),
    "SELECT CASE WHEN status='sent' THEN CASE WHEN ready=1 THEN 'done' ELSE 'waiting' END ELSE 'pending' END AS state FROM orders WHERE id=$1"
  );
});
