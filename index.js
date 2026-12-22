require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const { Rcon } = require('rcon-client');
const axios = require('axios');
const cors = require('cors');

const fs = require('fs');
const path = require('path');

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');
const crypto = require('crypto');

const app = express();
const allowedOrigins = new Set(
    String(process.env.CORS_ALLOWED_ORIGINS || 'https://anngtv.github.io')
        .split(',').map(origin => origin.trim()).filter(Boolean)
);
app.use(cors({
    origin(origin, callback) {
        // Non-browser clients (Minecraft plugin, server-to-server requests) have no Origin.
        if (!origin || allowedOrigins.has(origin)) return callback(null, true);
        return callback(null, false);
    }
}));
app.use(bodyParser.json({ verify: (req, res, buffer) => { req.rawBody = Buffer.from(buffer); } }));
app.use(bodyParser.urlencoded({ extended: true }));

const PORT = process.env.PORT || 3000;
const DATABASE_FILE = path.join(__dirname, 'recharges.json');
const HISTORY_FILE = path.join(__dirname, 'history.json');
const RECHARGE_TX_FILE = path.join(__dirname, 'recharge-transactions.json');
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    throw new Error('JWT_SECRET is required. Configure it in the production environment.');
}

// Cấu hình MySQL (AuthMe)
if (!process.env.DB_PASS) {
    throw new Error('DB_PASS is required. Configure the production database password in the environment.');
}
const dbConfig = {
    host: process.env.DB_HOST || '127.0.0.1',
    port: parseInt(process.env.DB_PORT || '3306'),
    user: process.env.DB_USER || 'authme',
    password: process.env.DB_PASS,
    database: process.env.DB_NAME || 'authme'
};

const pool = mysql.createPool(dbConfig);
const PLUGIN_SHARED_KEY = process.env.PLUGIN_SHARED_KEY || '';
const ADMIN_SHARED_KEY = process.env.ADMIN_SHARED_KEY || process.env['admin-shared-key'] || '';
const DISCORD_BOT_SHARED_KEY = process.env.DISCORD_BOT_SHARED_KEY || '';

async function ensureSyncSchema() {
    await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_player_sync (
        minecraft_uuid VARCHAR(36) PRIMARY KEY,
        username VARCHAR(16) NOT NULL,
        rank_name VARCHAR(64) NOT NULL,
        points BIGINT UNSIGNED NOT NULL DEFAULT 0,
        balance DECIMAL(20,2) NOT NULL DEFAULT 0,
        synced_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_nightmare_sync_username (username)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_game_commands (
        id CHAR(36) PRIMARY KEY,
        username VARCHAR(16) NOT NULL,
        command_type ENUM('points','money') NOT NULL,
        amount BIGINT UNSIGNED NOT NULL,
        status ENUM('pending','approved','rejected','processing','completed','failed') NOT NULL DEFAULT 'pending',
        result_message VARCHAR(255) NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        claimed_at TIMESTAMP NULL,
        completed_at TIMESTAMP NULL,
        reviewed_by VARCHAR(64) NULL,
        reviewed_at TIMESTAMP NULL,
        notification_delivered_at TIMESTAMP NULL,
        INDEX idx_nightmare_commands_user (username, created_at),
        INDEX idx_nightmare_commands_status (status, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    // Upgrade databases created by earlier plugin/backend builds.
    await pool.query("ALTER TABLE nightmare_game_commands MODIFY status ENUM('pending','approved','rejected','processing','completed','failed') NOT NULL DEFAULT 'pending'");
    for (const column of [
        ['reviewed_by', 'VARCHAR(64) NULL'],
        ['reviewed_at', 'TIMESTAMP NULL'],
        ['notification_delivered_at', 'TIMESTAMP NULL']
    ]) {
        try { await pool.query(`ALTER TABLE nightmare_game_commands ADD COLUMN ${column[0]} ${column[1]}`); }
        catch (err) { if (err.code !== 'ER_DUP_FIELDNAME') throw err; }
    }
}

async function ensureDiscordSchema() {
    await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_discord_links (
        minecraft_username VARCHAR(16) NOT NULL PRIMARY KEY,
        discord_user_id VARCHAR(20) NOT NULL UNIQUE,
        discord_username VARCHAR(64) NOT NULL,
        discord_global_name VARCHAR(64) NULL,
        linked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_discord_link_states (
        nonce CHAR(64) PRIMARY KEY,
        minecraft_username VARCHAR(16) NOT NULL,
        expires_at DATETIME NOT NULL,
        used_at DATETIME NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_discord_link_expiry (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}
function requirePluginKey(req, res, next) {
    const supplied = req.get('X-Plugin-Key') || '';
    if (!PLUGIN_SHARED_KEY || supplied.length !== PLUGIN_SHARED_KEY.length ||
        !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(PLUGIN_SHARED_KEY))) {
        return res.status(403).json({ status: 'error', message: 'Plugin authentication failed' });
    }
    next();
}

function requireAdminKey(req, res, next) {
    const supplied = req.get('X-Admin-Key') || '';
    if (!ADMIN_SHARED_KEY || supplied.length !== ADMIN_SHARED_KEY.length ||
        !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(ADMIN_SHARED_KEY))) {
        return res.status(403).json({ status: 'error', message: 'Admin approval authentication failed' });
    }
    next();
}

function requireDiscordKey(req, res, next) {
    const supplied = req.get('X-Discord-Key') || '';
    if (!DISCORD_BOT_SHARED_KEY || supplied.length !== DISCORD_BOT_SHARED_KEY.length ||
        !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(DISCORD_BOT_SHARED_KEY))) {
        return res.status(403).json({ status: 'error', message: 'Discord bot authentication failed' });
    }
    next();
}

// Helper check password AuthMe ($SHA$salt$hash)
function verifyAuthMePassword(password, storedHash) {
    if (!storedHash) return false;
    const parts = storedHash.split('$');
    if (parts.length === 4 && parts[1] === 'SHA') {
        const salt = parts[2];
        const hash = parts[3];
        const computedHash = crypto.createHash('sha256').update(
            crypto.createHash('sha256').update(password).digest('hex') + salt
        ).digest('hex');
        return computedHash === hash;
    }
    // Hỗ trợ BCrypt nếu AuthMe cấu hình BCrypt
    if (storedHash.startsWith('$2a$') || storedHash.startsWith('$2b$')) {
        return bcrypt.compareSync(password, storedHash);
    }
    return false;
}

// Helper tạo hash AuthMe ($SHA$salt$hash)
function hashAuthMePassword(password) {
    const salt = crypto.randomBytes(8).toString('hex');
    const hash = crypto.createHash('sha256').update(
        crypto.createHash('sha256').update(password).digest('hex') + salt
    ).digest('hex');
    return `$SHA$${salt}$${hash}`;
}

// Card recharge state is stored in MySQL. Legacy JSON is imported idempotently on startup.
let cardRechargeSchemaPromise;
function toMysqlDate(value) {
    if (value == null || value === '') return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 19).replace('T', ' ');
}
async function ensureCardRechargeSchema() {
    if (!cardRechargeSchemaPromise) {
        cardRechargeSchemaPromise = (async () => {
            await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_legacy_recharge_totals (
                username VARCHAR(16) PRIMARY KEY,
                total_vnd BIGINT UNSIGNED NOT NULL DEFAULT 0,
                last_update DATETIME NULL
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
            await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_recharge_history (
                id CHAR(64) PRIMARY KEY,
                username VARCHAR(16) NOT NULL,
                amount BIGINT UNSIGNED NOT NULL,
                occurred_at DATETIME NOT NULL,
                INDEX idx_legacy_recharge_history_date (occurred_at)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
            await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_card_recharges (
                request_id VARCHAR(100) PRIMARY KEY,
                username VARCHAR(16) NOT NULL,
                telco VARCHAR(24) NOT NULL,
                requested_value BIGINT UNSIGNED NOT NULL,
                status VARCHAR(32) NOT NULL,
                source ENUM('live','legacy','napthex') NOT NULL DEFAULT 'live',
                code_hash CHAR(64) NULL,
                serial_hash CHAR(64) NULL,
                provider_response_status VARCHAR(32) NULL,
                provider_status VARCHAR(32) NULL,
                callback_value BIGINT UNSIGNED NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                submitted_at DATETIME NULL,
                updated_at DATETIME NULL,
                credited_at DATETIME NULL,
                discord_notified_at DATETIME NULL,
                provider_transaction_id VARCHAR(120) NULL,
                INDEX idx_card_recharge_user (username, created_at),
                INDEX idx_card_recharge_status (status, created_at)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
            await pool.query("ALTER TABLE nightmare_card_recharges MODIFY source ENUM('live','legacy','napthex') NOT NULL DEFAULT 'live'");
            for (const column of [
                ['discord_notified_at', 'DATETIME NULL'],
                ['provider_transaction_id', 'VARCHAR(120) NULL']
            ]) {
                try { await pool.query(`ALTER TABLE nightmare_card_recharges ADD COLUMN ${column[0]} ${column[1]}`); }
                catch (err) { if (err.code !== 'ER_DUP_FIELDNAME') throw err; }
            }
            try {
                const legacy = JSON.parse(fs.readFileSync(RECHARGE_TX_FILE, 'utf8'));
                if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
                    for (const [requestId, tx] of Object.entries(legacy)) {
                        if (!tx || typeof tx !== 'object' || !validMinecraftUsername(String(tx.username || '')) ||
                            !positiveInteger(tx.requested_value)) continue;
                        await pool.execute(`INSERT IGNORE INTO nightmare_card_recharges
                            (request_id, username, telco, requested_value, status, source, provider_response_status,
                             provider_status, callback_value, created_at, submitted_at, updated_at, credited_at)
                            VALUES (?, ?, ?, ?, ?, 'legacy', ?, ?, ?, COALESCE(?, NOW()), ?, ?, ?)`, [
                            String(tx.request_id || requestId).slice(0, 100), tx.username,
                            String(tx.telco || 'UNKNOWN').slice(0, 24), Number(tx.requested_value),
                            String(tx.status || 'manual_review').slice(0, 32),
                            tx.provider_response_status == null ? null : String(tx.provider_response_status).slice(0, 32),
                            tx.provider_status == null ? null : String(tx.provider_status).slice(0, 32),
                            positiveInteger(tx.callback_value),
                            toMysqlDate(tx.created_at), toMysqlDate(tx.submitted_at),
                            toMysqlDate(tx.updated_at), toMysqlDate(tx.credited_at)
                        ]);
                    }
                }
            } catch (err) {
                if (err.code !== 'ENOENT') console.error('[Card recharge] Legacy transaction import failed:', err.code || 'INVALID_LEGACY_DATA');
            }
            try {
                const totals = JSON.parse(fs.readFileSync(DATABASE_FILE, 'utf8'));
                if (Array.isArray(totals)) {
                    for (const item of totals) {
                        const username = String(item?.username || '');
                        const total = Number(item?.total);
                        if (!validMinecraftUsername(username) || !Number.isSafeInteger(total) || total < 0) continue;
                        await pool.execute(`INSERT IGNORE INTO nightmare_legacy_recharge_totals
                            (username,total_vnd,last_update) VALUES (?,?,?)`,
                            [username, total, toMysqlDate(item.lastUpdate)]);
                    }
                }
            } catch (err) {
                if (err.code !== 'ENOENT') console.error('[Card recharge] Legacy totals import failed:', err.code || 'INVALID_LEGACY_DATA');
            }
            try {
                const history = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
                if (Array.isArray(history)) {
                    for (const [historyIndex, item] of history.entries()) {
                        const username = String(item?.username || '');
                        const amount = positiveInteger(item?.amount);
                        const occurredAt = toMysqlDate(item?.date);
                        if (!validMinecraftUsername(username) || !amount || !occurredAt) continue;
                        const id = crypto.createHash('sha256')
                            .update(username.toLowerCase() + '|' + amount + '|' + occurredAt + '|' + historyIndex).digest('hex');
                        await pool.execute(`INSERT IGNORE INTO nightmare_recharge_history
                            (id,username,amount,occurred_at) VALUES (?,?,?,?)`,
                            [id, username, amount, occurredAt]);
                    }
                }
            } catch (err) {
                if (err.code !== 'ENOENT') console.error('[Card recharge] Legacy history import failed:', err.code || 'INVALID_LEGACY_DATA');
            }
        })().catch(err => { cardRechargeSchemaPromise = null; throw err; });
    }
    return cardRechargeSchemaPromise;
}


// NapTheX plugin -> backend: record a recharge only after the plugin has verified and credited it.
// The shared plugin key is required; card PIN/serial values are never accepted or stored here.
app.post('/internal/plugin/napthex/recharges', requirePluginKey, async (req, res) => {
    const { request_id, username, telco, amount, transaction_id } = req.body || {};
    const requestId = typeof request_id === 'string' ? request_id.trim() : '';
    const cardType = typeof telco === 'string' ? telco.trim().toUpperCase() : '';
    const value = positiveInteger(amount);
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId) ||
        !validMinecraftUsername(username) || !/^[A-Z0-9_ -]{1,24}$/.test(cardType) || !value ||
        (transaction_id != null && (typeof transaction_id !== 'string' || transaction_id.length > 120))) {
        return res.status(400).json({ status: 'error', message: 'Invalid NapTheX recharge record' });
    }
    try {
        await ensureCardRechargeSchema();
        const [insert] = await pool.execute(`INSERT IGNORE INTO nightmare_card_recharges
            (request_id, username, telco, requested_value, status, source, provider_status, provider_transaction_id, credited_at, updated_at)
            VALUES (?, ?, ?, ?, 'credited', 'napthex', 'napthex:approved', ?, NOW(), NOW())`,
            [requestId, username, cardType, value, transaction_id || null]);
        const [rows] = await pool.execute(
            'SELECT username, telco, requested_value, status, source, provider_transaction_id FROM nightmare_card_recharges WHERE request_id=? LIMIT 1',
            [requestId]);
        const existing = rows[0];
        if (!existing || String(existing.username).toLowerCase() !== username.toLowerCase() ||
            Number(existing.requested_value) !== value || String(existing.telco).toUpperCase() !== cardType || existing.source !== 'napthex' ||
            (transaction_id && existing.provider_transaction_id && existing.provider_transaction_id !== transaction_id)) {
            return res.status(409).json({ status: 'error', message: 'Recharge request ID conflicts with an existing record' });
        }
        return res.json({ status: 'success', recorded: insert.affectedRows === 1, duplicate: insert.affectedRows !== 1 });
    } catch (err) {
        console.error('[NapTheX] Recharge record failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Recharge history storage unavailable' });
    }
});

// Middleware kiểm tra Token
const authenticateToken = (req, res, next) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ message: 'Bạn chưa đăng nhập' });

    jwt.verify(token, JWT_SECRET, (err, user) => {
        if (err) return res.status(403).json({ message: 'Phiên đăng nhập hết hạn' });
        req.user = user;
        next();
    });
};

// Central website owner identity. Owner usernames are configured only on the server.
function configuredUsernames(...keys) {
    return [...new Set(keys.flatMap(key => String(process.env[key] || '')
        .split(',').map(value => value.trim().toLowerCase()).filter(Boolean)))];
}
function isWebsiteOwner(username) {
    return configuredUsernames('OWNER_USERNAMES', 'NEWS_OWNER_USERNAMES')
        .includes(String(username || '').trim().toLowerCase());
}
function requireWebsiteOwner(req, res, next) {
    if (!req.user?.username || !isWebsiteOwner(req.user.username)) {
        return res.status(403).json({ status: 'error', message: 'Chỉ Owner NIGHTMARE TCYT mới được thực hiện thao tác này.' });
    }
    next();
}


// New card recharge totals and history are derived from credited MySQL transactions.

// Hàm gửi lệnh đến Minecraft Server qua RCON
async function executeMcCommand(command) {
    try {
        const rcon = await Rcon.connect({
            host: process.env.RCON_HOST,
            port: parseInt(process.env.RCON_PORT),
            password: process.env.RCON_PASSWORD,
        });
        const response = await rcon.send(command);
        await rcon.end();
        return response;
    } catch (err) {
        console.error('RCON Error:', err);
        throw err;
    }
}

// Minecraft plugin -> backend: authoritative snapshot from LuckPerms, PlayerPoints and Vault.
app.post('/internal/sync/player', requirePluginKey, async (req, res) => {
    const { uuid, username, rank, points, balance } = req.body || {};
    if (!/^[0-9a-f-]{36}$/i.test(String(uuid || '')) || !validMinecraftUsername(username) ||
        typeof rank !== 'string' || rank.length < 1 || rank.length > 64 ||
        !Number.isSafeInteger(Number(points)) || Number(points) < 0 ||
        !Number.isFinite(Number(balance)) || Number(balance) < 0) {
        return res.status(400).json({ status: 'error', message: 'Invalid player snapshot' });
    }
    try {
        await ensureSyncSchema();
        await pool.execute(`INSERT INTO nightmare_player_sync
            (minecraft_uuid, username, rank_name, points, balance)
            VALUES (?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE username=VALUES(username), rank_name=VALUES(rank_name),
            points=VALUES(points), balance=VALUES(balance), synced_at=CURRENT_TIMESTAMP`,
            [String(uuid).toLowerCase(), username, rank, String(points), String(balance)]);
        return res.json({ status: 'success', synced: true });
    } catch (err) {
        console.error('Minecraft sync failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Sync storage unavailable' });
    }
});

// Credit requests are reserved for linked players with an eligible Minecraft rank.
const ELIGIBLE_CREDIT_RANKS = new Set(['nitroboost', 'vip', 'mvp', 'donator']);
function normalizeCreditRank(value) {
    return String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
}
const DISCORD_RANK_ROLE_MAP = (() => {
    try { return JSON.parse(process.env.DISCORD_RANK_ROLE_MAP || '{}'); }
    catch { return {}; }
})();
async function hasEligibleDiscordRankRole(discordUserId, rank) {
    const guildId = String(process.env.DISCORD_GUILD_ID || '').trim();
    const token = String(process.env.DISCORD_BOT_TOKEN || process.env.NIGHTMARE_TOKEN || '').trim();
    const roleId = Object.entries(DISCORD_RANK_ROLE_MAP)
        .find(([name]) => normalizeCreditRank(name) === normalizeCreditRank(rank))?.[1];
    if (!guildId || !token || !roleId) return false;
    const response = await axios.get(
        `https://discord.com/api/v10/guilds/${guildId}/members/${discordUserId}`,
        { headers: { Authorization: `Bot ${token}` }, timeout: 10000 }
    );
    return Array.isArray(response.data?.roles) && response.data.roles.includes(String(roleId));
}

app.get('/api/game/credits/eligibility', authenticateToken, async (req, res) => {
    try {
        await ensureSyncSchema();
        await ensureDiscordSchema();
        const [rows] = await pool.execute(`SELECT s.rank_name AS rank, l.discord_user_id AS discordUserId
            FROM nightmare_player_sync s
            LEFT JOIN nightmare_discord_links l ON LOWER(l.minecraft_username)=LOWER(s.username)
            WHERE LOWER(s.username)=LOWER(?) ORDER BY s.synced_at DESC LIMIT 1`, [req.user.username]);
        const player = rows[0];
        const rankEligible = Boolean(player && ELIGIBLE_CREDIT_RANKS.has(normalizeCreditRank(player.rank)));
        const discordRoleEligible = Boolean(rankEligible && player?.discordUserId &&
            await hasEligibleDiscordRankRole(player.discordUserId, player.rank));
        return res.json({
            status: 'success',
            eligible: discordRoleEligible,
            rank: player?.rank || null,
            discordLinked: Boolean(player?.discordUserId),
            discordRoleVerified: discordRoleEligible
        });
    } catch (err) {
        console.error('Credit eligibility check failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Không kiểm tra được điều kiện nạp lúc này.' });
    }
});

// Website -> Minecraft: create a durable, owner-bound credit request.
app.post('/api/game/credits', authenticateToken, async (req, res) => {
    const username = req.user.username;
    const type = String(req.body?.type || '').toLowerCase();
    const amount = positiveInteger(req.body?.amount);
    if (!['points', 'money'].includes(type) || !amount || amount > 1000000) {
        return res.status(400).json({ status: 'error', message: 'Loại giao dịch hoặc số lượng không hợp lệ (tối đa 1.000.000).' });
    }
    try {
        await ensureSyncSchema();
        await ensureDiscordSchema();
        const [eligibilityRows] = await pool.execute(`SELECT s.rank_name AS rank, l.discord_user_id AS discordUserId
            FROM nightmare_player_sync s
            LEFT JOIN nightmare_discord_links l ON LOWER(l.minecraft_username)=LOWER(s.username)
            WHERE LOWER(s.username)=LOWER(?) ORDER BY s.synced_at DESC LIMIT 1`, [username]);
        const player = eligibilityRows[0];
        if (!player || !ELIGIBLE_CREDIT_RANKS.has(normalizeCreditRank(player.rank)) || !player.discordUserId) {
            return res.status(403).json({ status: 'error', message: 'Chỉ tài khoản có rank NitroBoost, VIP, MVP hoặc Donator trong Minecraft và đã liên kết Discord mới được gửi yêu cầu nạp.' });
        }
        const discordRoleEligible = await hasEligibleDiscordRankRole(player.discordUserId, player.rank);
        if (!discordRoleEligible) {
            return res.status(403).json({ status: 'error', message: 'Bạn cần có role Discord tương ứng với rank Minecraft NitroBoost, VIP, MVP hoặc Donator để gửi yêu cầu nạp.' });
        }
        const [recent] = await pool.execute(
            "SELECT COUNT(*) AS total FROM nightmare_game_commands WHERE LOWER(username)=LOWER(?) AND created_at >= NOW() - INTERVAL 1 HOUR",
            [username]
        );
        if (Number(recent[0].total) >= 5) return res.status(429).json({ status: 'error', message: 'Bạn đã đạt giới hạn 5 yêu cầu mỗi giờ.' });
        const id = crypto.randomUUID();
        await pool.execute(
            "INSERT INTO nightmare_game_commands (id, username, command_type, amount) VALUES (?, ?, ?, ?)",
            [id, username, type, amount]
        );
        return res.status(201).json({ status: 'success', request: { id, username, type, amount, status: 'pending' } });
    } catch (err) {
        console.error('Game credit request failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Không tạo được yêu cầu. Vui lòng thử lại sau.' });
    }
});

app.get('/api/game/credits/:id', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.execute(
            'SELECT id, username, command_type AS type, amount, status, result_message AS message, created_at AS createdAt, completed_at AS completedAt FROM nightmare_game_commands WHERE id=? AND LOWER(username)=LOWER(?) LIMIT 1',
            [req.params.id, req.user.username]
        );
        if (!rows.length) return res.status(404).json({ status: 'error', message: 'Không tìm thấy yêu cầu.' });
        return res.json({ status: 'success', request: rows[0] });
    } catch (err) {
        return res.status(503).json({ status: 'error', message: 'Không đọc được trạng thái yêu cầu.' });
    }
});

// Deliver durable result notifications when a player next joins the server.
app.get('/internal/commands/notifications', requirePluginKey, async (req, res) => {
    const username = String(req.query.username || '').trim();
    if (!/^[A-Za-z0-9_]{1,16}$/.test(username)) return res.status(400).json({ status: 'error', message: 'Invalid username.' });
    try {
        const [rows] = await pool.execute(
            "SELECT id, command_type AS type, amount, status, result_message AS message, completed_at AS completedAt FROM nightmare_game_commands WHERE LOWER(username)=LOWER(?) AND status IN ('completed','failed','rejected') AND notification_delivered_at IS NULL ORDER BY COALESCE(completed_at, reviewed_at, created_at) ASC LIMIT 20",
            [username]
        );
        return res.json({ status: 'success', notifications: rows });
    } catch (err) {
        console.error('Game notification fetch failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Notification queue unavailable.' });
    }
});

app.post('/internal/commands/notifications/ack', requirePluginKey, async (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(id => typeof id === 'string' && /^[0-9a-fA-F-]{36}$/.test(id)).slice(0, 20) : [];
    if (!ids.length) return res.status(400).json({ status: 'error', message: 'No valid notification IDs.' });
    try {
        const placeholders = ids.map(() => '?').join(',');
        const [result] = await pool.execute(
            "UPDATE nightmare_game_commands SET notification_delivered_at=NOW() WHERE id IN (" + placeholders + ") AND status IN ('completed','failed','rejected') AND notification_delivered_at IS NULL",
            ids
        );
        return res.json({ status: 'success', acknowledged: result.affectedRows });
    } catch (err) {
        console.error('Game notification acknowledgement failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Could not acknowledge notifications.' });
    }
});

// Plugin polls pending website requests so online administrators can be notified.
app.get('/internal/commands/pending', requirePluginKey, async (req, res) => {
    try {
        const [rows] = await pool.execute(
            "SELECT id, username, command_type AS type, amount, created_at AS createdAt FROM nightmare_game_commands WHERE status='pending' ORDER BY created_at ASC, id ASC LIMIT 30"
        );
        return res.json({ status: 'success', requests: rows });
    } catch (err) {
        console.error('Pending game command poll failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Pending request queue unavailable' });
    }
});

// Only an administrator can approve a request after independently verifying payment/authorization.
app.post('/internal/commands/:id/approve', requireAdminKey, async (req, res) => {
    const moderator = String(req.body?.moderator || 'Minecraft admin').trim().slice(0, 64);
    try {
        const [result] = await pool.execute("UPDATE nightmare_game_commands SET status='approved', result_message='Đã được quản trị viên duyệt.', reviewed_by=?, reviewed_at=NOW() WHERE id=? AND status='pending'", [moderator, req.params.id]);
        if (!result.affectedRows) return res.status(409).json({ status: 'error', message: 'Yêu cầu không tồn tại hoặc không còn ở trạng thái chờ duyệt.' });
        return res.json({ status: 'success', approved: true });
    } catch (err) {
        console.error('Game command approval failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Không thể duyệt yêu cầu.' });
    }
});

// Discord bot: fetch pending requests and record an auditable approve/reject decision.
app.get('/internal/discord/credits/eligibility/:username', requireDiscordKey, async (req, res) => {
    const username = String(req.params.username || '').trim();
    if (!validMinecraftUsername(username)) return res.status(400).json({ status: 'error', message: 'Invalid Minecraft username.' });
    try {
        await ensureSyncSchema();
        await ensureDiscordSchema();
        const [rows] = await pool.execute(`SELECT s.username, s.rank_name AS rank, l.discord_user_id AS discordUserId
            FROM nightmare_player_sync s
            LEFT JOIN nightmare_discord_links l ON LOWER(l.minecraft_username)=LOWER(s.username)
            WHERE LOWER(s.username)=LOWER(?) ORDER BY s.synced_at DESC LIMIT 1`, [username]);
        const player = rows[0];
        if (!player || !player.discordUserId) return res.status(404).json({ status: 'error', message: 'Player has no linked Discord account.' });
        if (!ELIGIBLE_CREDIT_RANKS.has(normalizeCreditRank(player.rank)) ||
            !await hasEligibleDiscordRankRole(player.discordUserId, player.rank)) {
            return res.status(403).json({ status: 'error', message: 'Player does not have the matching Discord rank role.' });
        }
        return res.json({ status: 'success', eligible: true, username: player.username, rank: player.rank, discordUserId: player.discordUserId });
    } catch (err) {
        console.error('Discord credit eligibility failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Credit eligibility unavailable.' });
    }
});

app.get('/internal/discord/credits/pending', requireDiscordKey, async (req, res) => {
    try {
        const [rows] = await pool.execute(
            "SELECT id, username, command_type AS type, amount, created_at AS createdAt FROM nightmare_game_commands WHERE status='pending' ORDER BY created_at ASC, id ASC LIMIT 50"
        );
        return res.json({ status: 'success', requests: rows });
    } catch (err) {
        console.error('Discord credit queue failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Credit review queue unavailable' });
    }
});

app.post('/internal/discord/credits/:id/decision', requireDiscordKey, async (req, res) => {
    const decision = String(req.body?.decision || '').toLowerCase();
    const moderatorId = String(req.body?.moderatorId || '').trim();
    if (!['approve', 'reject'].includes(decision) || !/^\d{17,20}$/.test(moderatorId)) {
        return res.status(400).json({ status: 'error', message: 'Invalid decision or moderator ID.' });
    }
    const status = decision === 'approve' ? 'approved' : 'rejected';
    const message = decision === 'approve' ? 'Đã được duyệt qua Discord.' : 'Đã bị từ chối qua Discord.';
    try {
        const [result] = await pool.execute(
            "UPDATE nightmare_game_commands SET status=?, result_message=?, reviewed_by=?, reviewed_at=NOW() WHERE id=? AND status='pending'",
            [status, message, moderatorId, req.params.id]
        );
        if (!result.affectedRows) return res.status(409).json({ status: 'error', message: 'Yêu cầu không tồn tại hoặc đã được xử lý.' });
        return res.json({ status: 'success', decision: status, reviewedBy: moderatorId });
    } catch (err) {
        console.error('Discord credit decision failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Could not save the decision.' });
    }
});

// A claimed request is never auto-replayed after a crash, preventing duplicate credits.
app.post('/internal/commands/claim', requirePluginKey, async (req, res) => {
    let conn;
    try {
        conn = await pool.getConnection();
        await conn.beginTransaction();
        const [rows] = await conn.query("SELECT id, username, command_type AS type, amount FROM nightmare_game_commands WHERE status='approved' ORDER BY created_at ASC, id ASC LIMIT 1 FOR UPDATE");
        if (!rows.length) { await conn.commit(); return res.json({ status: 'success', command: null }); }
        const command = rows[0];
        await conn.execute("UPDATE nightmare_game_commands SET status='processing', claimed_at=NOW() WHERE id=? AND status='approved'", [command.id]);
        await conn.commit();
        return res.json({ status: 'success', command });
    } catch (err) {
        if (conn) await conn.rollback();
        console.error('Game command claim failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Command queue unavailable' });
    } finally { if (conn) conn.release(); }
});

app.post('/internal/commands/:id/complete', requirePluginKey, async (req, res) => {
    const success = req.body?.success === true;
    const message = typeof req.body?.message === 'string' ? req.body.message.slice(0, 240) : '';
    let conn;
    try {
        conn = await pool.getConnection();
        await conn.beginTransaction();
        const [result] = await conn.execute(
            "UPDATE nightmare_game_commands SET status=?, result_message=?, completed_at=NOW() WHERE id=? AND status='processing'",
            [success ? 'completed' : 'failed', message || (success ? 'Đã cộng thành công.' : 'Server từ chối giao dịch.'), req.params.id]
        );
        if (!result.affectedRows) {
            await conn.rollback();
            return res.status(409).json({ status: 'error', message: 'Request is not processing or was already finalized.' });
        }
        if (success) {
            await conn.execute("UPDATE nightmare_owner_revenue SET status='recognized' WHERE reference_id=? AND status='pending'", ['exchange:' + req.params.id]);
        } else {
            await conn.execute("UPDATE nightmare_owner_revenue SET status='refunded' WHERE reference_id=? AND status='pending'", ['exchange:' + req.params.id]);
        }
        if (!success) {
            const [debits] = await conn.execute(
                "SELECT username, amount_vnd, points FROM nightmare_wallet_transactions WHERE reference_id=? AND transaction_type='exchange' FOR UPDATE",
                ['exchange:' + req.params.id]
            );
            if (debits.length) {
                const [refunds] = await conn.execute(
                    "SELECT id FROM nightmare_wallet_transactions WHERE reference_id=? LIMIT 1",
                    ['refund:' + req.params.id]
                );
                if (!refunds.length) {
                    const debit = debits[0];
                    await conn.execute(
                        'INSERT INTO nightmare_wallet_accounts (username,balance_vnd,total_deposited_vnd) VALUES (?, ?, 0) ON DUPLICATE KEY UPDATE balance_vnd=balance_vnd+VALUES(balance_vnd)',
                        [debit.username, Number(debit.amount_vnd)]
                    );
                    await conn.execute(
                        "INSERT INTO nightmare_wallet_transactions (id,username,transaction_type,amount_vnd,points,reference_id,description) VALUES (?,?,'refund',?,?,?,'Hoàn tiền do server không thể cộng xu')",
                        [crypto.randomUUID(), debit.username, Number(debit.amount_vnd), Number(debit.points), 'refund:' + req.params.id]
                    );
                }
            }
        }
        await conn.commit();
        return res.json({ status: 'success', finalized: true, refunded: !success });
    } catch (err) {
        if (conn) await conn.rollback();
        console.error('Game command completion failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Could not finalize command or refund wallet exchange.' });
    } finally {
        if (conn) conn.release();
    }
});

// Discord OAuth2 account linking and bot-facing identity endpoints.
function discordSupportRedirect(status) {
    const target = new URL(process.env.DISCORD_PROFILE_PAGE_URL || 'https://anngtv.github.io/nmtcyt.github.io/profile/');
    target.searchParams.set('discord_link', status);
    return target.toString();
}

app.get('/api/discord/status', authenticateToken, async (req, res) => {
    try {
        await ensureDiscordSchema();
        const [rows] = await pool.execute('SELECT discord_user_id, discord_username, discord_global_name, linked_at FROM nightmare_discord_links WHERE LOWER(minecraft_username)=LOWER(?) LIMIT 1', [req.user.username]);
        if (!rows.length) return res.json({ status: 'success', linked: false });
        return res.json({ status: 'success', linked: true, discord: { id: rows[0].discord_user_id, username: rows[0].discord_username, globalName: rows[0].discord_global_name, linkedAt: rows[0].linked_at } });
    } catch (err) {
        console.error('Discord link status failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Không đọc được trạng thái liên kết Discord.' });
    }
});

app.get('/api/discord/link', authenticateToken, async (req, res) => {
    const clientId = process.env.DISCORD_CLIENT_ID;
    const redirectUri = process.env.DISCORD_REDIRECT_URI;
    if (!clientId || !redirectUri) return res.status(503).json({ status: 'error', message: 'Discord OAuth2 chưa được cấu hình.' });
    try {
        await ensureDiscordSchema();
        const nonce = crypto.randomBytes(32).toString('hex');
        await pool.execute('INSERT INTO nightmare_discord_link_states (nonce, minecraft_username, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 10 MINUTE))', [nonce, req.user.username]);
        const query = new URLSearchParams({ client_id: clientId, response_type: 'code', redirect_uri: redirectUri, scope: 'identify', state: nonce });
        return res.json({ status: 'success', url: 'https://discord.com/oauth2/authorize?' + query.toString() });
    } catch (err) {
        console.error('Discord OAuth start failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Không thể bắt đầu liên kết Discord.' });
    }
});

async function discordOAuthRequestWithRetry(method, url, data, config = {}) {
    for (let attempt = 0; ; attempt++) {
        try {
            return method === 'post'
                ? await axios.post(url, data, config)
                : await axios.get(url, config);
        } catch (err) {
            if (err.response?.status !== 429 || attempt >= 2) throw err;
            const headers = err.response.headers || {};
            const retryAfter = Number(headers['retry-after'] || headers['Retry-After'] || headers['x-ratelimit-reset-after']);
            if (!Number.isFinite(retryAfter) || retryAfter <= 0 || retryAfter > 8) throw err;
            console.warn('Discord OAuth rate limited; retrying after', retryAfter, 'seconds');
            await new Promise(resolve => setTimeout(resolve, Math.ceil(retryAfter * 1000) + 250));
        }
    }
}

app.get('/api/discord/callback', async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const fail = status => res.redirect(discordSupportRedirect(status));
    if (!code || !/^[a-f0-9]{64}$/i.test(state)) return fail('invalid');
    const clientId = process.env.DISCORD_CLIENT_ID;
    const clientSecret = process.env.DISCORD_CLIENT_SECRET;
    const redirectUri = process.env.DISCORD_REDIRECT_URI;
    if (!clientId || !clientSecret || !redirectUri) return fail('not_configured');
    let conn;
    let oauthStage = 'database';
    try {
        await ensureDiscordSchema();
        conn = await pool.getConnection();
        await conn.beginTransaction();
        const [states] = await conn.execute('SELECT minecraft_username FROM nightmare_discord_link_states WHERE nonce=? AND used_at IS NULL AND expires_at>NOW() FOR UPDATE', [state]);
        if (!states.length) { await conn.rollback(); return fail('expired'); }
        const username = states[0].minecraft_username;
        const [used] = await conn.execute('UPDATE nightmare_discord_link_states SET used_at=NOW() WHERE nonce=? AND used_at IS NULL', [state]);
        if (!used.affectedRows) { await conn.rollback(); return fail('expired'); }
        await conn.commit();
        const form = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: 'authorization_code', code, redirect_uri: redirectUri });
        oauthStage = 'token_exchange';
        const tokenResponse = await discordOAuthRequestWithRetry('post', 'https://discord.com/api/oauth2/token', form.toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000 });
        const accessToken = tokenResponse.data && tokenResponse.data.access_token;
        if (!accessToken) return fail('oauth_error');
        oauthStage = 'user_identity';
        const userResponse = await discordOAuthRequestWithRetry('get', 'https://discord.com/api/users/@me', null, { headers: { Authorization: 'Bearer ' + accessToken }, timeout: 15000 });
        const discordUser = userResponse.data || {};
        if (!/^\d{17,20}$/.test(String(discordUser.id || '')) || typeof discordUser.username !== 'string') return fail('oauth_error');
        const [existing] = await pool.execute('SELECT minecraft_username, discord_user_id FROM nightmare_discord_links WHERE LOWER(minecraft_username)=LOWER(?) OR discord_user_id=?', [username, discordUser.id]);
        if (existing.some(row => String(row.minecraft_username).toLowerCase() !== username.toLowerCase() || String(row.discord_user_id) !== String(discordUser.id))) return fail('already_linked');
        oauthStage = 'save_link';
        await pool.execute(`INSERT INTO nightmare_discord_links (minecraft_username, discord_user_id, discord_username, discord_global_name)
            VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE discord_username=VALUES(discord_username), discord_global_name=VALUES(discord_global_name), linked_at=CURRENT_TIMESTAMP`,
            [username, discordUser.id, discordUser.username.slice(0, 64), typeof discordUser.global_name === 'string' ? discordUser.global_name.slice(0, 64) : null]);
        return fail('success');
    } catch (err) {
        if (conn) await conn.rollback().catch(() => {});
        const httpStatus = err.response?.status;
        const retryAfter = err.response?.headers?.['retry-after'];
        console.error('Discord OAuth callback failed:', oauthStage, httpStatus || err.code || 'UNKNOWN', httpStatus === 429 ? 'retry-after=' + (retryAfter || 'unknown') : '');
        return fail(httpStatus === 429 ? 'rate_limited' : 'oauth_error');
    } finally { if (conn) conn.release(); }
});

// Unlink only the Discord account attached to the authenticated Minecraft username.
app.post('/api/discord/unlink', authenticateToken, async (req, res) => {
    try {
        await ensureDiscordSchema();
        const [result] = await pool.execute(
            'DELETE FROM nightmare_discord_links WHERE LOWER(minecraft_username)=LOWER(?)',
            [req.user.username]
        );
        return res.json({ status: 'success', unlinked: result.affectedRows > 0 });
    } catch (err) {
        console.error('Discord unlink failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Không thể hủy liên kết Discord lúc này.' });
    }
});

app.get('/internal/discord/player/:discordId', requireDiscordKey, async (req, res) => {
    if (!/^\d{17,20}$/.test(String(req.params.discordId || ''))) return res.status(400).json({ status: 'error', message: 'Invalid Discord ID' });
    try {
        await ensureDiscordSchema();
        await ensureSyncSchema();
        const [rows] = await pool.execute(`SELECT l.minecraft_username AS username, s.rank_name AS rank
            FROM nightmare_discord_links l LEFT JOIN nightmare_player_sync s ON LOWER(s.username)=LOWER(l.minecraft_username)
            WHERE l.discord_user_id=? LIMIT 1`, [req.params.discordId]);
        if (!rows.length) return res.status(404).json({ status: 'error', message: 'Discord account is not linked.' });
        return res.json({ status: 'success', player: rows[0] });
    } catch (err) {
        console.error('Discord player lookup failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Discord player lookup unavailable.' });
    }
});
// --- API AUTH ---

app.post('/api/auth/register', async (req, res) => {
    const { username, password } = req.body || {};
    if (!validMinecraftUsername(username) || typeof password !== 'string' || password.length < 8 || password.length > 128) {
        return res.status(400).json({ message: 'Tên tài khoản hoặc mật khẩu không hợp lệ (mật khẩu tối thiểu 8 ký tự).' });
    }
    try {
        const [rows] = await pool.execute('SELECT id FROM authme WHERE username = ?', [username]);
        if (rows.length > 0) {
            return res.status(400).json({ message: 'Tên tài khoản đã tồn tại trên Server' });
        }
        
        const hashedPassword = hashAuthMePassword(password);
        const ip = req.ip || '127.0.0.1';
        
        await pool.execute(
            'INSERT INTO authme (username, realname, password, ip, regdate, regip) VALUES (?, ?, ?, ?, ?, ?)',
            [username.toLowerCase(), username, hashedPassword, ip, Date.now(), ip]
        );
        
        res.json({ status: 'success', message: 'Đăng ký thành công! Bạn có thể dùng tài khoản này vào Server.' });
    } catch (err) {
        console.error('Register Error:', err);
        res.status(500).json({ message: 'Lỗi hệ thống database' });
    }
});

app.post('/api/auth/login', async (req, res) => {
    const { username, password } = req.body || {};
    if (!validMinecraftUsername(username) || typeof password !== 'string' || password.length < 1 || password.length > 128) {
        return res.status(400).json({ message: 'Thông tin đăng nhập không hợp lệ.' });
    }
    try {
        const [rows] = await pool.execute('SELECT password, username FROM authme WHERE username = ?', [username]);
        if (rows.length === 0) {
            return res.status(400).json({ message: 'Tài khoản không tồn tại trên Server' });
        }
        
        const user = rows[0];
        if (!verifyAuthMePassword(password, user.password)) {
            return res.status(400).json({ message: 'Sai mật khẩu' });
        }
        
        const token = jwt.sign({ username: user.username }, JWT_SECRET, { expiresIn: '7d' });
        res.json({ status: 'success', token, username: user.username });
    } catch (err) {
        console.error('Login Error:', err);
        res.status(500).json({ message: 'Lỗi hệ thống database' });
    }
});

app.get('/api/admin/access', authenticateToken, (req, res) => {
    const owner = isWebsiteOwner(req.user.username);
    return res.json({ status: 'success', owner, role: owner ? 'owner' : 'player', username: req.user.username });
});

async function getTotalRecharge(username) {
    await ensureCardRechargeSchema();
    const [[legacy]] = await pool.execute('SELECT total_vnd AS total FROM nightmare_legacy_recharge_totals WHERE LOWER(username)=LOWER(?) LIMIT 1', [username]);
    const [[row]] = await pool.execute(`SELECT COALESCE(SUM(
        CASE WHEN (o.transaction_type='recharge' AND o.status='fulfilled')
            OR (o.transaction_type IN ('server','donation') AND c.status='completed')
        THEN o.amount_vnd ELSE 0 END
    ),0) AS total FROM nightmare_payment_orders o
    LEFT JOIN nightmare_game_commands c ON c.id=o.id
    WHERE LOWER(o.username)=LOWER(?)`, [username]);
    const [[cards]] = await pool.execute(`SELECT COALESCE(SUM(requested_value),0) AS total
        FROM nightmare_card_recharges WHERE LOWER(username)=LOWER(?) AND status='credited' AND source IN ('live','napthex')`, [username]);
    return Number(legacy?.total || 0) + Number(row?.total || 0) + Number(cards?.total || 0);
}

app.get('/api/auth/me', authenticateToken, async (req, res) => {
    const username = req.user.username;
    try {
        await ensureSyncSchema();
        const [rows] = await pool.execute(
            'SELECT username, rank_name, points, balance, synced_at FROM nightmare_player_sync WHERE LOWER(username)=LOWER(?) ORDER BY synced_at DESC LIMIT 1',
            [username]
        );
        const totalRecharge = await getTotalRecharge(username);
        const snapshot = rows[0];
        return res.json({ status: 'success', user: {
            username,
            role: isWebsiteOwner(username) ? 'owner' : 'player',
            isOwner: isWebsiteOwner(username),
            rank: snapshot ? snapshot.rank_name : null,
            points: snapshot ? String(snapshot.points) : null,
            balance: snapshot ? Number(snapshot.balance) : null,
            syncedAt: snapshot ? snapshot.synced_at : null,
            totalRecharge,
            gameConnected: Boolean(snapshot)
        }});
    } catch (err) {
        console.error('Profile sync read failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Không đọc được dữ liệu máy chủ game.' });
    }
});

// Lịch sử giao dịch: nạp xu và ủng hộ, lấy từ đơn thanh toán đã lưu trong MySQL.
app.get('/api/auth/transactions', authenticateToken, async (req, res) => {
    try {
        // Mark this user's unpaid orders as expired after the 30-minute payment window.
        // This updates history only; it does not credit points or change paid orders.
        await pool.execute(`UPDATE nightmare_payment_orders
            SET status='expired'
            WHERE LOWER(username)=LOWER(?) AND status='pending' AND expires_at<=NOW()`,
            [req.user.username]);

        const [rows] = await pool.execute(`SELECT o.id, o.transaction_type AS type, o.amount_vnd AS amount,
            o.total_points AS points, o.status, o.created_at AS date, o.paid_at AS paidAt,
            c.status AS commandStatus
            FROM nightmare_payment_orders o
            LEFT JOIN nightmare_game_commands c ON c.id=o.id
            WHERE LOWER(o.username)=LOWER(?)
            ORDER BY o.created_at DESC LIMIT 100`, [req.user.username]);
        await ensureCardRechargeSchema();
        const [cardRows] = await pool.execute(`SELECT request_id AS id, telco, source, requested_value AS amount,
            status, created_at AS date, credited_at AS paidAt
            FROM nightmare_card_recharges
            WHERE LOWER(username)=LOWER(?) AND source IN ('live','napthex')
            ORDER BY created_at DESC LIMIT 100`, [req.user.username]);
        const transactions = rows.map(row => ({
            id: row.id, type: row.type, amount: Number(row.amount), points: Number(row.points),
            status: row.commandStatus === 'completed' ? 'fulfilled' :
                row.commandStatus === 'failed' ? 'needs_review' : row.status,
            date: row.date, paidAt: row.paidAt
        }));
        for (const row of cardRows) {
            transactions.push({
                id: row.id, type: row.source === 'napthex' ? 'napthex' : 'card', telco: row.telco,
                amount: Number(row.amount), points: 0,
                status: row.status === 'credited' ? 'fulfilled' :
                    row.status === 'failed' || row.status === 'rejected' ? 'failed' : row.status,
                date: row.date, paidAt: row.paidAt
            });
        }
        transactions.sort((a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime());
        return res.json({ status: 'success', transactions: transactions.slice(0, 100) });
    } catch (err) {
        console.error('Payment history read failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Không đọc được lịch sử giao dịch.' });
    }
});

// --- API RECHARGE ---

// Card recharge transactions are persisted in MySQL; legacy JSON is imported by ensureCardRechargeSchema().
function safeEqualHex(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || !/^[a-f0-9]{32}$/i.test(a) || !/^[a-f0-9]{32}$/i.test(b)) return false;
    const aa = Buffer.from(a, 'hex');
    const bb = Buffer.from(b, 'hex');
    return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function validMinecraftUsername(username) {
    return typeof username === 'string' && /^[A-Za-z0-9_]{3,16}$/.test(username);
}
function positiveInteger(value) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
}
function hashCardValue(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
}

app.post('/api/card-recharge', authenticateToken, async (req, res) => {
    const { user, type, amount, code, seri } = req.body || {};
    if (typeof user !== 'string' || user.toLowerCase() !== String(req.user.username).toLowerCase()) {
        return res.status(403).json({ status: 'error', message: 'Bạn chỉ có thể nạp cho tài khoản đang đăng nhập.' });
    }
    const partnerId = process.env.THECAOSIEUTOC_PARTNER_ID;
    const partnerKey = process.env.THECAOSIEUTOC_PARTNER_KEY;
    const telco = typeof type === 'string' ? type.trim().toUpperCase() : '';
    const denomination = positiveInteger(amount);
    const cardCode = typeof code === 'string' ? code.trim() : '';
    const cardSerial = typeof seri === 'string' ? seri.trim() : '';

    if (!partnerId || !partnerKey) return res.status(503).json({ status: 'error', message: 'Hệ thống nạp thẻ chưa được cấu hình.' });
    if (!validMinecraftUsername(user) || !telco || !cardCode || !cardSerial || !denomination) {
        return res.status(400).json({ status: 'error', message: 'Thông tin thẻ hoặc tên người chơi không hợp lệ.' });
    }

    const requestId = `nmtcyt_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const sign = crypto.createHash('md5').update(partnerKey + cardCode + cardSerial).digest('hex');

    try {
        await ensureCardRechargeSchema();
        await pool.execute(`INSERT INTO nightmare_card_recharges
            (request_id, username, telco, requested_value, status, source, code_hash, serial_hash)
            VALUES (?, ?, ?, ?, 'submitting', 'live', ?, ?)`,
            [requestId, user, telco, denomination, hashCardValue(cardCode), hashCardValue(cardSerial)]);

        try {
            const response = await axios.post('https://thecaosieutoc.vn/chargingws/v2', {
                command: 'charging', partner_id: partnerId, sign, telco,
                code: cardCode, serial: cardSerial, amount: denomination, request_id: requestId
            }, { timeout: 20000 });
            const data = response.data || {};
            const accepted = ['99', 99, 'pending', 'success', '00'].includes(data.status);
            await pool.execute(`UPDATE nightmare_card_recharges
                SET provider_response_status=?, submitted_at=NOW(), status=?
                WHERE request_id=? AND status='submitting'`,
                [data.status == null ? null : String(data.status).slice(0, 32), accepted ? 'pending' : 'rejected', requestId]);
            if (accepted) {
                return res.json({ status: 'success', message: 'Đã gửi thẻ, đang chờ nhà cung cấp xử lý.', request_id: requestId });
            }
            return res.status(400).json({ status: 'error', message: data.message || data.msg || 'Nhà cung cấp chưa chấp nhận thẻ.' });
        } catch (error) {
            if (error.response) {
                await pool.execute(`UPDATE nightmare_card_recharges SET status='rejected', updated_at=NOW(),
                    provider_response_status=? WHERE request_id=? AND status='submitting'`,
                    [String(error.response.status).slice(0, 32), requestId]);
                return res.status(502).json({ status: 'error', message: 'Nhà cung cấp từ chối hoặc không xử lý được yêu cầu nạp thẻ.' });
            }
            console.error('TheCaoSieuToc submit error:', error.message);
            await pool.execute(`UPDATE nightmare_card_recharges SET status='submission_unknown', updated_at=NOW()
                WHERE request_id=? AND status='submitting'`, [requestId]);
            return res.status(502).json({ status: 'error', message: 'Chưa xác nhận được trạng thái gửi thẻ. Không gửi lại thẻ này; hãy kiểm tra giao dịch trước.' });
        }
    } catch (error) {
        console.error('Card recharge persistence failed:', error.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Không lưu được yêu cầu nạp thẻ. Vui lòng thử lại sau.' });
    }
});

// Provider callback: validate signature, match the submitted card hashes, then atomically claim processing.
app.post('/api/callback', async (req, res) => {
    const partnerKey = process.env.THECAOSIEUTOC_PARTNER_KEY;
    if (!partnerKey) return res.status(503).send('Callback not configured');
    const payload = req.body || {};
    const { status, request_id, code, serial, callback_sign } = payload;
    if (typeof request_id !== 'string' || typeof code !== 'string' || typeof serial !== 'string' || typeof callback_sign !== 'string') {
        return res.status(400).send('Invalid callback');
    }
    const expectedSign = crypto.createHash('md5').update(partnerKey + code + serial).digest('hex');
    if (!safeEqualHex(callback_sign, expectedSign)) return res.status(403).send('Invalid signature');

    try {
        await ensureCardRechargeSchema();
        const [rows] = await pool.execute('SELECT * FROM nightmare_card_recharges WHERE request_id=? LIMIT 1', [request_id]);
        const tx = rows[0];
        if (!tx) return res.status(404).send('Unknown transaction');
        if (tx.code_hash && tx.code_hash !== hashCardValue(code.trim())) return res.status(403).send('Card code mismatch');
        if (tx.serial_hash && tx.serial_hash !== hashCardValue(serial.trim())) return res.status(403).send('Card serial mismatch');
        if (tx.status === 'credited' || tx.status === 'processing') return res.status(200).send('OK');

        if (!(status === 1 || status === '1')) {
            await pool.execute(`UPDATE nightmare_card_recharges SET status='failed', provider_status=?, updated_at=NOW()
                WHERE request_id=? AND status IN ('submitting','pending','submission_unknown')`,
                [String(status).slice(0, 32), request_id]);
            return res.status(200).send('OK');
        }

        const faceValue = positiveInteger(payload.value);
        if (!faceValue || faceValue !== Number(tx.requested_value)) {
            await pool.execute(`UPDATE nightmare_card_recharges SET status='manual_review', callback_value=?, updated_at=NOW()
                WHERE request_id=? AND status IN ('submitting','pending','submission_unknown')`,
                [faceValue, request_id]);
            console.error('Recharge callback requires review:', request_id);
            return res.status(200).send('OK');
        }

        const [claim] = await pool.execute(`UPDATE nightmare_card_recharges
            SET status='processing', callback_value=?, provider_status=?, updated_at=NOW()
            WHERE request_id=? AND status IN ('submitting','pending','submission_unknown')`,
            [faceValue, String(status), request_id]);
        if (!claim.affectedRows) return res.status(200).send('OK');

        try {
            await executeMcCommand(`points give ${tx.username} ${faceValue}`);
            await pool.execute(`UPDATE nightmare_card_recharges SET status='credited', credited_at=NOW(), updated_at=NOW()
                WHERE request_id=? AND status='processing'`, [request_id]);
            await executeMcCommand(`broadcast §6§l[ ★ NẠP THẺ ★ ] §fNgười chơi §b${tx.username} §fvừa nạp thành công §a${faceValue.toLocaleString('vi-VN')}đ §fvào hệ thống!`);
            await executeMcCommand(`title ${tx.username} title {"text":"§a§lTHANKS FOR DONATING!"}`);
            await executeMcCommand(`title ${tx.username} subtitle {"text":"§fBạn đã nhận được §e${faceValue.toLocaleString('vi-VN')} points"}`);
            return res.status(200).send('OK');
        } catch (err) {
            console.error('Callback processing error:', err.message);
            // Keep processing state to prevent duplicate credits; manual review is required.
            return res.status(500).send('Processing error; manual review required');
        }
    } catch (err) {
        console.error('Card callback database error:', err.code || 'DB_ERROR');
        return res.status(503).send('Temporary database error');
    }
});


app.get('/internal/discord/napthex-recharges/pending', requireDiscordKey, async (req, res) => {
    try {
        await ensureCardRechargeSchema();
        const [rows] = await pool.execute(`SELECT request_id AS id, username, telco, requested_value AS amount, credited_at AS creditedAt
            FROM nightmare_card_recharges
            WHERE source='napthex' AND status='credited' AND discord_notified_at IS NULL
            ORDER BY credited_at ASC LIMIT 25`);
        return res.json({ status: 'success', recharges: rows.map(row => ({
            ...row, amount: Number(row.amount)
        })) });
    } catch (err) {
        console.error('[Discord] NapTheX recharge polling failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'NapTheX notifications unavailable' });
    }
});

app.post('/internal/discord/napthex-recharges/:requestId/notified', requireDiscordKey, async (req, res) => {
    try {
        await ensureCardRechargeSchema();
        const [result] = await pool.execute(`UPDATE nightmare_card_recharges
            SET discord_notified_at=NOW()
            WHERE request_id=? AND source='napthex' AND status='credited' AND discord_notified_at IS NULL`,
            [String(req.params.requestId || '').slice(0, 100)]);
        return res.json({ status: 'success', marked: result.affectedRows === 1 });
    } catch (err) {
        console.error('[Discord] NapTheX notification mark failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Could not mark notification' });
    }
});

// --- API PUBLIC ---

app.get('/api/player/:username', async (req, res) => {
    const { username } = req.params;
    if (!validMinecraftUsername(username)) return res.status(400).json({ status: 'error', message: 'Tên người chơi không hợp lệ.' });
    try {
        await ensureSyncSchema();
        const [rows] = await pool.execute(
            'SELECT username, rank_name, points, balance, synced_at FROM nightmare_player_sync WHERE LOWER(username)=LOWER(?) ORDER BY synced_at DESC LIMIT 1',
            [username]
        );
        const totalRecharge = await getTotalRecharge(username);
        const snapshot = rows[0];
        return res.json({ status: 'success', data: {
            username, rank: snapshot?.rank_name ?? null,
            points: snapshot ? String(snapshot.points) : null,
            balance: snapshot ? Number(snapshot.balance) : null,
            syncedAt: snapshot?.synced_at ?? null,
            gameConnected: Boolean(snapshot), totalRecharge
        }});
    } catch (err) {
        console.error('Player lookup failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Dữ liệu game hiện chưa khả dụng.' });
    }
});

app.get('/api/top-players', async (req, res) => {
    const sort = ['points', 'balance'].includes(String(req.query.sort || '').toLowerCase())
        ? String(req.query.sort).toLowerCase() : 'points';
    try {
        await ensureSyncSchema();
        const [rows] = await pool.query(`SELECT username, rank_name AS rank, points, balance, synced_at AS syncedAt
            FROM nightmare_player_sync ORDER BY ${sort} DESC, synced_at DESC LIMIT 50`);
        return res.json({ status: 'success', players: rows.map(row => ({
            ...row, points: String(row.points), balance: Number(row.balance)
        })) });
    } catch (err) {
        console.error('Leaderboard read failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Bảng xếp hạng game chưa khả dụng.' });
    }
});

// Hai bảng vinh danh độc lập, chỉ tính đơn đã được plugin xác nhận cấp xu thành công.
function paymentPeriodSql(period) {
    if (period === 'week') return ' AND o.created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)';
    if (period === 'month') return ' AND o.created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)';
    return '';
}
async function readPaymentLeaderboard(req, res, transactionType) {
    const period = ['week', 'month', 'all'].includes(String(req.query.period || '').toLowerCase())
        ? String(req.query.period).toLowerCase() : 'all';
    try {
        const [rows] = await pool.execute(`SELECT MIN(o.username) AS username,
            SUM(o.amount_vnd) AS total, COUNT(*) AS transactions
            FROM nightmare_payment_orders o
            LEFT JOIN nightmare_game_commands c ON c.id=o.id
            WHERE o.transaction_type=? AND (
              (o.transaction_type='recharge' AND o.status='fulfilled') OR
              (o.transaction_type='donation' AND c.status='completed')
            )${paymentPeriodSql(period)}
            GROUP BY LOWER(o.username)
            ORDER BY total DESC, username ASC`, [transactionType]);
        const totals = new Map();
        for (const row of rows) {
            totals.set(String(row.username).toLowerCase(), {
                username: row.username, total: Number(row.total), transactions: Number(row.transactions)
            });
        }
        if (transactionType === 'recharge') {
            await ensureCardRechargeSchema();
            const periodSql = period === 'week' ? ' AND credited_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)'
                : period === 'month' ? ' AND credited_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)' : '';
            const [cardRows] = await pool.execute(`SELECT MIN(username) AS username,
                SUM(requested_value) AS total, COUNT(*) AS transactions
                FROM nightmare_card_recharges
                WHERE status='credited' AND source IN ('live','napthex')${periodSql}
                GROUP BY LOWER(username)`);
            for (const row of cardRows) {
                const key = String(row.username).toLowerCase();
                const current = totals.get(key) || { username: row.username, total: 0, transactions: 0 };
                current.total += Number(row.total || 0);
                current.transactions += Number(row.transactions || 0);
                totals.set(key, current);
            }
        }
        const data = [...totals.values()].sort((a, b) => b.total - a.total || a.username.localeCompare(b.username)).slice(0, 20);
        return res.json({ status: 'success', period, data });
    } catch (err) {
        console.error('Payment leaderboard read failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Bảng xếp hạng thanh toán chưa khả dụng.' });
    }
}
app.get('/api/top-recharge', (req, res) => readPaymentLeaderboard(req, res, 'recharge'));
app.get('/api/top-donation', (req, res) => readPaymentLeaderboard(req, res, 'donation'));

// Giữ API cũ để không làm hỏng những trang cũ chưa chuyển đổi.
app.get('/api/recent-recharge', async (req, res) => {
    try {
        await ensureCardRechargeSchema();
        const [legacyHistory] = await pool.query(`SELECT username, amount, occurred_at AS date
            FROM nightmare_recharge_history ORDER BY occurred_at DESC LIMIT 20`);
        const [rows] = await pool.query(`SELECT o.username, o.amount_vnd AS amount,
            COALESCE(c.completed_at, o.fulfilled_at, o.created_at) AS date
            FROM nightmare_payment_orders o
            LEFT JOIN nightmare_game_commands c ON c.id=o.id
            WHERE (o.transaction_type='recharge' AND o.status='fulfilled')
               OR (o.transaction_type IN ('server','donation') AND c.status='completed')
            ORDER BY date DESC LIMIT 20`);
        const [cardRows] = await pool.query(`SELECT username, requested_value AS amount, credited_at AS date
            FROM nightmare_card_recharges WHERE status='credited' AND source IN ('live','napthex')
            ORDER BY credited_at DESC LIMIT 20`);
        const combined = [...legacyHistory, ...rows, ...cardRows].map(row => ({
            username: String(row.username || 'Người chơi'),
            amount: Number(row.amount || 0),
            date: row.date || row.createdAt || null
        })).sort((a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime());
        return res.json(combined.slice(0, 5));
    } catch (err) {
        console.error('Recent recharge read failed:', err.code || 'DB_ERROR');
        return res.status(503).json({ status: 'error', message: 'Lịch sử nạp gần đây chưa khả dụng.' });
    }
});

// Health check: reports database availability without exposing connection details.
app.get('/api/health', async (req, res) => {
    try {
        await pool.query('SELECT 1');
        return res.json({ status: 'ok', database: 'connected' });
    } catch (err) {
        console.error('Database health check failed:', err.code || 'DB_ERROR');
        return res.status(503).json({
            status: 'degraded',
            database: 'unavailable',
            code: err.code || 'DB_ERROR'
        });
    }
});

ensureSyncSchema().then(() => console.log('Minecraft sync schema ready')).catch(err => console.error('Minecraft sync schema unavailable:', err.code || 'DB_ERROR'));
ensureCardRechargeSchema().then(() => console.log('Card recharge MySQL schema ready')).catch(err => console.error('Card recharge schema unavailable:', err.code || 'DB_ERROR'));
ensureDiscordSchema().then(() => console.log('Discord link schema ready')).catch(err => console.error('Discord link schema unavailable:', err.code || 'DB_ERROR'));
const { registerNews } = require('./news');
registerNews(app, pool, authenticateToken);

const { registerAdmin } = require('./admin');
registerAdmin(app, pool, authenticateToken, requireWebsiteOwner, ensureCardRechargeSchema, executeMcCommand);

const { registerStaffSecurity } = require('./staff-security');
registerStaffSecurity(app, pool, authenticateToken, requireWebsiteOwner, requirePluginKey, requireDiscordKey);

const { registerSupport } = require('./support');
registerSupport(app, pool, authenticateToken);

const { registerPayments } = require('./payments');

const { registerDelivery } = require('./delivery');
const { registerServerControl } = require('./server-control');
registerDelivery(app, pool, authenticateToken, requireWebsiteOwner, requirePluginKey, executeMcCommand, username => configuredUsernames('OWNER_USERNAMES','NEWS_OWNER_USERNAMES').includes(String(username || '').trim().toLowerCase()));
registerServerControl(app, authenticateToken, requireWebsiteOwner, executeMcCommand);

registerPayments(app, pool, authenticateToken, executeMcCommand, requireAdminKey)
    .then(() => console.log('Payment order schema ready'))
    .catch(err => console.error('Payment order schema unavailable:', err.code || 'DB_ERROR'));


app.listen(PORT, () => {
    console.log(`Backend server running on port ${PORT}`);
    console.log('[Discord] Gateway bot is hosted by the separate nightmare-discord-bot service.');
    console.log('[Discord] Backend OAuth and internal API endpoints remain enabled.');
});
