'use strict';

const { Pool } = require('pg');

function splitTopLevel(input) {
  const parts = [];
  let start = 0, depth = 0, quote = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) { if (ch === quote && input[i - 1] !== '\\') quote = null; continue; }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) { parts.push(input.slice(start, i).trim()); start = i + 1; }
  }
  parts.push(input.slice(start).trim());
  return parts.filter(Boolean);
}

function convertCreateTable(sql) {
  const match = sql.match(/^(CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+[\w"]+\s*)\(([\s\S]*)\)([\s\S]*)$/i);
  if (!match) return [sql];
  const head = match[1], body = match[2], tail = match[3];
  const kept = [], indexes = [];
  for (const def of splitTopLevel(body)) {
    const ix = def.match(/^(UNIQUE\s+)?(?:KEY|INDEX)\s+"?(\w+)"?\s*\(([^)]+)\)$/i);
    if (ix) indexes.push({ unique: Boolean(ix[1]), name: ix[2], columns: ix[3].replace(/"/g, '') });
    else kept.push(def);
  }
  const table = head.match(/TABLE\s+IF\s+NOT\s+EXISTS\s+([\w"]+)/i)?.[1]?.replace(/"/g, '');
  const statements = [head + '(' + kept.join(', ') + ')' + tail];
  if (table) for (const ix of indexes) statements.push('CREATE ' + (ix.unique ? 'UNIQUE ' : '') + 'INDEX IF NOT EXISTS "' + ix.name + '" ON "' + table + '" (' + ix.columns + ')');
  return statements;
}

function translate(sql) {
  if (/^ALTER\s+TABLE\s+[\w\"]+\s+MODIFY\s+/i.test(String(sql).trim())) return 'SELECT 1';
  let q = String(sql).trim().replace(/;+\s*$/, '');
  q = q.replace(/\bBIGINT(?:\s*\(\d+\))?\s+UNSIGNED\s+NOT\s+NULL\s+AUTO_INCREMENT\s+PRIMARY\s+KEY/gi, 'BIGSERIAL PRIMARY KEY')
       .replace(/\bINT(?:EGER)?(?:\s+UNSIGNED)?\s+NOT\s+NULL\s+AUTO_INCREMENT\s+PRIMARY\s+KEY/gi, 'SERIAL PRIMARY KEY')
       .replace(/\bBIGINT\s+UNSIGNED\b/gi, 'BIGINT')
       .replace(/\bINT\s+UNSIGNED\b/gi, 'INTEGER')
       .replace(/\bTINYINT\s*\(\s*1\s*\)/gi, 'SMALLINT')
       .replace(/\bDATETIME\b/gi, 'TIMESTAMP')
       .replace(/\bMEDIUMTEXT\b|\bLONGTEXT\b/gi, 'TEXT')
       .replace(/\bAUTO_INCREMENT\b/gi, '')
       .replace(/\bENGINE\s*=\s*\w+/gi, '')
       .replace(/\bDEFAULT\s+CHARSET\s*=\s*\w+/gi, '')
       .replace(/\bON\s+UPDATE\s+CURRENT_TIMESTAMP(?:\(\))?/gi, '')
       .replace(/\bENUM\s*\((?:'[^']*'\s*,?\s*)+\)/gi, 'TEXT');
  q = q.replace(/DATE_ADD\s*\(\s*NOW\s*\(\s*\)\s*,\s*INTERVAL\s+(\d+)\s+(MINUTE|MINUTES|HOUR|HOURS|DAY|DAYS|SECOND|SECONDS)\s*\)/gi,
    (_, n, unit) => "(CURRENT_TIMESTAMP + INTERVAL '" + n + ' ' + unit.toLowerCase() + "')");
  q = q.replace(/DATE_SUB\s*\(\s*NOW\s*\(\s*\)\s*,\s*INTERVAL\s+(\d+)\s+(MINUTE|MINUTES|HOUR|HOURS|DAY|DAYS|SECOND|SECONDS)\s*\)/gi,
    (_, n, unit) => "(CURRENT_TIMESTAMP - INTERVAL '" + n + ' ' + unit.toLowerCase() + "')");
  q = q.replace(/SUM\s*\(\s*([A-Za-z_][\w.]*)\s*=\s*'([^']*)'\s*\)/gi,
    (_, col, value) => "SUM((" + col + " = '" + value + "')::int)");
  const ignoreInsert = /\bINSERT\s+IGNORE\s+INTO\b/i.test(q);
  const hasDuplicateUpdate = /ON\s+DUPLICATE\s+KEY\s+UPDATE\s+/i.test(q);
  const insertColumns = q.match(/\bINSERT\s+INTO\s+[\w.]+\s*\(\s*"?([A-Za-z_][\w]*)/i);
  const conflictColumn = insertColumns?.[1];
  q = q.replace(/\bINSERT\s+IGNORE\s+INTO\b/gi, 'INSERT INTO');
  if (hasDuplicateUpdate) {
    if (!conflictColumn) throw new Error('Cannot infer PostgreSQL conflict key for MySQL ON DUPLICATE KEY UPDATE.');
    q = q.replace(/ON\s+DUPLICATE\s+KEY\s+UPDATE\s+/i, 'ON CONFLICT ("' + conflictColumn + '") DO UPDATE SET ');
  }
  q = q.replace(/\bVALUES\s*\(\s*([A-Za-z_][\w]*)\s*\)/gi, 'EXCLUDED.$1');
  q = q.replace(/\bMODIFY\s+([A-Za-z_][\w]*)\s+TEXT\b/gi, 'ALTER COLUMN $1 TYPE TEXT');
  q = q.replace(/\bADD\s+UNIQUE\s+KEY\s+"?([A-Za-z_][\w]*)"?\s*\(([^)]+)\)/gi, 'ADD CONSTRAINT $1 UNIQUE ($2)');
  q = q.replace(/\bIFNULL\s*\(/gi, 'COALESCE(');
  q = q.replace(/\bNOW\s*\(\s*\)/gi, 'CURRENT_TIMESTAMP');
  translate.paramIndex = 0;
  q = q.replace(/\?/g, () => '$' + (++translate.paramIndex));
  if (ignoreInsert && !/\bON\s+CONFLICT\b/i.test(q)) q += ' ON CONFLICT DO NOTHING';
  return q;
}
translate.paramIndex = 0;

function rewriteIntrospection(sql) {
  const columns = sql.match(/SHOW\s+COLUMNS\s+FROM\s+"?(\w+)"?\s+LIKE\s+'([^']+)'/i);
  if (columns) return { sql: "SELECT column_name AS \"Field\" FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '" + columns[1] + "' AND column_name = '" + columns[2] + "'", params: [] };
  const indexes = sql.match(/SHOW\s+INDEX\s+FROM\s+"?(\w+)"?\s+WHERE\s+Key_name\s*=\s*'([^']+)'/i);
  if (indexes) return { sql: "SELECT indexname AS \"Key_name\" FROM pg_indexes WHERE schemaname = current_schema() AND tablename = '" + indexes[1] + "' AND indexname = '" + indexes[2] + "'", params: [] };
  return null;
}

function normalizeResult(result, originalSql) {
  return { affectedRows: result.rowCount || 0, insertId: result.rows?.[0]?.id ?? 0, rowCount: result.rowCount || 0, command: result.command || String(originalSql).trim().split(/\s+/, 1)[0].toUpperCase() };
}

function createPool() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString && !process.env.PGHOST) throw new Error('DATABASE_URL or PGHOST is required for PostgreSQL.');
  const ssl = process.env.PGSSLMODE === 'require' || process.env.PGSSL === 'true'
    ? { rejectUnauthorized: process.env.PGSSL_REJECT_UNAUTHORIZED !== 'false' } : undefined;
  const pgPool = new Pool({
    ...(connectionString ? { connectionString } : { host: process.env.PGHOST, port: Number(process.env.PGPORT || 5432), user: process.env.PGUSER, password: process.env.PGPASSWORD, database: process.env.PGDATABASE }),
    ssl, max: Number(process.env.PGPOOL_MAX || 10), idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000
  });
  async function run(client, sql, params = []) {
    const introspection = rewriteIntrospection(sql);
    let statements;
    if (introspection) statements = [introspection.sql];
    else {
      const translated = translate(sql);
      statements = /^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS/i.test(translated) ? convertCreateTable(translated) : [translated];
    }
    let result;
    for (const statement of statements) {
      try { result = await client.query(statement, introspection ? [] : params); }
      catch (err) {
        if (err.code === '42701') err.code = 'ER_DUP_FIELDNAME';
        if (err.code === '42P07') err.code = 'ER_TABLE_EXISTS_ERROR';
        throw err;
      }
    }
    const isSelect = /^\s*(SELECT|WITH|SHOW)\b/i.test(String(sql));
    return isSelect ? [result.rows, result.fields] : [normalizeResult(result, sql), result.fields];
  }
  const facade = {
    query: (sql, params) => run(pgPool, sql, params),
    execute: (sql, params) => run(pgPool, sql, params),
    async getConnection() {
      const client = await pgPool.connect();
      return { query: (sql, params) => run(client, sql, params), execute: (sql, params) => run(client, sql, params),
        beginTransaction: () => client.query('BEGIN'), commit: () => client.query('COMMIT'), rollback: () => client.query('ROLLBACK'), release: () => client.release() };
    },
    end: () => pgPool.end(),
    on: (...args) => pgPool.on(...args)
  };
  pgPool.on('error', err => console.error('[PostgreSQL] Idle client error:', err.message));
  return facade;
}

module.exports = { createPool, translate, rewriteIntrospection, convertCreateTable };
