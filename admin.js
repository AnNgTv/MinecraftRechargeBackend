'use strict';
const axios = require('axios');
function pageParams(req) {
  const page = Math.max(1, Math.min(100000, Number.parseInt(req.query.page, 10) || 1));
  const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 25));
  return { page, limit, offset: (page - 1) * limit };
}
function searchTerm(req) { return String(req.query.q || '').trim().slice(0, 32); }
function registerAdmin(app, pool, authenticateToken, requireWebsiteOwner, ensureCardRechargeSchema) {
  const guard = [authenticateToken, requireWebsiteOwner];


  // Owner links a member's Minecraft account to a verified Discord user ID.
  app.post('/api/admin/discord-links', ...guard, async (req,res) => {
    const minecraftUsername=String(req.body?.minecraftUsername||'').trim();
    const discordUserId=String(req.body?.discordUserId||'').trim();
    if(!/^[A-Za-z0-9_]{3,16}$/.test(minecraftUsername)||!/^\\d{17,20}$/.test(discordUserId))
      return res.status(400).json({status:'error',message:'Tên Minecraft hoặc Discord ID không hợp lệ.'});
    const botToken=String(process.env.DISCORD_BOT_TOKEN||process.env.NIGHTMARE_TOKEN||'').trim();
    if(!botToken)return res.status(503).json({status:'error',message:'Bot Discord chưa được cấu hình để xác minh tài khoản.'});
    try{
      const [[member]]=await pool.execute('SELECT username FROM authme WHERE LOWER(username)=LOWER(?) LIMIT 1',[minecraftUsername]);
      if(!member)return res.status(404).json({status:'error',message:'Không tìm thấy tài khoản Minecraft này.'});
      const discordResponse=await axios.get('https://discord.com/api/v10/users/'+discordUserId,{
        headers:{Authorization:'Bot '+botToken},timeout:10000
      });
      const discordUser=discordResponse.data||{};
      if(String(discordUser.id)!==discordUserId||typeof discordUser.username!=='string')
        return res.status(400).json({status:'error',message:'Không xác minh được tài khoản Discord.'});
      const [conflicts]=await pool.execute(
        'SELECT minecraft_username,discord_user_id FROM nightmare_discord_links WHERE LOWER(minecraft_username)=LOWER(?) OR discord_user_id=?',
        [member.username,discordUserId]
      );
      if(conflicts.some(row=>String(row.minecraft_username).toLowerCase()!==String(member.username).toLowerCase()||String(row.discord_user_id)!==discordUserId))
        return res.status(409).json({status:'error',message:'Minecraft hoặc Discord này đã được liên kết với tài khoản khác. Hãy gỡ liên kết cũ trước.'});
      await pool.execute(`INSERT INTO nightmare_discord_links(minecraft_username,discord_user_id,discord_username,discord_global_name)
        VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE discord_username=VALUES(discord_username),discord_global_name=VALUES(discord_global_name),linked_at=CURRENT_TIMESTAMP`,
        [member.username,discordUserId,discordUser.username.slice(0,64),typeof discordUser.global_name==='string'?discordUser.global_name.slice(0,64):null]);
      return res.json({status:'success',message:'Đã liên kết '+member.username+' với Discord '+discordUser.username+'.',
        link:{minecraftUsername:member.username,discordUserId,discordUsername:discordUser.username,discordGlobalName:discordUser.global_name||null}});
    }catch(err){
      console.error('[Admin] Discord link failed:',err.response?.status||err.code||'DISCORD_ERROR');
      if(err.response?.status===404)return res.status(404).json({status:'error',message:'Không tìm thấy Discord ID này.'});
      if(err.response?.status===401||err.response?.status===403)return res.status(503).json({status:'error',message:'Bot không có quyền xác minh Discord. Kiểm tra cấu hình bot.'});
      return res.status(503).json({status:'error',message:'Không thể tạo liên kết Discord lúc này.'});
    }
  });

  app.get('/api/admin/overview', ...guard, async (req, res) => {
    try {
      const [[members]] = await pool.query('SELECT COUNT(*) AS total FROM authme');
      const [[synced]] = await pool.query('SELECT COUNT(DISTINCT username) AS total FROM nightmare_player_sync');
      const [[payments]] = await pool.query("SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status IN ('paid','fulfilled') THEN amount_vnd ELSE 0 END),0) AS paidVnd, SUM(status='pending') AS pending FROM nightmare_payment_orders");
      const [[wallets]] = await pool.query('SELECT COUNT(*) AS total, COALESCE(SUM(balance_vnd),0) AS balanceVnd FROM nightmare_wallet_accounts');
      const [[commands]] = await pool.query("SELECT COUNT(*) AS total, SUM(status='pending') AS pending FROM nightmare_game_commands");
      const [[discord]] = await pool.query('SELECT COUNT(*) AS total FROM nightmare_discord_links');
      return res.json({ status:'success', overview:{
        members:Number(members.total||0), syncedPlayers:Number(synced.total||0),
        paymentOrders:Number(payments.total||0), paidVnd:Number(payments.paidVnd||0), pendingPayments:Number(payments.pending||0),
        walletAccounts:Number(wallets.total||0), walletBalanceVnd:Number(wallets.balanceVnd||0),
        gameRequests:Number(commands.total||0), pendingGameRequests:Number(commands.pending||0), discordLinks:Number(discord.total||0)
      }});
    } catch(err) { console.error('[Admin] Overview failed:',err.code||'DB_ERROR'); return res.status(503).json({status:'error',message:'Không tải được tổng quan quản trị.'}); }
  });

  app.get('/api/admin/members', ...guard, async (req,res) => {
    const p=pageParams(req), q=searchTerm(req), where=q?'WHERE a.username LIKE ? OR a.realname LIKE ?':'', params=q?['%'+q+'%','%'+q+'%']:[];
    try {
      const [[count]]=await pool.execute('SELECT COUNT(*) AS total FROM authme a '+where,params);
      const sql='SELECT a.username,a.realname,a.regdate,s.rank_name AS rank,s.points,s.balance,s.synced_at AS syncedAt,d.discord_username AS discordUsername,d.discord_global_name AS discordGlobalName,d.linked_at AS discordLinkedAt FROM authme a LEFT JOIN (SELECT p1.username,p1.rank_name,p1.points,p1.balance,p1.synced_at FROM nightmare_player_sync p1 INNER JOIN (SELECT LOWER(username) AS uname,MAX(synced_at) AS latest FROM nightmare_player_sync GROUP BY LOWER(username)) p2 ON LOWER(p1.username)=p2.uname AND p1.synced_at=p2.latest) s ON LOWER(s.username)=LOWER(a.username) LEFT JOIN nightmare_discord_links d ON LOWER(d.minecraft_username)=LOWER(a.username) '+where+' ORDER BY a.regdate DESC LIMIT ? OFFSET ?';
      const [rows]=await pool.execute(sql,[...params,p.limit,p.offset]);
      return res.json({status:'success',page:p.page,limit:p.limit,total:Number(count.total||0),members:rows.map(x=>({username:x.username,realname:x.realname,registeredAt:x.regdate,rank:x.rank||null,points:x.points==null?null:String(x.points),balance:x.balance==null?null:Number(x.balance),syncedAt:x.syncedAt||null,discord:x.discordUsername?{username:x.discordUsername,globalName:x.discordGlobalName,linkedAt:x.discordLinkedAt}:null}))});
    } catch(err) { console.error('[Admin] Members failed:',err.code||'DB_ERROR'); return res.status(503).json({status:'error',message:'Không tải được danh sách thành viên.'}); }
  });

  app.get('/api/admin/payments', ...guard, async (req,res) => {
    const p=pageParams(req),q=searchTerm(req),state=String(req.query.status||'').trim(),allowed=['pending','paid','fulfilled','needs_review','expired'];
    if(state&&!allowed.includes(state)) return res.status(400).json({status:'error',message:'Trạng thái thanh toán không hợp lệ.'});
    const conditions=[],params=[]; if(state){conditions.push('o.status=?');params.push(state);} if(q){conditions.push('(o.username LIKE ? OR o.payment_code LIKE ? OR o.id LIKE ?)');params.push('%'+q+'%','%'+q+'%','%'+q+'%');}
    const where=conditions.length?'WHERE '+conditions.join(' AND '):'';
    try {
      const [[count]]=await pool.execute('SELECT COUNT(*) AS total FROM nightmare_payment_orders o '+where,params);
      const [rows]=await pool.execute('SELECT o.id,o.payment_code AS paymentCode,o.username,o.transaction_type AS type,o.amount_vnd AS amountVnd,o.total_points AS totalPoints,o.status,o.created_at AS createdAt,o.paid_at AS paidAt,o.fulfilled_at AS fulfilledAt,c.status AS gameStatus FROM nightmare_payment_orders o LEFT JOIN nightmare_game_commands c ON c.id=o.id '+where+' ORDER BY o.created_at DESC LIMIT ? OFFSET ?',[...params,p.limit,p.offset]);
      return res.json({status:'success',page:p.page,limit:p.limit,total:Number(count.total||0),orders:rows.map(x=>({...x,amountVnd:Number(x.amountVnd),totalPoints:String(x.totalPoints)}))});
    } catch(err) { console.error('[Admin] Payments failed:',err.code||'DB_ERROR'); return res.status(503).json({status:'error',message:'Không tải được đơn thanh toán.'}); }
  });

  app.get('/api/admin/game-requests', ...guard, async (req,res) => {
    const p=pageParams(req),q=searchTerm(req),state=String(req.query.status||'').trim(),allowed=['pending','approved','rejected','processing','completed','failed'];
    if(state&&!allowed.includes(state)) return res.status(400).json({status:'error',message:'Trạng thái yêu cầu không hợp lệ.'});
    const conditions=[],params=[]; if(state){conditions.push('status=?');params.push(state);} if(q){conditions.push('(username LIKE ? OR id LIKE ?)');params.push('%'+q+'%','%'+q+'%');}
    const where=conditions.length?'WHERE '+conditions.join(' AND '):'';
    try {
      const [[count]]=await pool.execute('SELECT COUNT(*) AS total FROM nightmare_game_commands '+where,params);
      const [rows]=await pool.execute('SELECT id,username,command_type AS type,amount,status,result_message AS message,created_at AS createdAt,reviewed_by AS reviewedBy,reviewed_at AS reviewedAt,completed_at AS completedAt FROM nightmare_game_commands '+where+' ORDER BY created_at DESC LIMIT ? OFFSET ?',[...params,p.limit,p.offset]);
      return res.json({status:'success',page:p.page,limit:p.limit,total:Number(count.total||0),requests:rows});
    } catch(err) { console.error('[Admin] Game requests failed:',err.code||'DB_ERROR'); return res.status(503).json({status:'error',message:'Không tải được yêu cầu trong game.'}); }
  });

  app.get('/api/admin/discord-links', ...guard, async (req,res) => {
    const p=pageParams(req),q=searchTerm(req),where=q?'WHERE minecraft_username LIKE ? OR discord_username LIKE ? OR discord_user_id LIKE ?':'',params=q?['%'+q+'%','%'+q+'%','%'+q+'%']:[];
    try {
      const [[count]]=await pool.execute('SELECT COUNT(*) AS total FROM nightmare_discord_links '+where,params);
      const [rows]=await pool.execute('SELECT minecraft_username AS minecraftUsername,discord_user_id AS discordUserId,discord_username AS discordUsername,discord_global_name AS discordGlobalName,linked_at AS linkedAt FROM nightmare_discord_links '+where+' ORDER BY linked_at DESC LIMIT ? OFFSET ?',[...params,p.limit,p.offset]);
      return res.json({status:'success',page:p.page,limit:p.limit,total:Number(count.total||0),links:rows});
    } catch(err) { console.error('[Admin] Discord links failed:',err.code||'DB_ERROR'); return res.status(503).json({status:'error',message:'Không tải được liên kết Discord.'}); }
  });

  app.get('/api/admin/wallet-transactions', ...guard, async (req,res) => {
    const p=pageParams(req),q=searchTerm(req),where=q?'WHERE username LIKE ? OR reference_id LIKE ?':'',params=q?['%'+q+'%','%'+q+'%']:[];
    try {
      const [[count]]=await pool.execute('SELECT COUNT(*) AS total FROM nightmare_wallet_transactions '+where,params);
      const [rows]=await pool.execute('SELECT id,username,transaction_type AS type,amount_vnd AS amountVnd,points,reference_id AS referenceId,description,created_at AS createdAt FROM nightmare_wallet_transactions '+where+' ORDER BY created_at DESC LIMIT ? OFFSET ?',[...params,p.limit,p.offset]);
      return res.json({status:'success',page:p.page,limit:p.limit,total:Number(count.total||0),transactions:rows.map(x=>({...x,amountVnd:Number(x.amountVnd),points:String(x.points)}))});
    } catch(err) { console.error('[Admin] Wallet transactions failed:',err.code||'DB_ERROR'); return res.status(503).json({status:'error',message:'Không tải được lịch sử ví.'}); }
  });

  app.get('/api/admin/card-recharges', ...guard, async (req,res) => {
    const p=pageParams(req),q=searchTerm(req),state=String(req.query.status||'').trim();
    const allowed=['submitting','pending','submission_unknown','rejected','failed','manual_review','processing','credited'];
    if(state&&!allowed.includes(state)) return res.status(400).json({status:'error',message:'Trạng thái nạp thẻ không hợp lệ.'});
    const conditions=[],params=[];
    if(state){conditions.push('status=?');params.push(state);}
    if(q){conditions.push('(username LIKE ? OR request_id LIKE ? OR telco LIKE ?)');params.push('%'+q+'%','%'+q+'%','%'+q+'%');}
    const where=conditions.length?'WHERE '+conditions.join(' AND '):'';
    try {
      if (ensureCardRechargeSchema) await ensureCardRechargeSchema();
      await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_card_recharges (
        request_id VARCHAR(100) PRIMARY KEY, username VARCHAR(16) NOT NULL, telco VARCHAR(24) NOT NULL,
        requested_value BIGINT UNSIGNED NOT NULL, status VARCHAR(32) NOT NULL,
        source ENUM('live','legacy') NOT NULL DEFAULT 'live', code_hash CHAR(64) NULL, serial_hash CHAR(64) NULL,
        provider_response_status VARCHAR(32) NULL, provider_status VARCHAR(32) NULL,
        callback_value BIGINT UNSIGNED NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        submitted_at DATETIME NULL, updated_at DATETIME NULL, credited_at DATETIME NULL,
        INDEX idx_card_recharge_user (username, created_at), INDEX idx_card_recharge_status (status, created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      const [[count]]=await pool.execute('SELECT COUNT(*) AS total FROM nightmare_card_recharges '+where,params);
      const [rows]=await pool.execute(`SELECT request_id AS requestId,username,telco,requested_value AS amount,
        status,source,provider_response_status AS providerResponseStatus,provider_status AS providerStatus,
        callback_value AS callbackValue,created_at AS createdAt,submitted_at AS submittedAt,
        updated_at AS updatedAt,credited_at AS creditedAt
        FROM nightmare_card_recharges `+where+' ORDER BY created_at DESC LIMIT ? OFFSET ?',[...params,p.limit,p.offset]);
      return res.json({status:'success',page:p.page,limit:p.limit,total:Number(count.total||0),
        transactions:rows.map(x=>({...x,amount:Number(x.amount),callbackValue:x.callbackValue==null?null:Number(x.callbackValue)}))});
    } catch(err) { console.error('[Admin] Card recharges failed:',err.code||'DB_ERROR'); return res.status(503).json({status:'error',message:'Không tải được lịch sử nạp thẻ.'}); }
  });

  app.get('/api/admin/revenue', ...guard, async (req,res) => {
    const p=pageParams(req),q=searchTerm(req);
    const where=q?'WHERE username LIKE ? OR reference_id LIKE ? OR recipient_bank LIKE ? OR recipient_name LIKE ?':'';
    const params=q?['%'+q+'%','%'+q+'%','%'+q+'%','%'+q+'%']:[];
    try {
      const [[t]]=await pool.query("SELECT COALESCE(SUM(CASE WHEN status='recognized' THEN amount_vnd ELSE 0 END),0) AS recognizedVnd,COALESCE(SUM(CASE WHEN status='pending' THEN amount_vnd ELSE 0 END),0) AS pendingVnd,COALESCE(SUM(CASE WHEN status='refunded' THEN amount_vnd ELSE 0 END),0) AS refundedVnd,COUNT(*) AS exchangeCount FROM nightmare_owner_revenue");
      const [[count]]=await pool.execute('SELECT COUNT(*) AS total FROM nightmare_owner_revenue '+where,params);
      const [rows]=await pool.execute('SELECT username,reference_id AS referenceId,amount_vnd AS amountVnd,points,recipient_bank AS recipientBank,recipient_name AS recipientName,status,created_at AS createdAt FROM nightmare_owner_revenue '+where+' ORDER BY created_at DESC LIMIT ? OFFSET ?',[...params,p.limit,p.offset]);
      return res.json({status:'success',page:p.page,limit:p.limit,total:Number(count.total||0),totals:{recognizedVnd:Number(t.recognizedVnd||0),pendingVnd:Number(t.pendingVnd||0),refundedVnd:Number(t.refundedVnd||0),exchangeCount:Number(t.exchangeCount||0)},transactions:rows.map(x=>({...x,amountVnd:Number(x.amountVnd),points:String(x.points)}))});
    } catch(err) { console.error('[Admin] Revenue failed:',err.code||'DB_ERROR'); return res.status(503).json({status:'error',message:'Không tải được sổ doanh thu.'}); }
  });
}
module.exports={registerAdmin};
