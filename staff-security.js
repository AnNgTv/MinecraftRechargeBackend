'use strict';

const crypto = require('crypto');

function validName(value) {
  return /^[A-Za-z0-9_]{3,16}$/.test(String(value || '').trim());
}

function registerStaffSecurity(app, pool, authenticateToken, requireWebsiteOwner, requirePluginKey, requireDiscordKey) {
  let schemaPromise;
  async function ensureSchema() {
    if (!schemaPromise) schemaPromise = (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_protected_staff (
        username VARCHAR(16) NOT NULL PRIMARY KEY,
        username_lower VARCHAR(16) NOT NULL UNIQUE,
        added_by VARCHAR(64) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_staff_security_events (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        username VARCHAR(16) NOT NULL,
        event_type VARCHAR(40) NOT NULL,
        details VARCHAR(200) NULL,
        source VARCHAR(24) NOT NULL DEFAULT 'minecraft',
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        notified_at TIMESTAMP NULL,
        INDEX idx_staff_security_pending (notified_at, created_at),
        INDEX idx_staff_security_user (username, created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      // Seed the initial protected names once. Owner can later manage them in the dashboard.
      for (const username of ['seoni', 'DuongZX']) {
        await pool.execute(
          'INSERT IGNORE INTO nightmare_protected_staff (username,username_lower,added_by) VALUES (?,?,?)',
          [username, username.toLowerCase(), 'system-seed']
        );
      }
    })().catch(error => { schemaPromise = null; throw error; });
    return schemaPromise;
  }

  const owner = [authenticateToken, requireWebsiteOwner];
  app.get('/api/admin/protected-staff', ...owner, async (req, res) => {
    try {
      await ensureSchema();
      const [staff] = await pool.query('SELECT username,added_by AS addedBy,created_at AS createdAt FROM nightmare_protected_staff ORDER BY username_lower');
      const [events] = await pool.query('SELECT id,username,event_type AS eventType,details,source,created_at AS createdAt,notified_at AS notifiedAt FROM nightmare_staff_security_events ORDER BY id DESC LIMIT 100');
      return res.json({status:'success',staff,events});
    } catch (error) {
      console.error('[StaffSecurity] Admin read failed:', error.code || 'DB_ERROR');
      return res.status(503).json({status:'error',message:'Không tải được danh sách bảo vệ QTV.'});
    }
  });

  app.post('/api/admin/protected-staff', ...owner, async (req, res) => {
    const username = String(req.body?.username || '').trim();
    if (!validName(username)) return res.status(400).json({status:'error',message:'Tên Minecraft phải dài 3–16 ký tự, chỉ gồm chữ, số và dấu gạch dưới.'});
    try {
      await ensureSchema();
      await pool.execute('INSERT INTO nightmare_protected_staff (username,username_lower,added_by) VALUES (?,?,?)',
        [username, username.toLowerCase(), String(req.user.username).slice(0,64)]);
      return res.status(201).json({status:'success',message:'Đã thêm tên QTV vào danh sách bảo vệ.',username});
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({status:'error',message:'Tên này đã nằm trong danh sách bảo vệ.'});
      console.error('[StaffSecurity] Add failed:', error.code || 'DB_ERROR');
      return res.status(503).json({status:'error',message:'Không thể thêm tên QTV.'});
    }
  });

  app.delete('/api/admin/protected-staff/:username', ...owner, async (req, res) => {
    const username = String(req.params.username || '').trim();
    if (!validName(username)) return res.status(400).json({status:'error',message:'Tên Minecraft không hợp lệ.'});
    try {
      await ensureSchema();
      const [result] = await pool.execute('DELETE FROM nightmare_protected_staff WHERE username_lower=?', [username.toLowerCase()]);
      if (!result.affectedRows) return res.status(404).json({status:'error',message:'Không tìm thấy tên trong danh sách.'});
      return res.json({status:'success',message:'Đã gỡ tên khỏi danh sách bảo vệ.'});
    } catch (error) {
      console.error('[StaffSecurity] Remove failed:', error.code || 'DB_ERROR');
      return res.status(503).json({status:'error',message:'Không thể gỡ tên QTV.'});
    }
  });

  // Minecraft plugin: obtain the current authoritative list, not a stale local copy.
  app.get('/internal/plugin/protected-staff', requirePluginKey, async (req, res) => {
    try {
      await ensureSchema();
      const [rows] = await pool.query('SELECT username FROM nightmare_protected_staff ORDER BY username_lower');
      return res.json({status:'success',names:rows.map(row => row.username)});
    } catch (error) {
      console.error('[StaffSecurity] Plugin list failed:', error.code || 'DB_ERROR');
      return res.status(503).json({status:'error',message:'Protected staff list unavailable.'});
    }
  });

  app.post('/internal/plugin/security-events', requirePluginKey, async (req, res) => {
    const username = String(req.body?.username || '').trim();
    const eventType = String(req.body?.eventType || '').trim().slice(0,40);
    const details = String(req.body?.details || '').replace(/[\r\n\t]/g,' ').slice(0,200);
    const allowed = new Set(['unregistered_attempt','failed_authentication','blocked_command','premium_verification_error','premium_auth_unavailable','premium_status_unknown','premium_verification_failed']);
    if (!validName(username) || !allowed.has(eventType)) return res.status(400).json({status:'error',message:'Invalid security event.'});
    try {
      await ensureSchema();
      await pool.execute('INSERT INTO nightmare_staff_security_events (username,event_type,details,source) VALUES (?,?,?,?)',
        [username,eventType,details,'minecraft']);
      return res.status(201).json({status:'success'});
    } catch (error) {
      console.error('[StaffSecurity] Event write failed:', error.code || 'DB_ERROR');
      return res.status(503).json({status:'error',message:'Could not record security event.'});
    }
  });

  app.get('/internal/discord/security-events', requireDiscordKey, async (req, res) => {
    try {
      await ensureSchema();
      const [events] = await pool.query('SELECT id,username,event_type AS eventType,details,source,created_at AS createdAt FROM nightmare_staff_security_events WHERE notified_at IS NULL ORDER BY id ASC LIMIT 25');
      return res.json({status:'success',events});
    } catch (error) {
      console.error('[StaffSecurity] Discord poll failed:', error.code || 'DB_ERROR');
      return res.status(503).json({status:'error',message:'Security event queue unavailable.'});
    }
  });

  app.post('/internal/discord/security-events/:id/notified', requireDiscordKey, async (req, res) => {
    const id = Number.parseInt(req.params.id,10);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({status:'error',message:'Invalid event id.'});
    try {
      await ensureSchema();
      await pool.execute('UPDATE nightmare_staff_security_events SET notified_at=NOW() WHERE id=? AND notified_at IS NULL',[id]);
      return res.json({status:'success'});
    } catch (error) {
      console.error('[StaffSecurity] Mark notification failed:', error.code || 'DB_ERROR');
      return res.status(503).json({status:'error',message:'Could not mark event.'});
    }
  });
}

module.exports = { registerStaffSecurity };
