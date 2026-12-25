'use strict';

const { Pool } = require('pg');

function splitTopLevel(input) {
  const parts = [];
  let start = 0, depth = 0, quote = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote && input[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) { parts.push(input.slice(start, i).trim()); start = i + 1; }
  }
  parts.push(input.slice(start).trim());
  return parts.filter(Boolean);
}

function convertCreateTable(sql, originalSql = sql) {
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
  if (table) for (const ix of indexes) {
    statements.push('CREATE ' + (ix.unique ? 'UNIQUE ' : '') + 'INDEX IF NOT EXISTS "' + ix.name + '" ON "' + table + '" (' + ix.columns + ')');
  }
  const updateColumns = [...String(originalSql).matchAll(/(?:^|,)\s*([A-Za-z_][\w]*)\s+(?:TIMESTAMP|DATETIME)[^,]*?\bON\s+UPDATE\s+CURRENT_TIMESTAMP(?:\(\))?/gi)].map(m => m[1]);
  for (const column of updateColumns) {
    const safe = (table + '_' + column).replace(/[^A-Za-z0-9_]/g, '_').toLowerCase();
    const fn = 'nmtcyt_touch_' + safe;
    const trigger = 'nmtcyt_trg_' + safe;
    statements.push('CREATE OR REPLACE FUNCTION "' + fn + '"() RETURNS trigger LANGUAGE plpgsql AS $nmtcyt$ BEGIN NEW."' + column + '" = CURRENT_TIMESTAMP; RETURN NEW; END; $nmtcyt$');
    statements.push('DROP TRIGGER IF EXISTS "' + trigger + '" ON "' + table + '"');
    statements.push('CREATE TRIGGER "' + trigger + '" BEFORE UPDATE ON "' + table + '" FOR EACH ROW EXECUTE FUNCTION "' + fn + '"()');
  }
  return statements;
}

// Convert MySQL's ALTER TABLE ... MODIFY COLUMN without silently skipping it.
function translateModify(sql) {
  const m = sql.match(/^ALTER\s+TABLE\s+([`"\w.]+)\s+MODIFY\s+(?:COLUMN\s+)?([`"\w]+)\s+([\s\S]+)$/i);
  if (!m) return null;
  const table = m[1].replace(/[`"]/g, '');
  const column = m[2].replace(/[`"]/g, '');
  let definition = m[3].trim().replace(/;\s*$/, '');
  const defaultMatch = definition.match(/\bDEFAULT\s+('(?:''|[^'])*'|[-+]?\d+(?:\.\d+)?|CURRENT_TIMESTAMP(?:\(\))?|NULL)/i);
  const notNull = /\bNOT\s+NULL\b/i.test(definition);
  const nullable = /\bNULL\b/i.test(definition) && !notNull;
  let type = definition.replace(/\bNOT\s+NULL\b|\bNULL\b|\bDEFAULT\s+('(?:''|[^'])*'|[-+]?\d+(?:\.\d+)?|CURRENT_TIMESTAMP(?:\(\))?)/ig, '').trim();
  type = type.replace(/\bENUM\s*\((?:'[^']*'\s*,?\s*)+\)/i, 'TEXT')
    .replace(/\bBIGINT\s+UNSIGNED\b/gi, 'NUMERIC(20,0)')
    .replace(/\bINT\s+UNSIGNED\b/gi, 'BIGINT')
    .replace(/\bSMALLINT\s+UNSIGNED\b/gi, 'INTEGER')
    .replace(/\bTINYINT(?:\s*\(\s*\d+\s*\))?/gi, 'SMALLINT')
    .replace(/\bDATETIME\b/i, 'TIMESTAMP')
    .replace(/\bUNSIGNED\b/ig, '');
  if (!type) throw new Error('Unsupported MySQL MODIFY definition: ' + sql);
  const clauses = ['ALTER COLUMN "' + column + '" TYPE ' + type];
  if (defaultMatch) clauses.push('ALTER COLUMN "' + column + '" SET DEFAULT ' + defaultMatch[1].replace(/\(\)/g, ''));
  if (notNull) clauses.push('ALTER COLUMN "' + column + '" SET NOT NULL');
  else if (nullable) clauses.push('ALTER COLUMN "' + column + '" DROP NOT NULL');
  if (!defaultMatch && /\bDEFAULT\b/i.test(definition)) throw new Error('Unsupported DEFAULT expression in: ' + sql);
  return 'ALTER TABLE "' + table + '" ' + clauses.join(', ');
}

// Replace positional placeholders only in SQL code, never inside literals/comments/quoted identifiers.
function replacePlaceholders(sql) {
  let out = '', index = 0, state = 'code';
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i], next = sql[i + 1];
    if (state === 'single') {
      out += ch;
      if (ch === "'" && next === "'") { out += next; i++; }
      else if (ch === "'" && sql[i - 1] !== '\\') state = 'code';
      continue;
    }
    if (state === 'double' || state === 'backtick') {
      out += ch;
      const end = state === 'double' ? '"' : '`';
      if (ch === end) {
        if (next === end) { out += next; i++; }
        else state = 'code';
      }
      continue;
    }
    if (state === 'line') { out += ch; if (ch === '\n') state = 'code'; continue; }
    if (state === 'block') { out += ch; if (ch === '*' && next === '/') { out += next; i++; state = 'code'; } continue; }
    if (ch === "'") { state = 'single'; out += ch; }
    else if (ch === '"') { state = 'double'; out += ch; }
    else if (ch === '`') { state = 'backtick'; out += ch; }
    else if (ch === '-' && next === '-') { state = 'line'; out += ch + next; i++; }
    else if (ch === '/' && next === '*') { state = 'block'; out += ch + next; i++; }
    else if (ch === '#' ) { state = 'line'; out += ch; }
    else if (ch === '?') out += '$' + (++index);
    else out += ch;
  }
  return out;
}

function convertIfExpressions(sql) {
  let out = '', i = 0, quote = null;
  while (i < sql.length) {
    const ch = sql[i];
    if (quote) {
      out += ch;
      if (ch === quote && sql[i - 1] !== '\\') quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; out += ch; i++; continue; }
    const match = sql.slice(i).match(/^IF\s*\(/i);
    if (!match) { out += ch; i++; continue; }
    const open = i + match[0].length - 1;
    let depth = 1, j = open + 1, innerQuote = null;
    for (; j < sql.length && depth > 0; j++) {
      const c = sql[j];
      if (innerQuote) {
        if (c === innerQuote && sql[j - 1] !== '\\') innerQuote = null;
      } else if (c === "'" || c === '"') innerQuote = c;
      else if (c === '(') depth++;
      else if (c === ')') depth--;
    }
    if (depth !== 0) { out += ch; i++; continue; }
    const args = splitTopLevel(sql.slice(open + 1, j - 1)).map(convertIfExpressions);
    if (args.length !== 3) { out += sql.slice(i, j); i = j; continue; }
    out += 'CASE WHEN ' + args[0] + ' THEN ' + args[1] + ' ELSE ' + args[2] + ' END';
    i = j;
  }
  return out;
}

function translate(sql) {
  const original = String(sql).trim().replace(/;+\s*$/, '');
  const modify = translateModify(original);
  if (modify) return modify;
  let q = original
    .replace(/\bBIGINT(?:\s*\(\d+\))?\s+UNSIGNED\s+NOT\s+NULL\s+AUTO_INCREMENT\s+PRIMARY\s+KEY/gi, 'BIGSERIAL PRIMARY KEY')
    .replace(/\bINT(?:EGER)?(?:\s+UNSIGNED)?\s+NOT\s+NULL\s+AUTO_INCREMENT\s+PRIMARY\s+KEY/gi, 'BIGSERIAL PRIMARY KEY')
    .replace(/\bBIGINT\s+UNSIGNED\b/gi, 'NUMERIC(20,0)')
    .replace(/\bINT\s+UNSIGNED\b/gi, 'BIGINT')
    .replace(/\bSMALLINT\s+UNSIGNED\b/gi, 'INTEGER')
    .replace(/\bTINYINT(?:\s*\(\s*\d+\s*\))?/gi, 'SMALLINT')
    .replace(/\bUNSIGNED\b/gi, '')
    .replace(/(\bSMALLINT)\s+\)/gi, '$1)')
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
  if (/\bON\s+DUPLICATE\s+KEY\s+UPDATE\b/i.test(q)) {
    throw new Error('Ambiguous ON DUPLICATE KEY UPDATE. Use an explicit PostgreSQL ON CONFLICT (key) clause in the query.');
  }
  q = q.replace(/\bINSERT\s+IGNORE\s+INTO\b/gi, 'INSERT INTO');
  q = q.replace(/\bMODIFY\s+([A-Za-z_][\w]*)\s+TEXT\b/gi, 'ALTER COLUMN $1 TYPE TEXT');
  q = q.replace(/\bADD\s+UNIQUE\s+KEY\s+"?([A-Za-z_][\w]*)"?\s*\(([^)]+)\)/gi, 'ADD CONSTRAINT $1 UNIQUE ($2)');
  // MySQL IF(condition, true_value, false_value) -> PostgreSQL CASE.
  q = convertIfExpressions(q);
  q = q.replace(/\bIFNULL\s*\(/gi, 'COALESCE(');
  q = q.replace(/\bNOW\s*\(\s*\)/gi, 'CURRENT_TIMESTAMP');
  q = replacePlaceholders(q);
  if (/\bINSERT\s+INTO\b/i.test(q) && /\bIGNORE\b/i.test(original)) q += ' ON CONFLICT DO NOTHING';
  return q;
}

function rewriteIntrospection(sql) {
  let m = String(sql).match(/SHOW\s+COLUMNS\s+FROM\s+"?([\w]+)"?\s+LIKE\s+'([^']+)'/i);
  if (m) return {
    sql: 'SELECT column_name AS "Field" FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2',
    params: [m[1], m[2]]
  };
  m = String(sql).match(/SHOW\s+INDEX\s+FROM\s+"?([\w]+)"?\s+WHERE\s+Key_name\s*=\s*'([^']+)'/i);
  if (m) return {
    sql: 'SELECT indexname AS "Key_name" FROM pg_indexes WHERE schemaname = current_schema() AND tablename = $1 AND indexname = $2',
    params: [m[1], m[2]]
  };
  return null;
}

function normalizeResult(result, originalSql) {
  return {
    affectedRows: result.rowCount || 0,
    insertId: result.rows?.[0]?.id ?? 0,
    rowCount: result.rowCount || 0,
    command: result.command || String(originalSql).trim().split(/\s+/, 1)[0].toUpperCase()
  };
}

function createPool() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString && !process.env.PGHOST) throw new Error('DATABASE_URL or PGHOST is required for PostgreSQL.');
  const ssl = process.env.PGSSLMODE === 'require' || process.env.PGSSL === 'true'
    ? { rejectUnauthorized: process.env.PGSSL_REJECT_UNAUTHORIZED !== 'false' } : undefined;
  const pgPool = new Pool({
    ...(connectionString ? { connectionString } : {
      host: process.env.PGHOST, port: Number(process.env.PGPORT || 5432),
      user: process.env.PGUSER, password: process.env.PGPASSWORD, database: process.env.PGDATABASE
    }),
    ssl, max: Number(process.env.PGPOOL_MAX || 10),
    idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000
  });
  async function run(client, sql, params = []) {
    const introspection = rewriteIntrospection(sql);
    const statements = introspection ? [introspection.sql] : (
      /^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS/i.test(String(sql).trim())
        ? convertCreateTable(translate(sql), sql) : [translate(sql)]
    );
    let result;
    for (const statement of statements) {
      try { result = await client.query(statement, introspection ? introspection.params : params); }
      catch (err) {
        // Preserve the MySQL-style error codes expected by existing route handlers.
        const pgErrorMap = {
          '23505': 'ER_DUP_ENTRY',
          '23503': 'ER_NO_REFERENCED_ROW_2',
          '23502': 'ER_BAD_NULL_ERROR',
          '42701': 'ER_DUP_FIELDNAME',
          '42703': 'ER_BAD_FIELD_ERROR',
          '42P07': 'ER_TABLE_EXISTS_ERROR'
        };
        if (pgErrorMap[err.code]) err.code = pgErrorMap[err.code];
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
      return {
        query: (sql, params) => run(client, sql, params),
        execute: (sql, params) => run(client, sql, params),
        beginTransaction: () => client.query('BEGIN'),
        commit: () => client.query('COMMIT'),
        rollback: () => client.query('ROLLBACK'),
        release: () => client.release()
      };
    },
    end: () => pgPool.end(),
    on: (...args) => pgPool.on(...args)
  };
  pgPool.on('error', err => console.error('[PostgreSQL] Idle client error:', err.message));
  return facade;
}

module.exports = { createPool, translate, rewriteIntrospection, convertCreateTable, replacePlaceholders };
