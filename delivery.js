const crypto = require('crypto');

const BASE_FEE_DEFAULT = 200;
const MAX_TIP_DEFAULT = 50;
const VALID_MODES = new Set(['direct', 'automatic']);
const VALID_STATUSES = new Set([
    'waiting_shipper', 'accepted', 'in_transit',
    'awaiting_confirmation', 'delivered', 'cancelled', 'failed'
]);

function validPlayerName(value) {
    return /^[A-Za-z0-9_]{3,16}$/.test(String(value || ''));
}
function safeInt(value, fallback = 0) {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : fallback;
}
function jsonItems(value) {
    if (!Array.isArray(value) || value.length < 1 || value.length > 64) return null;
    try {
        const encoded = JSON.stringify(value);
        if (Buffer.byteLength(encoded, 'utf8') > 24000) return null;
        return encoded;
    } catch { return null; }
}
function rowToOrder(row) {
    return {
        id: row.id,
        sender: row.sender_username,
        recipient: row.recipient_username,
        shipper: row.shipper_username || null,
        mode: row.delivery_mode,
        status: row.status,
        itemSummary: row.item_summary,
        items: (() => { try { return JSON.parse(row.item_payload); } catch { return []; } })(),
        baseFee: Number(row.base_fee),
        tip: Number(row.tip),
        total: Number(row.total_fee),
        createdAt: row.created_at,
        updatedAt: row.updated_at
    };
}

function registerDelivery(app, pool, authenticateToken, requireWebsiteOwner, requirePluginKey, executeMcCommand, configuredOwner) {
    let schemaPromise;
    async function ensureSchema() {
        if (!schemaPromise) {
            schemaPromise = (async () => {
                await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_delivery_settings (
                    setting_id TINYINT PRIMARY KEY,
                    enabled TINYINT(1) NOT NULL DEFAULT 1,
                    default_mode ENUM('direct','automatic') NOT NULL DEFAULT 'direct',
                    direct_enabled TINYINT(1) NOT NULL DEFAULT 1,
                    automatic_enabled TINYINT(1) NOT NULL DEFAULT 1,
                    base_fee INT UNSIGNED NOT NULL DEFAULT 200,
                    max_tip INT UNSIGNED NOT NULL DEFAULT 50,
                    shipper_reward INT UNSIGNED NOT NULL DEFAULT 0,
                    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
                await pool.query(`INSERT IGNORE INTO nightmare_delivery_settings
                    (setting_id, enabled, default_mode, direct_enabled, automatic_enabled, base_fee, max_tip, shipper_reward)
                    VALUES (1, 1, 'direct', 1, 1, 200, 50, 0)`);
                await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_delivery_orders (
                    id CHAR(36) PRIMARY KEY,
                    sender_username VARCHAR(16) NOT NULL,
                    recipient_username VARCHAR(16) NOT NULL,
                    shipper_username VARCHAR(16) NULL,
                    delivery_mode ENUM('direct','automatic') NOT NULL,
                    status ENUM('waiting_shipper','accepted','in_transit','awaiting_confirmation','delivered','cancelled','failed') NOT NULL DEFAULT 'waiting_shipper',
                    item_payload MEDIUMTEXT NOT NULL,
                    item_summary VARCHAR(255) NOT NULL,
                    base_fee INT UNSIGNED NOT NULL,
                    tip INT UNSIGNED NOT NULL DEFAULT 0,
                    total_fee INT UNSIGNED NOT NULL,
                    payment_status ENUM('unpaid','paid','refunded') NOT NULL DEFAULT 'unpaid',
                    plugin_reference VARCHAR(80) NULL,
                    claimed_at DATETIME NULL,
                    delivered_at DATETIME NULL,
                    confirmed_at DATETIME NULL,
                    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                    INDEX idx_delivery_sender (sender_username, created_at),
                    INDEX idx_delivery_recipient (recipient_username, created_at),
                    INDEX idx_delivery_shipper (shipper_username, status),
                    INDEX idx_delivery_queue (status, created_at),
                    UNIQUE KEY uq_delivery_plugin_reference (plugin_reference)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
                const [orderReferenceColumns] = await pool.query("SHOW COLUMNS FROM nightmare_delivery_orders LIKE 'plugin_reference'");
                if (!orderReferenceColumns.length) {
                    await pool.query("ALTER TABLE nightmare_delivery_orders ADD COLUMN plugin_reference VARCHAR(80) NULL");
                }
                const [orderReferenceIndexes] = await pool.query("SHOW INDEX FROM nightmare_delivery_orders WHERE Key_name='uq_delivery_plugin_reference'");
                if (!orderReferenceIndexes.length) {
                    await pool.query("ALTER TABLE nightmare_delivery_orders ADD UNIQUE KEY uq_delivery_plugin_reference (plugin_reference)");
                }
                await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_delivery_events (
                    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
                    order_id CHAR(36) NOT NULL,
                    actor VARCHAR(32) NOT NULL,
                    event_type VARCHAR(40) NOT NULL,
                    details VARCHAR(255) NULL,
                    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    INDEX idx_delivery_events_order (order_id, created_at)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
            })().catch(err => { schemaPromise = null; throw err; });
        }
        return schemaPromise;
    }
    async function getSettings() {
        await ensureSchema();
        const [rows] = await pool.query('SELECT * FROM nightmare_delivery_settings WHERE setting_id=1 LIMIT 1');
        return rows[0];
    }
    async function event(conn, orderId, actor, type, details = null) {
        await conn.execute('INSERT INTO nightmare_delivery_events (order_id,actor,event_type,details) VALUES (?,?,?,?)',
            [orderId, String(actor).slice(0, 32), type, details == null ? null : String(details).slice(0, 255)]);
    }

    // The plugin is the only trusted source for creating an order because it must
    // first remove the actual item stacks from the player's inventory into escrow.
    app.post('/internal/delivery/orders', requirePluginKey, async (req, res) => {
        const body = req.body || {};
        const sender = String(body.sender || '');
        const recipient = String(body.recipient || '');
        const mode = String(body.mode || '');
        const items = jsonItems(body.items);
        const summary = String(body.itemSummary || 'Vật phẩm Minecraft').slice(0, 255);
        const reference = String(body.pluginReference || '').slice(0, 80);
        if (!validPlayerName(sender) || !validPlayerName(recipient) ||
            sender.toLowerCase() === recipient.toLowerCase() ||
            !VALID_MODES.has(mode) || !items || !reference) {
            return res.status(400).json({ status: 'error', message: 'Thông tin đơn giao hàng không hợp lệ.' });
        }
        try {
            const settings = await getSettings();
            if (!settings.enabled) return res.status(409).json({ status: 'error', message: 'Hệ thống giao hàng đang tạm tắt.' });
            if ((mode === 'direct' && !settings.direct_enabled) || (mode === 'automatic' && !settings.automatic_enabled)) {
                return res.status(409).json({ status: 'error', message: 'Chế độ giao hàng này hiện đang tắt.' });
            }
            const baseFee = Number(settings.base_fee);
            const tip = safeInt(body.tip, 0);
            const maxTip = Number(settings.max_tip);
            if (tip < 0 || tip > maxTip) {
                return res.status(400).json({ status: 'error', message: `Tiền tip phải từ 0 đến ${maxTip} xu.` });
            }
            const [existingRows] = await pool.execute(
                'SELECT * FROM nightmare_delivery_orders WHERE plugin_reference=? LIMIT 1',
                [reference]
            );
            if (existingRows.length) {
                return res.json({ status: 'success', order: rowToOrder(existingRows[0]), reused: true });
            }
            const id = crypto.randomUUID();
            const total = baseFee + tip;
            await pool.execute(`INSERT INTO nightmare_delivery_orders
                (id,sender_username,recipient_username,delivery_mode,item_payload,item_summary,base_fee,tip,total_fee,plugin_reference)
                VALUES (?,?,?,?,?,?,?,?,?,?)`,
                [id, sender, recipient, mode, items, summary, baseFee, tip, total, reference]);
            await pool.execute('INSERT INTO nightmare_delivery_events (order_id,actor,event_type,details) VALUES (?,?,?,?)',
                [id, sender, 'created', `mode=${mode};total=${total}`]);
            return res.status(201).json({ status: 'success', order: { id, sender, recipient, mode, status: 'waiting_shipper', baseFee, tip, total } });
        } catch (err) {
            if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ status: 'error', message: 'Đơn hàng tham chiếu này đã được tạo.' });
            console.error('[Delivery] Create order failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể tạo đơn giao hàng lúc này.' });
        }
    });

    // Reconcile plugin retries/timeouts using the unique escrow reference.
    app.get('/internal/delivery/orders/by-reference/:reference', requirePluginKey, async (req, res) => {
        const reference = String(req.params.reference || '').slice(0, 80);
        if (!reference) return res.status(400).json({ status: 'error', message: 'Missing order reference.' });
        try {
            await ensureSchema();
            const [rows] = await pool.execute(
                'SELECT * FROM nightmare_delivery_orders WHERE plugin_reference=? LIMIT 1',
                [reference]
            );
            if (!rows.length) return res.json({ status: 'success', found: false });
            return res.json({ status: 'success', found: true, order: rowToOrder(rows[0]) });
        } catch (err) {
            console.error('[Delivery] Reference reconciliation failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Could not reconcile delivery order.' });
        }
    });

    app.get('/internal/delivery/config', requirePluginKey, async (req, res) => {
        try {
            const s = await getSettings();
            return res.json({ status: 'success', enabled: Boolean(s.enabled),
                defaultMode: s.default_mode, directEnabled: Boolean(s.direct_enabled),
                automaticEnabled: Boolean(s.automatic_enabled), baseFee: Number(s.base_fee),
                maxTip: Number(s.max_tip), shipperReward: Number(s.shipper_reward) });
        } catch (err) {
            console.error('[Delivery] Plugin config failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Delivery config unavailable.' });
        }
    });

    app.post('/internal/delivery/orders/:id/confirm', requirePluginKey, async (req, res) => {
        const recipient = String(req.body?.recipient || '');
        if (!validPlayerName(recipient)) return res.status(400).json({ status: 'error', message: 'Người nhận không hợp lệ.' });
        try {
            await ensureSchema();
            const [result] = await pool.execute(`UPDATE nightmare_delivery_orders
                SET status='delivered',confirmed_at=NOW()
                WHERE id=? AND LOWER(recipient_username)=LOWER(?) AND status='awaiting_confirmation'`,
                [req.params.id, recipient]);
            if (!result.affectedRows) {
                const [existing] = await pool.execute(
                    "SELECT status FROM nightmare_delivery_orders WHERE id=? AND LOWER(recipient_username)=LOWER(?) LIMIT 1",
                    [req.params.id, recipient]
                );
                if (existing[0]?.status === 'delivered') {
                    return res.json({ status: 'success', message: 'Đơn đã được xác nhận trước đó.', reused: true });
                }
                return res.status(409).json({ status: 'error', message: 'Đơn chưa sẵn sàng xác nhận.' });
            }
            await pool.execute('INSERT INTO nightmare_delivery_events (order_id,actor,event_type) VALUES (?,?,?)',
                [req.params.id, recipient, 'recipient_confirmed_in_game']);
            return res.json({ status: 'success', message: 'Recipient confirmed delivery.' });
        } catch (err) {
            console.error('[Delivery] Plugin confirmation failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Could not confirm delivery.' });
        }
    });

    app.get('/internal/delivery/queue', requirePluginKey, async (req, res) => {
        try {
            await ensureSchema();
            const [rows] = await pool.query(`SELECT * FROM nightmare_delivery_orders
                WHERE status IN ('waiting_shipper','accepted','in_transit','awaiting_confirmation')
                ORDER BY created_at ASC LIMIT 100`);
            return res.json({ status: 'success', orders: rows.map(rowToOrder) });
        } catch (err) {
            console.error('[Delivery] Queue read failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Delivery queue unavailable.' });
        }
    });

    app.post('/internal/delivery/orders/:id/claim', requirePluginKey, async (req, res) => {
        const shipper = String(req.body?.shipper || '');
        if (!validPlayerName(shipper)) return res.status(400).json({ status: 'error', message: 'Shipper không hợp lệ.' });
        try {
            await ensureAccessSchema();
            const conn = await pool.getConnection();
            try {
                await conn.beginTransaction();
                const [rows] = await conn.execute('SELECT * FROM nightmare_delivery_orders WHERE id=? FOR UPDATE', [req.params.id]);
                const [shipperRows] = await conn.execute(
                    'SELECT status FROM nightmare_delivery_shipper_applications WHERE LOWER(username)=LOWER(?) FOR UPDATE',
                    [shipper]
                );
                if (shipperRows[0]?.status !== 'approved') {
                    await conn.rollback();
                    return res.status(403).json({ status: 'error', message: 'Tài khoản chưa được Owner duyệt làm Shipper.' });
                }
                if (!rows.length || rows[0].status !== 'waiting_shipper') {
                    await conn.rollback();
                    return res.status(409).json({ status: 'error', message: 'Đơn đã được nhận hoặc không còn tồn tại.' });
                }
                await conn.execute(`UPDATE nightmare_delivery_orders SET shipper_username=?,status='accepted',claimed_at=NOW()
                    WHERE id=? AND status='waiting_shipper'`, [shipper, req.params.id]);
                await event(conn, req.params.id, shipper, 'claimed');
                await conn.commit();
                return res.json({ status: 'success', message: 'Đã nhận đơn.' });
            } catch (err) { await conn.rollback(); throw err; }
            finally { conn.release(); }
        } catch (err) {
            console.error('[Delivery] Claim failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể nhận đơn.' });
        }
    });

    app.post('/internal/delivery/orders/:id/status', requirePluginKey, async (req, res) => {
        const shipper = String(req.body?.shipper || '');
        const nextStatus = String(req.body?.status || '');
        if (!validPlayerName(shipper) || !['in_transit','awaiting_confirmation','delivered','failed'].includes(nextStatus)) {
            return res.status(400).json({ status: 'error', message: 'Trạng thái không hợp lệ.' });
        }
        try {
            await ensureAccessSchema();
            const conn = await pool.getConnection();
            try {
                await conn.beginTransaction();
                const [rows] = await conn.execute('SELECT * FROM nightmare_delivery_orders WHERE id=? FOR UPDATE', [req.params.id]);
                const order = rows[0];
                const [shipperRows] = await conn.execute(
                    'SELECT status FROM nightmare_delivery_shipper_applications WHERE LOWER(username)=LOWER(?) FOR UPDATE',
                    [shipper]
                );
                if (!order || String(order.shipper_username || '').toLowerCase() !== shipper.toLowerCase() ||
                    shipperRows[0]?.status !== 'approved') {
                    await conn.rollback();
                    return res.status(403).json({ status: 'error', message: 'Bạn không phải shipper của đơn này.' });
                }
                // Idempotent retry: a previous request may have committed while its response timed out.
                if (order.status === nextStatus || (order.status === 'delivered' && nextStatus === 'awaiting_confirmation')) {
                    await conn.commit();
                    return res.json({ status: 'success', message: 'Trạng thái đã được đồng bộ trước đó hoặc đơn đã tiến tới trạng thái hoàn tất.', reused: true });
                }
                const allowed = {
                    accepted: ['in_transit','awaiting_confirmation','delivered','failed'],
                    in_transit: ['awaiting_confirmation','delivered','failed'],
                    awaiting_confirmation: ['delivered','failed']
                };
                if (!allowed[order.status]?.includes(nextStatus)) {
                    await conn.rollback();
                    return res.status(409).json({ status: 'error', message: 'Không thể chuyển trạng thái đơn.' });
                }
                await conn.execute(`UPDATE nightmare_delivery_orders SET status=?,
                    payment_status=IF(? IN ('awaiting_confirmation','delivered'),'paid',payment_status),
                    delivered_at=IF(?='awaiting_confirmation' OR ?='delivered',NOW(),delivered_at),
                    confirmed_at=IF(?='delivered',NOW(),confirmed_at)
                    WHERE id=?`, [nextStatus,nextStatus,nextStatus,nextStatus,nextStatus,req.params.id]);
                await event(conn, req.params.id, shipper, nextStatus);
                await conn.commit();
                return res.json({ status: 'success', message: 'Đã cập nhật trạng thái.' });
            } catch (err) { await conn.rollback(); throw err; }
            finally { conn.release(); }
        } catch (err) {
            console.error('[Delivery] Status update failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể cập nhật đơn.' });
        }
    });


    // Shipper access is granted only after an Owner-reviewed application.
    let accessSchemaPromise;
    async function ensureAccessSchema() {
        if (!accessSchemaPromise) {
            accessSchemaPromise = (async () => {
        await ensureSchema();
        await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_delivery_shipper_applications (
            username VARCHAR(16) NOT NULL PRIMARY KEY,
            reason VARCHAR(500) NOT NULL,
            status ENUM('pending','approved','rejected','revoked') NOT NULL DEFAULT 'pending',
            reviewed_by VARCHAR(16) NULL,
            reviewed_at DATETIME NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_shipper_application_status (status, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
        await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_delivery_products (
            id CHAR(36) PRIMARY KEY,
            name VARCHAR(80) NOT NULL,
            description VARCHAR(500) NOT NULL DEFAULT '',
            item_payload MEDIUMTEXT NOT NULL,
            item_summary VARCHAR(255) NOT NULL,
            price INT UNSIGNED NOT NULL,
            stock INT UNSIGNED NOT NULL DEFAULT 0,
            active TINYINT(1) NOT NULL DEFAULT 1,
            owner_username VARCHAR(16) NOT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_delivery_products_active (active, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
        const [referenceColumns] = await pool.query("SHOW COLUMNS FROM nightmare_delivery_products LIKE 'plugin_reference'");
        if (!referenceColumns.length) await pool.query("ALTER TABLE nightmare_delivery_products ADD COLUMN plugin_reference VARCHAR(80) NULL");
        const [referenceIndexes] = await pool.query("SHOW INDEX FROM nightmare_delivery_products WHERE Key_name='uq_delivery_product_reference'");
        if (!referenceIndexes.length) await pool.query("ALTER TABLE nightmare_delivery_products ADD UNIQUE KEY uq_delivery_product_reference (plugin_reference)");
            })().catch(err => { accessSchemaPromise = null; throw err; });
        }
        return accessSchemaPromise;
    }
    async function isApprovedShipper(username) {
        await ensureAccessSchema();
        const [rows] = await pool.execute(
            "SELECT status FROM nightmare_delivery_shipper_applications WHERE LOWER(username)=LOWER(?) LIMIT 1",
            [String(username || '')]
        );
        return rows[0]?.status === 'approved';
    }
    function validProductPayload(payload) {
        if (typeof payload !== 'string' || payload.length < 20 || payload.length > 12000) return false;
        try {
            const item = JSON.parse(payload);
            return item && typeof item === 'object' && typeof item.base64 === 'string' &&
                item.base64.length > 10 && item.base64.length <= 10000 &&
                Number.isInteger(Number(item.amount)) && Number(item.amount) > 0 && Number(item.amount) <= 64;
        } catch { return false; }
    }

    app.post('/api/delivery/shipper/apply', authenticateToken, async (req, res) => {
        const username = String(req.user?.username || '');
        const reason = String(req.body?.reason || '').trim().slice(0, 500);
        if (!validPlayerName(username)) return res.status(400).json({ status: 'error', message: 'Tên Minecraft không hợp lệ.' });
        if (reason.length < 10) return res.status(400).json({ status: 'error', message: 'Hãy mô tả lý do và kinh nghiệm ít nhất 10 ký tự.' });
        try {
            await ensureAccessSchema();
            const [rows] = await pool.execute(
                'SELECT status FROM nightmare_delivery_shipper_applications WHERE LOWER(username)=LOWER(?) LIMIT 1',
                [username]
            );
            if (rows[0]?.status === 'approved') return res.status(409).json({ status: 'error', message: 'Bạn đã được cấp quyền Shipper.' });
            if (rows[0]?.status === 'pending') return res.status(409).json({ status: 'error', message: 'Đơn của bạn đang chờ Owner xét duyệt.' });
            await pool.execute(`INSERT INTO nightmare_delivery_shipper_applications (username,reason,status,reviewed_by,reviewed_at)
                VALUES (?,?,'pending',NULL,NULL)
                ON CONFLICT (username) DO UPDATE SET reason=EXCLUDED.reason,status='pending',reviewed_by=NULL,reviewed_at=NULL`,
                [username, reason]);
            return res.status(201).json({ status: 'success', message: 'Đã gửi đơn xin làm Shipper. Vui lòng chờ Owner xét duyệt.' });
        } catch (err) {
            console.error('[Delivery] Shipper application failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể gửi đơn lúc này.' });
        }
    });


    app.post('/internal/delivery/shipper/apply', requirePluginKey, async (req, res) => {
        const username = String(req.body?.username || '');
        const reason = String(req.body?.reason || '').trim().slice(0, 500);
        if (!validPlayerName(username) || reason.length < 10) {
            return res.status(400).json({ status: 'error', message: 'Tên hoặc nội dung đơn đăng ký không hợp lệ.' });
        }
        try {
            await ensureAccessSchema();
            const [rows] = await pool.execute(
                'SELECT status FROM nightmare_delivery_shipper_applications WHERE LOWER(username)=LOWER(?) LIMIT 1',
                [username]
            );
            if (rows[0]?.status === 'approved') return res.status(409).json({ status: 'error', message: 'Bạn đã được cấp quyền Shipper.' });
            if (rows[0]?.status === 'pending') return res.status(409).json({ status: 'error', message: 'Đơn của bạn đang chờ Owner xét duyệt.' });
            await pool.execute(`INSERT INTO nightmare_delivery_shipper_applications (username,reason,status,reviewed_by,reviewed_at)
                VALUES (?,?,'pending',NULL,NULL)
                ON CONFLICT (username) DO UPDATE SET reason=EXCLUDED.reason,status='pending',reviewed_by=NULL,reviewed_at=NULL`,
                [username, reason]);
            return res.status(201).json({ status: 'success', message: 'Đã gửi đơn xin làm Shipper. Vui lòng chờ Owner xét duyệt.' });
        } catch (err) {
            console.error('[Delivery] Internal shipper application failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể gửi đơn lúc này.' });
        }
    });

    app.get('/api/delivery/shipper/status', authenticateToken, async (req, res) => {
        try {
            await ensureAccessSchema();
            const [rows] = await pool.execute(
                'SELECT username,reason,status,reviewed_by,reviewed_at,created_at FROM nightmare_delivery_shipper_applications WHERE LOWER(username)=LOWER(?) LIMIT 1',
                [String(req.user?.username || '')]
            );
            return res.json({ status: 'success', application: rows[0] || null, approved: rows[0]?.status === 'approved' });
        } catch (err) {
            console.error('[Delivery] Shipper status failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể đọc trạng thái đơn.' });
        }
    });

    app.get('/api/admin/delivery/shippers', authenticateToken, requireWebsiteOwner, async (req, res) => {
        try {
            await ensureAccessSchema();
            const [rows] = await pool.query(`SELECT username,reason,status,reviewed_by,reviewed_at,created_at
                FROM nightmare_delivery_shipper_applications ORDER BY
                FIELD(status,'pending','approved','rejected','revoked'),created_at DESC LIMIT 200`);
            return res.json({ status: 'success', applications: rows });
        } catch (err) {
            console.error('[Delivery] Shipper applications read failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể tải đơn đăng ký.' });
        }
    });

    app.patch('/api/admin/delivery/shippers/:username', authenticateToken, requireWebsiteOwner, async (req, res) => {
        const username = String(req.params.username || '');
        const action = String(req.body?.action || '');
        if (!validPlayerName(username) || !['approve','reject','revoke'].includes(action)) {
            return res.status(400).json({ status: 'error', message: 'Tên người chơi hoặc thao tác không hợp lệ.' });
        }
        const next = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'revoked';
        try {
            await ensureAccessSchema();
            const [result] = await pool.execute(`UPDATE nightmare_delivery_shipper_applications
                SET status=?,reviewed_by=?,reviewed_at=NOW() WHERE LOWER(username)=LOWER(?)`,
                [next, String(req.user.username), username]);
            if (!result.affectedRows) return res.status(404).json({ status: 'error', message: 'Không tìm thấy đơn đăng ký.' });
            let permissionSynced = false;
            if (typeof executeMcCommand === 'function') {
                try {
                    const permissionResult = await executeMcCommand(`lp user ${username} permission set nightmare.delivery.shipper ${action === 'approve' ? 'true' : 'false'}`);
                    const permissionOk = !/unknown command|not found|error:/i.test(String(permissionResult || ''));
                    if (permissionOk) {
                        const tagCommand = action === 'approve'
                            ? `lp user ${username} meta setprefix 80 "&c[Shipper] "`
                            : `lp user ${username} meta removeprefix 80`;
                        const tagResult = await executeMcCommand(tagCommand);
                        permissionSynced = !/unknown command|not found|error:/i.test(String(tagResult || ''));
                    }
                } catch (err) {
                    console.error('[Delivery] LuckPerms sync failed:', err.code || 'RCON_ERROR');
                }
            }
            return res.json({ status: 'success', applicationStatus: next, permissionSynced,
                message: action === 'approve' ? 'Đã duyệt Shipper.' : action === 'reject' ? 'Đã từ chối đơn.' : 'Đã thu hồi quyền Shipper.' });
        } catch (err) {
            console.error('[Delivery] Shipper review failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể cập nhật quyền Shipper.' });
        }
    });

    app.get('/internal/delivery/shippers/:username', requirePluginKey, async (req, res) => {
        const username = String(req.params.username || '');
        if (!validPlayerName(username)) return res.status(400).json({ status: 'error', message: 'Tên người chơi không hợp lệ.' });
        try {
            const approved = await isApprovedShipper(username);
            const [rows] = await pool.execute('SELECT status FROM nightmare_delivery_shipper_applications WHERE LOWER(username)=LOWER(?) LIMIT 1', [username]);
            return res.json({ status: 'success', username, approved, applicationStatus: rows[0]?.status || null });
        } catch (err) {
            console.error('[Delivery] Internal shipper check failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không kiểm tra được quyền Shipper.' });
        }
    });

    // Owner-only product publishing. The item stack is escrowed by the in-game plugin.
    app.post('/internal/store/products', requirePluginKey, async (req, res) => {
        const owner = String(req.body?.owner || '');
        const name = String(req.body?.name || '').trim().slice(0, 80);
        const description = String(req.body?.description || '').trim().slice(0, 500);
        const item = req.body?.item;
        const price = safeInt(req.body?.price, -1);
        const reference = String(req.body?.pluginReference || '').slice(0, 80);
        if (!configuredOwner(owner) || name.length < 2 || !item || !validProductPayload(JSON.stringify(item)) ||
            !reference || price < 1 || price > 100000000) {
            return res.status(403).json({ status: 'error', message: 'Chỉ Owner mới được đăng sản phẩm hợp lệ.' });
        }
        try {
            await ensureAccessSchema();
            const [existingRows] = await pool.execute(
                'SELECT id,name,description,item_summary,price,stock,active FROM nightmare_delivery_products WHERE plugin_reference=? LIMIT 1',
                [reference]
            );
            if (existingRows.length) {
                const p = existingRows[0];
                return res.json({ status: 'success', product: {
                    id:p.id,name:p.name,description:p.description,itemSummary:p.item_summary,
                    price:Number(p.price),stock:Number(p.stock),active:Boolean(p.active)
                }, reused: true });
            }
            const id = crypto.randomUUID();
            const summary = String(item.amount) + 'x ' + String(item.material || 'ITEM').slice(0, 32);
            await pool.execute(`INSERT INTO nightmare_delivery_products
                (id,name,description,item_payload,item_summary,price,stock,active,owner_username,plugin_reference)
                VALUES (?,?,?,?,?,?,?,1,?,?)`,
                [id,name,description,JSON.stringify(item),summary,price,1,owner,reference]);
            return res.status(201).json({ status: 'success', product: { id,name,description,itemSummary:summary,price,stock:Number(item.amount),active:true } });
        } catch (err) {
            if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ status: 'error', message: 'Sản phẩm theo mã tham chiếu này đã được tạo.' });
            console.error('[Delivery] Store product create failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể đưa sản phẩm lên cửa hàng.' });
        }
    });

    app.get('/internal/store/products/by-reference/:reference', requirePluginKey, async (req, res) => {
        const reference = String(req.params.reference || '').slice(0, 80);
        if (!reference) return res.status(400).json({ status: 'error', message: 'Missing product reference.' });
        try {
            await ensureAccessSchema();
            const [rows] = await pool.execute('SELECT id,name,description,item_summary,price,stock,active FROM nightmare_delivery_products WHERE plugin_reference=? LIMIT 1', [reference]);
            if (!rows.length) return res.json({ status: 'success', found: false });
            const p = rows[0];
            return res.json({ status: 'success', found: true, product: { id:p.id,name:p.name,description:p.description,itemSummary:p.item_summary,price:Number(p.price),stock:Number(p.stock),active:Boolean(p.active) }});
        } catch (err) {
            console.error('[Delivery] Product reference reconciliation failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Could not reconcile store product.' });
        }
    });

    app.get('/api/store/products', async (req, res) => {
        try {
            await ensureAccessSchema();
            const [rows] = await pool.query(`SELECT id,name,description,item_summary,price,stock,created_at
                FROM nightmare_delivery_products WHERE active=1 AND stock>0 ORDER BY created_at DESC LIMIT 100`);
            return res.json({ status: 'success', products: rows.map(p => ({ ...p, price:Number(p.price), stock:Number(p.stock) })) });
        } catch (err) {
            console.error('[Delivery] Store listing failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Cửa hàng hiện chưa khả dụng.' });
        }
    });


    app.post('/api/store/products/:id/order', authenticateToken, async (req, res) => {
        const buyer = String(req.user?.username || '');
        if (!validPlayerName(buyer)) return res.status(400).json({ status: 'error', message: 'Tài khoản người mua không hợp lệ.' });
        let conn;
        try {
            await ensureAccessSchema();
            const settings = await getSettings();
            if (!settings.enabled || !settings.automatic_enabled) {
                return res.status(409).json({ status: 'error', message: 'Giao hàng tự động đang tạm tắt.' });
            }
            conn = await pool.getConnection();
            await conn.beginTransaction();
            const [rows] = await conn.execute('SELECT * FROM nightmare_delivery_products WHERE id=? AND active=1 FOR UPDATE', [req.params.id]);
            const product = rows[0];
            if (!product || Number(product.stock) < 1) {
                await conn.rollback();
                return res.status(404).json({ status: 'error', message: 'Sản phẩm đã hết hàng hoặc không còn được bán.' });
            }
            if (String(product.owner_username).toLowerCase() === buyer.toLowerCase()) {
                await conn.rollback();
                return res.status(400).json({ status: 'error', message: 'Bạn không thể tự mua sản phẩm của mình.' });
            }
            const item = JSON.parse(product.item_payload);
            item.storePrice = Number(product.price);
            item.storeOwner = product.owner_username;
            const [feeRows] = await conn.query('SELECT base_fee FROM nightmare_delivery_settings WHERE setting_id=1 LIMIT 1');
            const baseFee = Number(feeRows[0]?.base_fee || 200);
            const total = baseFee + Number(product.price);
            const orderId = crypto.randomUUID();
            const reference = 'store:' + product.id + ':' + orderId;
            await conn.execute('UPDATE nightmare_delivery_products SET stock=0,active=0 WHERE id=?', [product.id]);
            await conn.execute(`INSERT INTO nightmare_delivery_orders
                (id,sender_username,recipient_username,delivery_mode,status,item_payload,item_summary,base_fee,tip,total_fee,plugin_reference)
                VALUES (?,?,?,'automatic','waiting_shipper',?,?,?,0,?,?)`,
                [orderId,product.owner_username,buyer,JSON.stringify([item]),product.item_summary,baseFee,total,reference]);
            await conn.execute('INSERT INTO nightmare_delivery_events (order_id,actor,event_type,details) VALUES (?,?,?,?)',
                [orderId,buyer,'store_purchase',`product=${product.id};price=${product.price}`]);
            await conn.commit();
            return res.status(201).json({ status: 'success', order: { id:orderId, productId:product.id,
                productName:product.name, itemSummary:product.item_summary, itemPrice:Number(product.price),
                deliveryFee:baseFee, total, status:'waiting_shipper' } });
        } catch (err) {
            if (conn) { try { await conn.rollback(); } catch {} }
            console.error('[Delivery] Store order failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể tạo đơn mua hàng lúc này.' });
        } finally {
            if (conn) conn.release();
        }
    });

    app.get('/api/admin/store/products', authenticateToken, requireWebsiteOwner, async (req, res) => {
        try {
            await ensureAccessSchema();
            const [rows] = await pool.query('SELECT * FROM nightmare_delivery_products ORDER BY created_at DESC LIMIT 200');
            return res.json({ status: 'success', products: rows.map(p => ({ ...p, price:Number(p.price), stock:Number(p.stock) })) });
        } catch (err) {
            console.error('[Delivery] Owner product list failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể tải kho cửa hàng.' });
        }
    });

    app.patch('/api/admin/store/products/:id', authenticateToken, requireWebsiteOwner, async (req, res) => {
        const price = req.body?.price == null ? null : safeInt(req.body.price, -1);
        const stock = req.body?.stock == null ? null : safeInt(req.body.stock, -1);
        const active = req.body?.active;
        if ((price !== null && (price < 1 || price > 100000000)) || stock !== null ||
            (active !== undefined && typeof active !== 'boolean')) {
            return res.status(400).json({ status: 'error', message: 'Giá, số lượng hoặc trạng thái không hợp lệ.' });
        }
        try {
            await ensureAccessSchema();
            const [rows] = await pool.execute('SELECT id FROM nightmare_delivery_products WHERE id=? LIMIT 1', [req.params.id]);
            if (!rows.length) return res.status(404).json({ status: 'error', message: 'Không tìm thấy sản phẩm.' });
            await pool.execute(`UPDATE nightmare_delivery_products SET
                price=COALESCE(?,price),active=COALESCE(?,active) WHERE id=?`,
                [price,active === undefined ? null : (active ? 1 : 0),req.params.id]);
            return res.json({ status: 'success', message: 'Đã cập nhật sản phẩm.' });
        } catch (err) {
            console.error('[Delivery] Store product update failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể cập nhật sản phẩm.' });
        }
    });

    function isConfiguredShipper(username) {
        const allowed = String(process.env.DELIVERY_SHIPPER_USERNAMES || '')
            .split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
        return allowed.includes(String(username || '').trim().toLowerCase());
    }

    app.get('/api/delivery/available', authenticateToken, async (req, res) => {
        const username = String(req.user?.username || '');
        if (!await isApprovedShipper(username)) return res.status(403).json({ status: 'error', message: 'Tài khoản chưa được Owner duyệt làm Shipper.' });
        try {
            await ensureSchema();
            const [rows] = await pool.query(`SELECT id,sender_username,recipient_username,delivery_mode,status,item_summary,
                base_fee,tip,total_fee,created_at FROM nightmare_delivery_orders
                WHERE status='waiting_shipper' ORDER BY created_at ASC LIMIT 100`);
            return res.json({ status: 'success', orders: rows.map(row => ({
                id: row.id, sender: row.sender_username, recipient: row.recipient_username,
                mode: row.delivery_mode, status: row.status, itemSummary: row.item_summary,
                baseFee: Number(row.base_fee), tip: Number(row.tip), total: Number(row.total_fee), createdAt: row.created_at
            })) });
        } catch (err) {
            console.error('[Delivery] Available orders failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể tải đơn đang chờ.' });
        }
    });

    app.post('/api/delivery/orders/:id/claim', authenticateToken, async (req, res) => {
        const shipper = String(req.user?.username || '');
        if (!await isApprovedShipper(shipper)) return res.status(403).json({ status: 'error', message: 'Tài khoản chưa được Owner duyệt làm Shipper.' });
        try {
            await ensureSchema();
            const conn = await pool.getConnection();
            try {
                await conn.beginTransaction();
                const [rows] = await conn.execute('SELECT * FROM nightmare_delivery_orders WHERE id=? FOR UPDATE', [req.params.id]);
                if (!rows.length || rows[0].status !== 'waiting_shipper') {
                    await conn.rollback();
                    return res.status(409).json({ status: 'error', message: 'Đơn đã được nhận hoặc không còn tồn tại.' });
                }
                await conn.execute(`UPDATE nightmare_delivery_orders SET shipper_username=?,status='accepted',claimed_at=NOW()
                    WHERE id=? AND status='waiting_shipper'`, [shipper, req.params.id]);
                await event(conn, req.params.id, shipper, 'claimed_from_web');
                await conn.commit();
                return res.json({ status: 'success', message: 'Đã nhận đơn giao hàng.' });
            } catch (err) { await conn.rollback(); throw err; }
            finally { conn.release(); }
        } catch (err) {
            console.error('[Delivery] Web claim failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể nhận đơn.' });
        }
    });

    app.post('/api/delivery/orders/:id/confirm', authenticateToken, async (req, res) => {
        const recipient = String(req.user?.username || '');
        try {
            await ensureSchema();
            const [result] = await pool.execute(`UPDATE nightmare_delivery_orders SET status='delivered',confirmed_at=NOW()
                WHERE id=? AND LOWER(recipient_username)=LOWER(?) AND delivery_mode='direct'
                AND status='awaiting_confirmation'`, [req.params.id, recipient]);
            if (!result.affectedRows) return res.status(409).json({ status: 'error', message: 'Đơn chưa sẵn sàng xác nhận hoặc không thuộc về bạn.' });
            await pool.execute('INSERT INTO nightmare_delivery_events (order_id,actor,event_type) VALUES (?,?,?)',
                [req.params.id, recipient, 'recipient_confirmed']);
            return res.json({ status: 'success', message: 'Đã xác nhận nhận hàng.' });
        } catch (err) {
            console.error('[Delivery] Recipient confirmation failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể xác nhận đơn.' });
        }
    });

    app.get('/api/delivery/orders', authenticateToken, async (req, res) => {
        try {
            await ensureSchema();
            const username = String(req.user?.username || '');
            const [rows] = await pool.execute(`SELECT * FROM nightmare_delivery_orders
                WHERE LOWER(sender_username)=LOWER(?) OR LOWER(recipient_username)=LOWER(?) OR LOWER(shipper_username)=LOWER(?)
                ORDER BY created_at DESC LIMIT 100`, [username, username, username]);
            return res.json({ status: 'success', orders: rows.map(rowToOrder) });
        } catch (err) {
            console.error('[Delivery] User orders failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể tải đơn giao hàng.' });
        }
    });

    app.post('/api/delivery/orders/:id/tip', authenticateToken, async (req, res) => {
        const tip = safeInt(req.body?.tip, -1);
        try {
            const settings = await getSettings();
            if (tip < 0 || tip > Number(settings.max_tip)) {
                return res.status(400).json({ status: 'error', message: `Tip chỉ được từ 0 đến ${settings.max_tip} xu. Phí cơ bản không thể thấp hơn.` });
            }
            const [result] = await pool.execute(`UPDATE nightmare_delivery_orders
                SET tip=?,total_fee=base_fee+?
                WHERE id=? AND LOWER(recipient_username)=LOWER(?) AND status IN ('waiting_shipper','accepted')`,
                [tip, tip, req.params.id, String(req.user?.username || '')]);
            if (!result.affectedRows) return res.status(404).json({ status: 'error', message: 'Không tìm thấy đơn hoặc đơn đã bắt đầu giao.' });
            const [rows] = await pool.execute('SELECT base_fee,total_fee FROM nightmare_delivery_orders WHERE id=?', [req.params.id]);
            return res.json({ status: 'success', baseFee: Number(rows[0].base_fee), tip, total: Number(rows[0].total_fee) });
        } catch (err) {
            console.error('[Delivery] Tip update failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể cập nhật tip.' });
        }
    });

    app.get('/api/admin/delivery/settings', authenticateToken, requireWebsiteOwner, async (req, res) => {
        try {
            const s = await getSettings();
            return res.json({ status: 'success', settings: {
                enabled: Boolean(s.enabled), defaultMode: s.default_mode,
                directEnabled: Boolean(s.direct_enabled), automaticEnabled: Boolean(s.automatic_enabled),
                baseFee: Number(s.base_fee), maxTip: Number(s.max_tip), shipperReward: Number(s.shipper_reward)
            }});
        } catch (err) {
            console.error('[Delivery] Settings read failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể tải cấu hình giao hàng.' });
        }
    });

    app.patch('/api/admin/delivery/settings', authenticateToken, requireWebsiteOwner, async (req, res) => {
        const b = req.body || {};
        const baseFee = safeInt(b.baseFee, -1), maxTip = safeInt(b.maxTip, -1), reward = safeInt(b.shipperReward, -1);
        if (baseFee < 1 || baseFee > 100000000 || maxTip < 0 || maxTip > 1000000 || reward < 0 || reward > 100000000 ||
            !['direct','automatic'].includes(String(b.defaultMode || ''))) {
            return res.status(400).json({ status: 'error', message: 'Cấu hình giá hoặc chế độ không hợp lệ.' });
        }
        try {
            await ensureSchema();
            await pool.execute(`UPDATE nightmare_delivery_settings SET enabled=?,default_mode=?,direct_enabled=?,
                automatic_enabled=?,base_fee=?,max_tip=?,shipper_reward=? WHERE setting_id=1`,
                [b.enabled ? 1 : 0, b.defaultMode, b.directEnabled ? 1 : 0, b.automaticEnabled ? 1 : 0, baseFee, maxTip, reward]);
            return res.json({ status: 'success', message: 'Đã lưu cấu hình giao hàng.' });
        } catch (err) {
            console.error('[Delivery] Settings update failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể lưu cấu hình.' });
        }
    });

    app.get('/api/admin/delivery/orders', authenticateToken, requireWebsiteOwner, async (req, res) => {
        try {
            await ensureSchema();
            const [rows] = await pool.query('SELECT * FROM nightmare_delivery_orders ORDER BY created_at DESC LIMIT 200');
            return res.json({ status: 'success', orders: rows.map(rowToOrder) });
        } catch (err) {
            console.error('[Delivery] Owner order list failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể tải danh sách đơn.' });
        }
    });

    app.get('/api/delivery/config', async (req, res) => {
        try {
            const s = await getSettings();
            return res.json({ status: 'success', enabled: Boolean(s.enabled), defaultMode: s.default_mode,
                directEnabled: Boolean(s.direct_enabled), automaticEnabled: Boolean(s.automatic_enabled),
                baseFee: Number(s.base_fee), maxTip: Number(s.max_tip) });
        } catch (err) {
            console.error('[Delivery] Public config failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không thể tải cấu hình giao hàng.' });
        }
    });
}
module.exports = { registerDelivery };
