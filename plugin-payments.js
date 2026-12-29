'use strict';

const crypto = require('crypto');

const AMOUNTS = [10000, 20000, 50000, 100000, 200000, 500000, 1000000];
const USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;

function registerPluginPayments(app, pool, requirePluginKey) {
  if (typeof requirePluginKey !== 'function') {
    throw new Error('Plugin payment bridge requires plugin authentication.');
  }

  // Minecraft plugin -> shared NIGHTMARE payment system.
  // destination=wallet credits the website wallet; destination=points queues a
  // Minecraft points command after SePay confirms the exact bank transfer.
  app.post('/internal/plugin/payments/orders', requirePluginKey, async (req, res) => {
    const username = String(req.body?.username || '').trim();
    const amount = Number(req.body?.amount);
    const destination = String(req.body?.destination || '').toLowerCase();
    if (!USERNAME_RE.test(username) || !AMOUNTS.includes(amount) ||
        !['wallet', 'points'].includes(destination)) {
      console.warn('[Plugin payments] Order rejected:', JSON.stringify({
        reason: 'INVALID_INPUT', usernameValid: USERNAME_RE.test(username),
        amountAllowed: AMOUNTS.includes(amount), destinationValid: ['wallet', 'points'].includes(destination)
      }));
      return res.status(400).json({ status: 'error', message: 'Invalid username, amount, or destination.' });
    }

    const rate = Number.parseInt(process.env.POINTS_PER_1000_VND || '10', 10);
    const eventBonus = Number.parseInt(process.env.PAYMENT_EVENT_BONUS_PERCENT || '0', 10);
    const bankReady = Boolean(process.env.BANK_BIN && process.env.BANK_ACCOUNT &&
      process.env.BANK_ACCOUNT_NAME && process.env.SEPAY_WEBHOOK_SECRET &&
      process.env.SEPAY_ACCOUNT_NUMBER);
    if (!bankReady || !Number.isSafeInteger(rate) || rate < 1 ||
        !Number.isSafeInteger(eventBonus) || eventBonus < 0 || eventBonus > 200) {
      console.error('[Plugin payments] Order rejected:', JSON.stringify({
        reason: 'PAYMENT_CONFIG_INVALID', bankReady,
        pointsRateValid: Number.isSafeInteger(rate) && rate >= 1,
        eventBonusValid: Number.isSafeInteger(eventBonus) && eventBonus >= 0 && eventBonus <= 200
      }));
      return res.status(503).json({ status: 'error', message: 'Bank payment is not fully configured.' });
    }

    let conn;
    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();
      // Lock the player's sync row so simultaneous requests cannot create
      // multiple active payment orders for the same Minecraft account.
      const [players] = await conn.execute(
        'SELECT minecraft_uuid FROM nightmare_player_sync WHERE LOWER(username)=LOWER(?) ORDER BY synced_at DESC LIMIT 1 FOR UPDATE',
        [username]
      );
      if (!players.length) {
        await conn.rollback();
        console.warn('[Plugin payments] Order rejected:', JSON.stringify({ reason: 'PLAYER_NOT_SYNCED', username }));
        return res.status(409).json({ status: 'error', message: 'Player has not synchronized with the Minecraft server yet.' });
      }
      const [pending] = await conn.execute(
        "SELECT id FROM nightmare_payment_orders WHERE LOWER(username)=LOWER(?) AND status='pending' AND expires_at>NOW() LIMIT 1",
        [username]
      );
      if (pending.length) {
        await conn.rollback();
        console.warn('[Plugin payments] Order rejected:', JSON.stringify({ reason: 'PENDING_ORDER_EXISTS', username }));
        return res.status(409).json({ status: 'error', message: 'You already have a pending payment order.', pendingOrderId: pending[0].id });
      }

      // The first direct-Point deposit gets the existing one-time 5% bonus.
      // Later direct-Point deposits remain available as regular 'server' orders.
      const basePoints = Math.floor((amount / 1000) * rate);
      let type = destination === 'wallet' ? 'recharge' : 'server';
      let bonusPercent = destination === 'points' ? eventBonus : 0;
      if (destination === 'points') {
        const [claims] = await conn.execute(
          'SELECT order_id FROM nightmare_server_bonus_claims WHERE LOWER(username)=LOWER(?) LIMIT 1',
          [username]
        );
        const [history] = await conn.execute(
          "SELECT id FROM nightmare_payment_orders WHERE LOWER(username)=LOWER(?) AND transaction_type IN ('server','donation') AND status IN ('paid','fulfilled') LIMIT 1",
          [username]
        );
        if (!claims.length && !history.length) {
          type = 'donation';
          bonusPercent += 5;
        }
      }

      const bonusPoints = Math.floor(basePoints * bonusPercent / 100);
      const totalPoints = basePoints + bonusPoints;
      const id = crypto.randomUUID();
      const paymentCode = 'NTCYT' + crypto.randomBytes(6).toString('hex').toUpperCase();

      await conn.execute(`INSERT INTO nightmare_payment_orders
        (id,payment_code,username,transaction_type,amount_vnd,base_points,bonus_percent,bonus_points,total_points,expires_at)
        VALUES (?,?,?,?,?,?,?,?,?,DATE_ADD(NOW(), INTERVAL 30 MINUTE))`,
        [id, paymentCode, username, type, amount, basePoints, bonusPercent, bonusPoints, totalPoints]);

      await conn.commit();
      const qr = new URL(`https://img.vietqr.io/image/${encodeURIComponent(process.env.BANK_BIN)}-${encodeURIComponent(process.env.BANK_ACCOUNT)}-compact2.png`);
      qr.searchParams.set('amount', String(amount));
      qr.searchParams.set('addInfo', paymentCode);
      qr.searchParams.set('accountName', process.env.BANK_ACCOUNT_NAME);

      return res.status(201).json({
        status: 'success',
        order: {
          id, username, destination, type, amount, basePoints, bonusPercent,
          bonusPoints, totalPoints, paymentCode, transferContent: paymentCode,
          qrUrl: qr.toString(), expiresInMinutes: 30, status: 'pending',
          bank: {
            bin: process.env.BANK_BIN,
            account: process.env.BANK_ACCOUNT,
            accountName: process.env.BANK_ACCOUNT_NAME
          }
        }
      });
    } catch (err) {
      if (conn) await conn.rollback().catch(() => {});
      console.error('[Plugin payments] Order creation failed:', JSON.stringify({
        reason: 'DATABASE_OR_INSERT_FAILURE', code: err.code || 'DB_ERROR',
        errno: err.errno || null, sqlState: err.sqlState || null
      }));
      return res.status(503).json({ status: 'error', message: 'Could not create payment order.' });
    } finally {
      if (conn) conn.release();
    }
  });

  app.get('/internal/plugin/payments/orders/:id', requirePluginKey, async (req, res) => {
    const id = String(req.params.id || '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      return res.status(400).json({ status: 'error', message: 'Invalid order id.' });
    }
    try {
      await pool.execute(
        "UPDATE nightmare_payment_orders SET status='expired' WHERE id=? AND status='pending' AND expires_at<=NOW()",
        [id]
      );
      const [rows] = await pool.execute(`SELECT o.id,o.username,o.transaction_type,o.amount_vnd,o.total_points,
        o.payment_code,o.status,o.created_at,o.expires_at,o.paid_at,o.fulfilled_at,
        c.status AS command_status,c.result_message
        FROM nightmare_payment_orders o
        LEFT JOIN nightmare_game_commands c ON c.id=o.id
        WHERE o.id=? LIMIT 1`, [id]);
      if (!rows.length) return res.status(404).json({ status: 'error', message: 'Payment order not found.' });
      const o = rows[0];
      let status = o.status;
      if (o.transaction_type !== 'recharge' && o.command_status === 'completed') status = 'fulfilled';
      else if (o.transaction_type !== 'recharge' && o.command_status === 'failed') status = 'needs_review';
      return res.json({
        status: 'success',
        order: {
          id: o.id, username: o.username, type: o.transaction_type,
          amount: Number(o.amount_vnd), points: Number(o.total_points),
          paymentCode: o.payment_code, status,
          commandStatus: o.command_status || null,
          message: o.result_message || null,
          createdAt: o.created_at, expiresAt: o.expires_at,
          paidAt: o.paid_at, fulfilledAt: o.fulfilled_at
        }
      });
    } catch (err) {
      console.error('[Plugin payments] Order status failed:', err.code || 'DB_ERROR');
      return res.status(503).json({ status: 'error', message: 'Could not read payment order.' });
    }
  });
}

module.exports = { registerPluginPayments };
