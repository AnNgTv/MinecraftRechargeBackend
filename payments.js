'use strict';

const crypto = require('crypto');

const AMOUNTS = [10000, 20000, 50000, 100000, 200000, 500000, 1000000];
const USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;

function timingSafeTextEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function paymentConfig() {
  const rate = Number.parseInt(process.env.POINTS_PER_1000_VND || '10', 10);
  const eventBonus = Number.parseInt(process.env.PAYMENT_EVENT_BONUS_PERCENT || '0', 10);
  const bankReady = Boolean(
    process.env.BANK_BIN &&
    process.env.BANK_ACCOUNT &&
    process.env.BANK_ACCOUNT_NAME &&
    process.env.SEPAY_WEBHOOK_SECRET &&
    process.env.SEPAY_ACCOUNT_NUMBER
  );
  return {
    enabled: bankReady && Number.isSafeInteger(rate) && rate > 0 &&
      Number.isSafeInteger(eventBonus) && eventBonus >= 0 && eventBonus <= 200,
    bankReady,
    rate,
    eventBonus: Number.isSafeInteger(eventBonus) && eventBonus >= 0 && eventBonus <= 200 ? eventBonus : 0,
    donationBonus: 5
  };
}

async function ensurePaymentSchema(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_payment_orders (
    id CHAR(36) PRIMARY KEY,
    payment_code VARCHAR(24) NOT NULL UNIQUE,
    username VARCHAR(16) NOT NULL,
    transaction_type ENUM('recharge','server','donation') NOT NULL,
    amount_vnd BIGINT UNSIGNED NOT NULL,
    base_points BIGINT UNSIGNED NOT NULL,
    bonus_percent INT UNSIGNED NOT NULL DEFAULT 0,
    bonus_points BIGINT UNSIGNED NOT NULL DEFAULT 0,
    total_points BIGINT UNSIGNED NOT NULL,
    status ENUM('pending','paid','fulfilled','needs_review','expired') NOT NULL DEFAULT 'pending',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMP NOT NULL,
    paid_at TIMESTAMP NULL,
    fulfilled_at TIMESTAMP NULL,
    INDEX idx_nightmare_payment_user (username, created_at),
    INDEX idx_nightmare_payment_status (status, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_server_bonus_claims (
    username VARCHAR(16) NOT NULL PRIMARY KEY,
    order_id CHAR(36) NOT NULL UNIQUE,
    claimed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  try { await pool.query("ALTER TABLE nightmare_payment_orders MODIFY transaction_type ENUM('recharge','server','donation') NOT NULL"); }
  catch (err) { throw err; }
  await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_payment_events (
    transaction_id VARCHAR(100) PRIMARY KEY,
    order_id CHAR(36) NULL,
    amount_vnd BIGINT UNSIGNED NOT NULL,
    transfer_type VARCHAR(16) NULL,
    account_number VARCHAR(64) NULL,
    status VARCHAR(32) NOT NULL,
    received_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_nightmare_payment_event_order (order_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

async function ensureWalletSchema(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_wallet_accounts (
    username VARCHAR(16) NOT NULL PRIMARY KEY,
    balance_vnd BIGINT UNSIGNED NOT NULL DEFAULT 0,
    total_deposited_vnd BIGINT UNSIGNED NOT NULL DEFAULT 0,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_owner_revenue (
    id CHAR(36) PRIMARY KEY,
    username VARCHAR(16) NOT NULL,
    reference_id VARCHAR(80) NOT NULL UNIQUE,
    amount_vnd BIGINT UNSIGNED NOT NULL,
    points BIGINT UNSIGNED NOT NULL,
    recipient_bank VARCHAR(64) NULL,
    recipient_name VARCHAR(100) NULL,
    status ENUM('pending','recognized','refunded') NOT NULL DEFAULT 'pending',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_nightmare_owner_revenue_status (status, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_wallet_transactions (
    id CHAR(36) PRIMARY KEY,
    username VARCHAR(16) NOT NULL,
    transaction_type ENUM('deposit','exchange','refund') NOT NULL,
    amount_vnd BIGINT UNSIGNED NOT NULL,
    points BIGINT UNSIGNED NOT NULL DEFAULT 0,
    reference_id VARCHAR(80) NOT NULL UNIQUE,
    description VARCHAR(255) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_nightmare_wallet_user (username, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

function validSePayWebhook(req) {
  const secret = process.env.SEPAY_WEBHOOK_SECRET || '';
  const timestamp = req.get('X-SePay-Timestamp') || '';
  const signature = req.get('X-SePay-Signature') || '';
  if (!secret || !Buffer.isBuffer(req.rawBody) || !/^\d{10}$/.test(timestamp)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret)
    .update(timestamp + '.').update(req.rawBody).digest('hex');
  return timingSafeTextEqual(signature.toLowerCase(), expected.toLowerCase());
}

function extractPaymentCode(payload) {
  const text = [payload.code, payload.content, payload.description].filter(Boolean).join(' ').toUpperCase();
  return (text.match(/\bNTCYT[0-9A-F]{12}\b/) || [])[0] || null;
}

function registerPayments(app, pool, authenticateToken, executeMcCommand, requireAdminKey) {
  app.get('/api/payments/config', (req, res) => {
    const cfg = paymentConfig();
    res.json({
      status: 'success',
      enabled: cfg.enabled,
      rate: cfg.rate,
      donationBonus: cfg.donationBonus,
      firstTimeBonus: cfg.donationBonus,
      eventBonus: cfg.eventBonus,
      amounts: AMOUNTS
    });
  });

  app.get('/api/payments/first-bonus-status', authenticateToken, async (req, res) => {
    const username = String(req.user?.username || '');
    if (!USERNAME_RE.test(username)) return res.status(400).json({ status: 'error', eligible: false });
    try {
      await ensurePaymentSchema(pool);
      const [players] = await pool.execute(
        'SELECT minecraft_uuid FROM nightmare_player_sync WHERE LOWER(username)=LOWER(?) LIMIT 1',
        [username]
      );
      const [claims] = await pool.execute(
        'SELECT order_id FROM nightmare_server_bonus_claims WHERE LOWER(username)=LOWER(?) LIMIT 1',
        [username]
      );
      const [history] = await pool.execute(
        "SELECT id FROM nightmare_payment_orders WHERE LOWER(username)=LOWER(?) AND transaction_type IN ('server','donation') AND status IN ('paid','fulfilled') LIMIT 1",
        [username]
      );
      const [pending] = await pool.execute(
        "SELECT id FROM nightmare_payment_orders WHERE LOWER(username)=LOWER(?) AND transaction_type='donation' AND status='pending' AND expires_at>NOW() LIMIT 1",
        [username]
      );
      const eligible = Boolean(players.length && !claims.length && !history.length && !pending.length);
      return res.json({ status: 'success', eligible, reason: !players.length ? 'Chưa vào server' : claims.length || history.length ? 'Đã sử dụng bonus hoặc đã nạp server trước đây' : pending.length ? 'Đang có đơn bonus chờ thanh toán' : null });
    } catch (err) {
      console.error('First-time bonus status failed:', err.code || 'DB_ERROR');
      return res.status(503).json({ status: 'error', eligible: false, message: 'Không kiểm tra được điều kiện bonus.' });
    }
  });

  app.post('/api/payments/orders', authenticateToken, async (req, res) => {
    const username = String(req.user?.username || '');
    const amount = Number(req.body?.amount);
    const type = String(req.body?.type || '').toLowerCase();
    const cfg = paymentConfig();
    if (!cfg.enabled) return res.status(503).json({ status: 'error', message: 'Thanh toán ngân hàng chưa được cấu hình đầy đủ.' });
    if (!USERNAME_RE.test(username) || !AMOUNTS.includes(amount) || !['recharge', 'server', 'donation'].includes(type)) {
      return res.status(400).json({ status: 'error', message: 'Loại giao dịch, số tiền hoặc tài khoản không hợp lệ.' });
    }

    const basePoints = Math.floor((amount / 1000) * cfg.rate);
    let bonusPercent = type === 'recharge' ? 0 : cfg.eventBonus;
    const id = crypto.randomUUID();
    const paymentCode = 'NTCYT' + crypto.randomBytes(6).toString('hex').toUpperCase();
    let conn;
    try {
      if (type === 'donation') {
        conn = await pool.getConnection();
        await conn.beginTransaction();
        const [players] = await conn.execute(
          'SELECT minecraft_uuid FROM nightmare_player_sync WHERE LOWER(username)=LOWER(?) ORDER BY synced_at DESC LIMIT 1 FOR UPDATE',
          [username]
        );
        if (!players.length) {
          await conn.rollback();
          return res.status(409).json({ status: 'error', message: 'Bạn cần vào server Minecraft ít nhất một lần để mở bonus người mới.' });
        }
        const [claimed] = await conn.execute(
          'SELECT order_id FROM nightmare_server_bonus_claims WHERE LOWER(username)=LOWER(?) LIMIT 1',
          [username]
        );
        const [history] = await conn.execute(
          "SELECT id FROM nightmare_payment_orders WHERE LOWER(username)=LOWER(?) AND transaction_type IN ('server','donation') AND status IN ('paid','fulfilled') LIMIT 1",
          [username]
        );
        const [pending] = await conn.execute(
          "SELECT id FROM nightmare_payment_orders WHERE LOWER(username)=LOWER(?) AND transaction_type='donation' AND status='pending' AND expires_at>NOW() LIMIT 1",
          [username]
        );
        if (claimed.length || history.length || pending.length) {
          await conn.rollback();
          return res.status(409).json({ status: 'error', message: claimed.length || history.length ? 'Bonus người mới chỉ áp dụng cho lần nạp server đầu tiên.' : 'Bạn đang có đơn bonus người mới chưa thanh toán.' });
        }
        bonusPercent += cfg.donationBonus;
      }
      const bonusPoints = Math.floor(basePoints * bonusPercent / 100);
      const totalPoints = basePoints + bonusPoints;
      await (conn || pool).execute(`INSERT INTO nightmare_payment_orders
        (id,payment_code,username,transaction_type,amount_vnd,base_points,bonus_percent,bonus_points,total_points,expires_at)
        VALUES (?,?,?,?,?,?,?,?,?,DATE_ADD(NOW(), INTERVAL 30 MINUTE))`,
        [id, paymentCode, username, type, amount, basePoints, bonusPercent, bonusPoints, totalPoints]);
      if (conn) await conn.commit();

      const qr = new URL(`https://img.vietqr.io/image/${encodeURIComponent(process.env.BANK_BIN)}-${encodeURIComponent(process.env.BANK_ACCOUNT)}-compact2.png`);
      qr.searchParams.set('amount', String(amount));
      qr.searchParams.set('addInfo', paymentCode);
      qr.searchParams.set('accountName', process.env.BANK_ACCOUNT_NAME);
      return res.status(201).json({
        status: 'success',
        order: {
          id, paymentCode, type, amount, basePoints, bonusPercent, bonusPoints, totalPoints,
          expiresInMinutes: 30,
          transferContent: paymentCode,
          qrUrl: qr.toString(),
          bank: { bin: process.env.BANK_BIN, account: process.env.BANK_ACCOUNT, accountName: process.env.BANK_ACCOUNT_NAME },
          status: 'pending'
        }
      });
    } catch (err) {
      if (conn) await conn.rollback();
      console.error('Payment order create failed:', err.code || 'DB_ERROR');
      return res.status(503).json({ status: 'error', message: 'Không tạo được đơn thanh toán. Vui lòng thử lại.' });
    } finally { if (conn) conn.release(); }
  });

  app.get('/api/payments/orders/:id', authenticateToken, async (req, res) => {
    try {
      await pool.execute("UPDATE nightmare_payment_orders SET status='expired' WHERE id=? AND LOWER(username)=LOWER(?) AND status='pending' AND expires_at<=NOW()", [req.params.id, req.user.username]);
      const [rows] = await pool.execute(`SELECT o.id,o.payment_code,o.transaction_type,o.amount_vnd,o.base_points,
        o.bonus_percent,o.bonus_points,o.total_points,o.status,o.created_at,o.expires_at,o.paid_at,o.fulfilled_at,
        c.status AS command_status,c.result_message
        FROM nightmare_payment_orders o
        LEFT JOIN nightmare_game_commands c ON c.id=o.id
        WHERE o.id=? AND LOWER(o.username)=LOWER(?) LIMIT 1`, [req.params.id, req.user.username]);
      if (!rows.length) return res.status(404).json({ status: 'error', message: 'Không tìm thấy đơn thanh toán.' });
      const o = rows[0];
      let status = o.status;
      if (o.command_status === 'completed') status = 'fulfilled';
      else if (o.command_status === 'failed') status = 'needs_review';
      return res.json({ status: 'success', order: {
        id: o.id, paymentCode: o.payment_code, type: o.transaction_type,
        amount: Number(o.amount_vnd), basePoints: Number(o.base_points),
        bonusPercent: Number(o.bonus_percent), bonusPoints: Number(o.bonus_points),
        totalPoints: Number(o.total_points), status,
        message: o.result_message || null, createdAt: o.created_at,
        expiresAt: o.expires_at, paidAt: o.paid_at, fulfilledAt: o.fulfilled_at
      }});
    } catch (err) {
      console.error('Payment order status failed:', err.code || 'DB_ERROR');
      return res.status(503).json({ status: 'error', message: 'Không đọc được trạng thái đơn.' });
    }
  });

  app.get('/api/wallet', authenticateToken, async (req, res) => {
    try {
      await ensureWalletSchema(pool);
      const [rows] = await pool.execute(
        'SELECT balance_vnd AS balance, total_deposited_vnd AS totalDeposited FROM nightmare_wallet_accounts WHERE LOWER(username)=LOWER(?) LIMIT 1',
        [req.user.username]
      );
      const [transactions] = await pool.execute(
        'SELECT transaction_type AS type, amount_vnd AS amount, points, description, created_at AS date FROM nightmare_wallet_transactions WHERE LOWER(username)=LOWER(?) ORDER BY created_at DESC LIMIT 30',
        [req.user.username]
      );
      const account = rows[0] || { balance: 0, totalDeposited: 0 };
      return res.json({ status: 'success', wallet: {
        balance: Number(account.balance), totalDeposited: Number(account.totalDeposited),
        transactions: transactions.map(t => ({...t, amount:Number(t.amount), points:Number(t.points)}))
      }});
    } catch (err) {
      console.error('Wallet read failed:', err.code || 'DB_ERROR');
      return res.status(503).json({ status: 'error', message: 'Không đọc được số dư ví.' });
    }
  });

  // Exchange wallet VND into Minecraft points. Funds already reached the configured owner bank account during deposit.
  app.post('/api/wallet/exchange', authenticateToken, async (req, res) => {
    const username = String(req.user?.username || '');
    const amount = Number(req.body?.amountVnd);
    const cfg = paymentConfig();
    if (!USERNAME_RE.test(username) || !Number.isSafeInteger(amount) || amount < 1000 || amount % 1000 !== 0) {
      return res.status(400).json({ status: 'error', message: 'Số tiền đổi phải từ 1.000đ và là bội số của 1.000đ.' });
    }
    const points = Math.floor(amount / 1000 * cfg.rate);
    // NightmareLink processes website wallet exchanges with a strict 1,000,000-point
    // per-command ceiling. Reject oversized exchanges before locking or debiting funds.
    if (!Number.isSafeInteger(points) || points < 1) {
      return res.status(400).json({ status: 'error', message: 'Số xu quy đổi không hợp lệ.' });
    }
    if (points > 1_000_000) {
      return res.status(400).json({ status: 'error', message: 'Mỗi lần đổi tối đa 1.000.000 xu. Hãy chia thành nhiều giao dịch nhỏ.' });
    }
    let conn;
    try {
      await ensureWalletSchema(pool);
      const [players] = await pool.execute(
        'SELECT minecraft_uuid FROM nightmare_player_sync WHERE LOWER(username)=LOWER(?) ORDER BY synced_at DESC LIMIT 1',
        [username]
      );
      if (!players.length) return res.status(409).json({ status: 'error', message: 'Hãy vào server Minecraft để đồng bộ tài khoản trước khi đổi xu.' });
      conn = await pool.getConnection();
      await conn.beginTransaction();
      const [accounts] = await conn.execute(
        'SELECT balance_vnd FROM nightmare_wallet_accounts WHERE LOWER(username)=LOWER(?) FOR UPDATE',
        [username]
      );
      const balance = accounts.length ? Number(accounts[0].balance_vnd) : 0;
      if (balance < amount) {
        await conn.rollback();
        return res.status(400).json({ status: 'error', message: 'Số dư ví không đủ.' });
      }
      const id = crypto.randomUUID();
      const reference = 'exchange:' + id;
      await conn.execute(
        'UPDATE nightmare_wallet_accounts SET balance_vnd=balance_vnd-? WHERE LOWER(username)=LOWER(?) AND balance_vnd>=?',
        [amount, username, amount]
      );
      await conn.execute(
        "INSERT INTO nightmare_wallet_transactions (id,username,transaction_type,amount_vnd,points,reference_id,description) VALUES (?,?,'exchange',?,?,?,'Đổi số dư ví thành xu Minecraft')",
        [crypto.randomUUID(), username, amount, points, reference]
      );
      await conn.execute(
        "INSERT INTO nightmare_game_commands (id,username,command_type,amount,status,result_message) VALUES (?,?,'points',?,'approved','Đổi xu từ ví website')",
        [id, username, points]
      );
      await conn.execute(
        'INSERT INTO nightmare_owner_revenue (id,username,reference_id,amount_vnd,points,recipient_bank,recipient_name,status) VALUES (?,?,?,?,?,?,?,\'pending\')',
        [crypto.randomUUID(), username, reference, amount, points, process.env.BANK_ACCOUNT || null, process.env.BANK_ACCOUNT_NAME || null]
      );
      await conn.commit();
      return res.status(201).json({ status: 'success', exchange: { id, amountVnd: amount, points, status: 'processing', ownerRevenueStatus: 'pending' } });
    } catch (err) {
      if (conn) await conn.rollback();
      console.error('Wallet exchange failed:', err.code || 'DB_ERROR');
      return res.status(503).json({ status: 'error', message: 'Không thể đổi xu lúc này. Số dư ví chưa bị trừ nếu giao dịch thất bại.' });
    } finally {
      if (conn) conn.release();
    }
  });

  // Owner-only accounting view. The admin key must never be exposed in website JavaScript.
  if (requireAdminKey) app.get('/internal/wallet/revenue', requireAdminKey, async (req, res) => {
    try {
      const [totals] = await pool.query(`SELECT
        COALESCE(SUM(CASE WHEN status='recognized' THEN amount_vnd ELSE 0 END),0) AS recognizedVnd,
        COALESCE(SUM(CASE WHEN status='pending' THEN amount_vnd ELSE 0 END),0) AS pendingVnd,
        COALESCE(SUM(CASE WHEN status='refunded' THEN amount_vnd ELSE 0 END),0) AS refundedVnd,
        COUNT(*) AS exchangeCount
        FROM nightmare_owner_revenue`);
      const [rows] = await pool.query(`SELECT username,amount_vnd AS amountVnd,points,status,recipient_bank AS recipientBank,
        recipient_name AS recipientName,created_at AS createdAt,reference_id AS referenceId
        FROM nightmare_owner_revenue ORDER BY created_at DESC LIMIT 100`);
      const t = totals[0] || {};
      return res.json({ status: 'success', owner: { bank: process.env.BANK_ACCOUNT || null, accountName: process.env.BANK_ACCOUNT_NAME || null },
        totals: { recognizedVnd: Number(t.recognizedVnd || 0), pendingVnd: Number(t.pendingVnd || 0), refundedVnd: Number(t.refundedVnd || 0), exchangeCount: Number(t.exchangeCount || 0) }, transactions: rows.map(x => ({...x, amountVnd:Number(x.amountVnd), points:Number(x.points)})) });
    } catch (err) {
      console.error('Owner revenue read failed:', err.code || 'DB_ERROR');
      return res.status(503).json({ status: 'error', message: 'Không đọc được sổ doanh thu.' });
    }
  });

  app.post('/webhooks/sepay', async (req, res) => {
    if (!validSePayWebhook(req)) return res.status(401).json({ status: 'error', message: 'Invalid webhook signature.' });
    let payload;
    try {
      const contentType = String(req.get('content-type') || '').toLowerCase();
      const raw = req.rawBody.toString('utf8');
      if (contentType.includes('application/json') || !contentType) {
        payload = JSON.parse(raw);
      } else if (contentType.includes('application/x-www-form-urlencoded')) {
        payload = Object.fromEntries(new URLSearchParams(raw).entries());
      } else {
        return res.status(415).json({ status: 'error', message: 'Unsupported webhook content type.' });
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('INVALID_PAYLOAD');
    } catch {
      return res.status(400).json({ status: 'error', message: 'Invalid webhook payload.' });
    }

    const transactionId = String(payload.id ?? '');
    const amount = Number(payload.transferAmount);
    const transferType = String(payload.transferType || '').toLowerCase();
    const accountNumber = String(payload.accountNumber || '');
    const expectedAccount = String(process.env.SEPAY_ACCOUNT_NUMBER || '');
    const paymentCode = extractPaymentCode(payload);
    if (!transactionId || transactionId.length > 100 || !Number.isSafeInteger(amount) || amount <= 0) {
      return res.status(400).json({ status: 'error', message: 'Invalid transaction.' });
    }

    let conn;
    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();
      const [eventResult] = await conn.execute(`INSERT IGNORE INTO nightmare_payment_events
        (transaction_id,amount_vnd,transfer_type,account_number,status) VALUES (?,?,?,?, 'received')`,
        [transactionId, amount, transferType, accountNumber || null]);
      if (!eventResult.affectedRows) {
        await conn.commit();
        return res.status(200).json({ success: true, status: 'success', duplicate: true });
      }

      if (transferType !== 'in' || !expectedAccount || accountNumber !== expectedAccount || !paymentCode) {
        await conn.execute("UPDATE nightmare_payment_events SET status='ignored' WHERE transaction_id=?", [transactionId]);
        await conn.commit();
        return res.status(200).json({ success: true, status: 'success', matched: false });
      }

      const [orders] = await conn.execute(`SELECT id,username,transaction_type,amount_vnd,total_points,status,(expires_at > NOW()) AS not_expired
        FROM nightmare_payment_orders WHERE payment_code=? FOR UPDATE`, [paymentCode]);
      if (!orders.length) {
        await conn.execute("UPDATE nightmare_payment_events SET status='unmatched' WHERE transaction_id=?", [transactionId]);
        await conn.commit();
        return res.status(200).json({ success: true, status: 'success', matched: false });
      }
      const order = orders[0];
      if (Number(order.amount_vnd) !== amount) {
        await conn.execute("UPDATE nightmare_payment_events SET status='amount_mismatch',order_id=? WHERE transaction_id=?", [order.id, transactionId]);
        await conn.commit();
        return res.status(200).json({ success: true, status: 'success', matched: false, reason: 'amount_mismatch' });
      }
      if (order.status !== 'pending' || Number(order.not_expired) !== 1) {
        // A real incoming transfer for an expired/already-closed order must never
        // disappear as an ignored event. Freeze it for staff reconciliation.
        if (order.status === 'pending' || order.status === 'expired') {
          // The status-poll endpoint may have marked an order expired before
          // SePay delivered its webhook. A matched real transfer must reopen it
          // for staff reconciliation rather than leave it unapprovable.
          await conn.execute(
            "UPDATE nightmare_payment_orders SET status='needs_review' WHERE id=? AND status IN ('pending','expired')",
            [order.id]
          );
        }
        await conn.execute(
          "UPDATE nightmare_payment_events SET status='late_payment_review',order_id=? WHERE transaction_id=?",
          [order.id, transactionId]
        );
        await conn.commit();
        return res.status(200).json({
          success: true, status: 'success', matched: false, needsReview: true,
          reason: 'order_expired_or_closed'
        });
      }

      const [paid] = await conn.execute(`UPDATE nightmare_payment_orders SET status='paid',paid_at=NOW()
        WHERE id=? AND status='pending' AND amount_vnd=?`, [order.id, amount]);
      if (paid.affectedRows) {
        if (order.transaction_type === 'recharge') {
          await conn.execute(`INSERT INTO nightmare_wallet_accounts (username,balance_vnd,total_deposited_vnd)
            VALUES (?,?,?) ON DUPLICATE KEY UPDATE
            balance_vnd=nightmare_wallet_accounts.balance_vnd+VALUES(balance_vnd),
            total_deposited_vnd=nightmare_wallet_accounts.total_deposited_vnd+VALUES(total_deposited_vnd)`,
            [order.username, amount, amount]);
          await conn.execute(`INSERT INTO nightmare_wallet_transactions
            (id,username,transaction_type,amount_vnd,points,reference_id,description)
            VALUES (?,?, 'deposit', ?, 0, ?, 'Nạp tiền qua SePay')`,
            [crypto.randomUUID(), order.username, amount, 'deposit:'+order.id]);
          await conn.execute("UPDATE nightmare_payment_orders SET status='fulfilled' WHERE id=?", [order.id]);
        } else {
          if (order.transaction_type === 'donation') {
            await conn.execute('INSERT INTO nightmare_server_bonus_claims (username,order_id) VALUES (?,?)', [order.username, order.id]);
          }
          await conn.execute(`INSERT INTO nightmare_game_commands
            (id,username,command_type,amount,status,result_message)
            VALUES (?,?,'points',?,'approved','Ủng hộ qua SePay đã xác minh.')`,
            [order.id, order.username, Number(order.total_points)]);
        }
        await conn.execute("UPDATE nightmare_payment_events SET status='paid',order_id=? WHERE transaction_id=?", [order.id, transactionId]);
      }
      await conn.commit();
      return res.status(200).json({ success: true, status: 'success', matched: Boolean(paid.affectedRows) });
    } catch (err) {
      if (conn) await conn.rollback();
      console.error('SePay webhook processing failed:', err.code || 'DB_ERROR');
      return res.status(500).json({ status: 'error', message: 'Webhook processing failed.' });
    } finally {
      if (conn) conn.release();
    }
  });

  return Promise.all([ensurePaymentSchema(pool), ensureWalletSchema(pool)]);
}

module.exports = { registerPayments, ensurePaymentSchema, validSePayWebhook, extractPaymentCode };
