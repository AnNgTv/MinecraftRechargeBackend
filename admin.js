'use strict';
const axios = require('axios');
const crypto = require('crypto');
function pageParams(req) {
  const page = Math.max(1, Math.min(100000, Number.parseInt(req.query.page, 10) || 1));
  const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 25));
  return { page, limit, offset: (page - 1) * limit };
}
function searchTerm(req) { return String(req.query.q || '').trim().slice(0, 32); }
function registerAdmin(app, pool, authenticateToken, requireWebsiteOwner, ensureCardRechargeSchema, executeMcCommand) {
  const guard = [authenticateToken, requireWebsiteOwner];


  // Owner links a member's Minecraft account to a verified Discord user ID.
  app.post('/api/admin/discord-links', ...guard, async (req,res) => {
    const minecraftUsername=String(req.body?.minecraftUsername||'').trim();
    const discordUserId=String(req.body?.discordUserId||'').trim();
    if(!/^[A-Za-z0-9_]{3,16}$/.test(minecraftUsername)||!/^\d{17,20}$/.test(discordUserId))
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
        VALUES(?,?,?,?) ON CONFLICT (minecraft_username) DO UPDATE SET discord_username=EXCLUDED.discord_username,discord_global_name=EXCLUDED.discord_global_name,linked_at=CURRENT_TIMESTAMP`,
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


  let ownerAuditReady;
  async function ensureOwnerAudit() {
    if (!ownerAuditReady) ownerAuditReady = pool.query(`CREATE TABLE IF NOT EXISTS nightmare_owner_admin_actions (
      id CHAR(36) PRIMARY KEY, actor VARCHAR(64) NOT NULL, target_username VARCHAR(16) NOT NULL,
      action_type VARCHAR(40) NOT NULL, details VARCHAR(500) NULL, result VARCHAR(24) NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_owner_admin_actions_target (target_username,created_at),
      INDEX idx_owner_admin_actions_created (created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`).catch(err => { ownerAuditReady=null; throw err; });
    await ownerAuditReady;
  }
  let ownerWalletSchemaReady;
  async function ensureOwnerWalletSchema() {
    if(!ownerWalletSchemaReady) ownerWalletSchemaReady=(async()=>{
      await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_wallet_accounts (
        username VARCHAR(16) NOT NULL PRIMARY KEY,balance_vnd BIGINT UNSIGNED NOT NULL DEFAULT 0,
        total_deposited_vnd BIGINT UNSIGNED NOT NULL DEFAULT 0,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_wallet_transactions (
        id CHAR(36) PRIMARY KEY,username VARCHAR(16) NOT NULL,
        transaction_type ENUM('deposit','exchange','refund','admin_adjust') NOT NULL,
        amount_vnd BIGINT UNSIGNED NOT NULL,points BIGINT UNSIGNED NOT NULL DEFAULT 0,
        reference_id VARCHAR(80) NOT NULL UNIQUE,description VARCHAR(255) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_nightmare_wallet_user (username,created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      await pool.query("ALTER TABLE nightmare_wallet_transactions MODIFY transaction_type ENUM('deposit','exchange','refund','admin_adjust') NOT NULL");
    })().catch(err=>{ownerWalletSchemaReady=null;throw err;});
    await ownerWalletSchemaReady;
  }
  async function auditOwnerAction(req,target,type,details,result) {
    await ensureOwnerAudit();
    await pool.execute('INSERT INTO nightmare_owner_admin_actions(id,actor,target_username,action_type,details,result) VALUES(?,?,?,?,?,?)',
      [crypto.randomUUID(),String(req.user.username).slice(0,64),target,type,String(details||'').slice(0,500),result]);
  }
  async function getMinecraftMember(username) {
    const [[member]]=await pool.execute('SELECT username FROM authme WHERE LOWER(username)=LOWER(?) LIMIT 1',[username]);
    return member||null;
  }
  async function runOwnerCommand(command) {
    if (typeof executeMcCommand !== 'function') throw new Error('RCON_NOT_CONFIGURED');
    const output=String(await executeMcCommand(command) ?? '').trim().slice(0,1000);
    // Keep the actual server reply attached to the error so logs can distinguish
    // a plugin/permission rejection from a transport failure.
    if (/unknown command|no permission|you do not have permission|an internal error occurred|unknown group|group (?:not found|does not exist)|player (?:not found|does not exist)|unknown player|not enough arguments|usage:/i.test(output)) {
      const error=new Error('MINECRAFT_COMMAND_REJECTED');
      error.code='MINECRAFT_COMMAND_REJECTED';
      error.rconOutput=output;
      throw error;
    }
    return output;
  }

  // Owner adjusts in-game PlayerPoints or Vault balance through the server console.
  app.post('/api/admin/members/:username/balance', ...guard, async (req,res) => {
    const username=String(req.params.username||'').trim();
    const wallet=String(req.body?.wallet||'').toLowerCase();
    const operation=String(req.body?.operation||'').toLowerCase();
    const amount=Number(req.body?.amount);
    if(!/^[A-Za-z0-9_]{3,16}$/.test(username)||!['points','money'].includes(wallet)||
      !['add','subtract'].includes(operation)||!Number.isSafeInteger(amount)||amount<1||amount>1000000000)
      return res.status(400).json({status:'error',message:'Thông tin số dư không hợp lệ.'});
    try {
      const member=await getMinecraftMember(username);
      if(!member)return res.status(404).json({status:'error',message:'Không tìm thấy tài khoản Minecraft.'});
      const verb=operation==='add'?'give':'take';
      const command=wallet==='points'
        ? 'points '+verb+' "'+member.username+'" '+amount
        : 'eco '+verb+' "'+member.username+'" '+amount;
      const output=await runOwnerCommand(command);
      try{await auditOwnerAction(req,member.username,wallet+'_'+operation,String(amount),'success');}catch(auditErr){console.error('[Admin] Audit write failed:',auditErr.code||'DB_ERROR');}
      return res.json({status:'success',message:'Đã gửi lệnh cập nhật '+(wallet==='points'?'xu':'Vault')+' cho '+member.username+'.',output});
    } catch(err) {
      try { await auditOwnerAction(req,username,wallet+'_'+operation,String(amount),'failed'); } catch {}
      console.error('[Admin] Balance action failed:',err.code||err.message||'RCON_ERROR',
        err.rconOutput ? '| RCON reply: '+String(err.rconOutput).slice(0,500) : '');
      return res.status(503).json({status:'error',message:err.message==='MINECRAFT_COMMAND_REJECTED'?'Minecraft từ chối lệnh. Kiểm tra plugin/quyền console.':'Không thể cập nhật số dư. Kiểm tra kết nối RCON.'});
    }
  });


  // Owner adjusts the website VND wallet, independently from PlayerPoints and Vault.
  app.post('/api/admin/members/:username/wallet', ...guard, async (req,res) => {
    const username=String(req.params.username||'').trim();
    const operation=String(req.body?.operation||'').toLowerCase();
    const amount=Number(req.body?.amount);
    if(!/^[A-Za-z0-9_]{3,16}$/.test(username)||!['add','subtract'].includes(operation)||
      !Number.isSafeInteger(amount)||amount<1||amount>1000000000000)
      return res.status(400).json({status:'error',message:'Tên tài khoản hoặc số tiền VNĐ không hợp lệ.'});
    let conn;
    try {
      const member=await getMinecraftMember(username);
      if(!member)return res.status(404).json({status:'error',message:'Không tìm thấy tài khoản Minecraft.'});
      await ensureOwnerWalletSchema();
      conn=await pool.getConnection();
      await conn.beginTransaction();
      await conn.execute('INSERT INTO nightmare_wallet_accounts(username,balance_vnd,total_deposited_vnd) VALUES(?,0,0) ON CONFLICT (username) DO NOTHING',[member.username]);
      const [[wallet]]=await conn.execute('SELECT balance_vnd FROM nightmare_wallet_accounts WHERE username=? FOR UPDATE',[member.username]);
      const before=BigInt(wallet.balance_vnd);
      const delta=BigInt(amount);
      if(operation==='subtract'&&before<delta){
        await conn.rollback();
        return res.status(409).json({status:'error',message:'Số dư ví không đủ để trừ.'});
      }
      const after=operation==='add'?before+delta:before-delta;
      if(after>18446744073709551615n){
        await conn.rollback();
        return res.status(400).json({status:'error',message:'Số dư vượt giới hạn lưu trữ.'});
      }
      await conn.execute('UPDATE nightmare_wallet_accounts SET balance_vnd=? WHERE username=?',[after.toString(),member.username]);
      const reference='owner-adjust:'+crypto.randomUUID();
      await conn.execute(`INSERT INTO nightmare_wallet_transactions(id,username,transaction_type,amount_vnd,points,reference_id,description)
        VALUES(?,?,'admin_adjust',?,0,?,?)`,[
        crypto.randomUUID(),member.username,amount,reference,
        (operation==='add'?'Owner cộng ví':'Owner trừ ví')+' · '+String(req.user.username).slice(0,48)
      ]);
      await conn.commit();
      try{await auditOwnerAction(req,member.username,'wallet_'+operation,amount+' VND | '+before.toString()+' → '+after.toString(),'success');}
      catch(auditErr){console.error('[Admin] Wallet audit write failed:',auditErr.code||'DB_ERROR');}
      return res.json({status:'success',username:member.username,beforeVnd:before.toString(),balanceVnd:after.toString(),
        message:'Đã '+(operation==='add'?'cộng':'trừ')+' '+amount.toLocaleString('vi-VN')+'đ vào ví website của '+member.username+'.'});
    } catch(err) {
      if(conn)await conn.rollback();
      console.error('[Admin] Wallet adjustment failed:',err.code||'DB_ERROR');
      return res.status(503).json({status:'error',message:'Không thể cập nhật ví VNĐ lúc này.'});
    } finally {if(conn)conn.release();}
  });

  // Owner assigns a LuckPerms primary group.
  app.post('/api/admin/members/:username/rank', ...guard, async (req,res) => {
    const username=String(req.params.username||'').trim(), rank=String(req.body?.rank||'').trim();
    if(!/^[A-Za-z0-9_]{3,16}$/.test(username)||!/^[A-Za-z0-9_-]{1,32}$/.test(rank))
      return res.status(400).json({status:'error',message:'Tên Minecraft hoặc rank không hợp lệ.'});
    try {
      const member=await getMinecraftMember(username);
      if(!member)return res.status(404).json({status:'error',message:'Không tìm thấy tài khoản Minecraft.'});
      const output=await runOwnerCommand('lp user "'+member.username+'" parent set "'+rank+'"');
      try{await auditOwnerAction(req,member.username,'rank_set',rank,'success');}catch(auditErr){console.error('[Admin] Audit write failed:',auditErr.code||'DB_ERROR');}
      return res.json({status:'success',message:'Đã gửi lệnh đổi rank '+member.username+' → '+rank+'.',output});
    } catch(err) {
      try { await auditOwnerAction(req,username,'rank_set',rank,'failed'); } catch {}
      console.error('[Admin] Rank action failed:',err.code||err.message||'RCON_ERROR',
        err.rconOutput ? '| RCON reply: '+String(err.rconOutput).slice(0,500) : '');
      return res.status(503).json({status:'error',message:err.message==='MINECRAFT_COMMAND_REJECTED'?'LuckPerms từ chối lệnh hoặc không tìm thấy nhóm rank.':'Không thể đổi rank. Kiểm tra kết nối RCON.'});
    }
  });

  // Lock/unlock means Minecraft server ban/pardon. It does not delete the AuthMe account.
  app.post('/api/admin/members/:username/lock', ...guard, async (req,res) => {
    const username=String(req.params.username||'').trim(), locked=req.body?.locked;
    const reason=String(req.body?.reason||'Vi phạm quy định máy chủ').replace(/[\r\n"]/g,' ').trim().slice(0,100);
    if(!/^[A-Za-z0-9_]{3,16}$/.test(username)||typeof locked!=='boolean')
      return res.status(400).json({status:'error',message:'Thông tin khóa tài khoản không hợp lệ.'});
    try {
      const member=await getMinecraftMember(username);
      if(!member)return res.status(404).json({status:'error',message:'Không tìm thấy tài khoản Minecraft.'});
      const command=locked?'ban "'+member.username+'" "'+(reason||'Owner khóa tài khoản')+'"':'pardon "'+member.username+'"';
      const output=await runOwnerCommand(command);
      try{await auditOwnerAction(req,member.username,locked?'account_ban':'account_unban',locked?reason:'','success');}catch(auditErr){console.error('[Admin] Audit write failed:',auditErr.code||'DB_ERROR');}
      return res.json({status:'success',message:locked?'Đã gửi lệnh khóa (ban) tài khoản Minecraft.':'Đã gửi lệnh mở khóa (pardon) tài khoản Minecraft.',output});
    } catch(err) {
      try { await auditOwnerAction(req,username,locked?'account_ban':'account_unban',reason,'failed'); } catch {}
      console.error('[Admin] Account lock failed:',err.code||err.message||'RCON_ERROR',
        err.rconOutput ? '| RCON reply: '+String(err.rconOutput).slice(0,500) : '');
      return res.status(503).json({status:'error',message:err.message==='MINECRAFT_COMMAND_REJECTED'?'Minecraft từ chối lệnh khóa tài khoản.':'Không thể thực hiện. Kiểm tra kết nối RCON.'});
    }
  });

  // Manually verify a bank transfer, then apply exactly the same crediting rules as the SePay webhook.
  app.post('/api/admin/payments/:id/review', ...guard, async (req,res) => {
    const decision=String(req.body?.decision||'').toLowerCase();
    if(!['approve','reject'].includes(decision))return res.status(400).json({status:'error',message:'Quyết định giao dịch không hợp lệ.'});
    let conn;
    try {
      conn=await pool.getConnection();await conn.beginTransaction();
      const [rows]=await conn.execute('SELECT id,username,transaction_type,amount_vnd,total_points,status,expires_at FROM nightmare_payment_orders WHERE id=? FOR UPDATE',[req.params.id]);
      if(!rows.length){await conn.rollback();return res.status(404).json({status:'error',message:'Không tìm thấy giao dịch.'});}
      const order=rows[0];
      if(order.status==='pending'&&new Date(order.expires_at).getTime()<=Date.now()){
        await conn.execute("UPDATE nightmare_payment_orders SET status='expired' WHERE id=? AND status IN ('pending','needs_review')",[order.id]);
        await conn.commit();
        return res.status(409).json({status:'error',message:'Giao dịch đã hết hạn, không thể duyệt tự động. Hãy kiểm tra thủ công trước khi xử lý.'});
      }
      if(!['pending','needs_review'].includes(order.status)){await conn.rollback();return res.status(409).json({status:'error',message:'Giao dịch không còn ở trạng thái có thể duyệt.'});}
      if(decision==='reject'){
        const [changed]=await conn.execute("UPDATE nightmare_payment_orders SET status='expired' WHERE id=? AND status IN ('pending','needs_review')",[order.id]);
        if(!changed.affectedRows){await conn.rollback();return res.status(409).json({status:'error',message:'Giao dịch vừa được xử lý ở nơi khác.'});}
      } else {
        const [changed]=await conn.execute("UPDATE nightmare_payment_orders SET status='paid',paid_at=NOW() WHERE id=? AND status IN ('pending','needs_review')",[order.id]);
        if(!changed.affectedRows){await conn.rollback();return res.status(409).json({status:'error',message:'Giao dịch vừa được xử lý ở nơi khác.'});}
        if(order.transaction_type==='recharge'){
          await conn.execute(`INSERT INTO nightmare_wallet_accounts(username,balance_vnd,total_deposited_vnd) VALUES(?,?,?)
            ON CONFLICT (username) DO UPDATE SET balance_vnd=nightmare_wallet_accounts.balance_vnd+EXCLUDED.balance_vnd,total_deposited_vnd=nightmare_wallet_accounts.total_deposited_vnd+EXCLUDED.total_deposited_vnd`,
            [order.username,Number(order.amount_vnd),Number(order.amount_vnd)]);
          await conn.execute(`INSERT INTO nightmare_wallet_transactions(id,username,transaction_type,amount_vnd,points,reference_id,description)
            VALUES(?,?, 'deposit', ?,0,?,'Nạp tiền được Owner xác nhận')`,
            [crypto.randomUUID(),order.username,Number(order.amount_vnd),'owner-deposit:'+order.id]);
          await conn.execute("UPDATE nightmare_payment_orders SET status='fulfilled' WHERE id=?",[order.id]);
        } else {
          if(order.transaction_type==='donation'){
            await conn.execute('INSERT IGNORE INTO nightmare_server_bonus_claims(username,order_id) VALUES(?,?)',[order.username,order.id]);
          }
          await conn.execute(`INSERT INTO nightmare_game_commands(id,username,command_type,amount,status,result_message)
            VALUES(?,?,'points',?,'approved','Giao dịch được Owner xác nhận.')`,
            [order.id,order.username,String(order.total_points)]);
        }
      }
      await conn.commit();
      try{await auditOwnerAction(req,order.username,'payment_'+decision,order.id,'success');}catch{}
      return res.json({status:'success',message:decision==='approve'?'Đã xác nhận giao dịch và xử lý quyền lợi.':'Đã từ chối giao dịch.'});
    } catch(err) {
      if(conn)await conn.rollback();
      console.error('[Admin] Payment review failed:',err.code||'DB_ERROR');
      return res.status(503).json({status:'error',message:'Không thể xử lý giao dịch lúc này.'});
    } finally {if(conn)conn.release();}
  });

  // Review a queued in-game points/money request. Approved requests are picked up by the Minecraft plugin.
  app.post('/api/admin/game-requests/:id/review', ...guard, async (req,res) => {
    const decision=String(req.body?.decision||'').toLowerCase();
    if(!['approve','reject'].includes(decision))return res.status(400).json({status:'error',message:'Quyết định không hợp lệ.'});
    try {
      const [rows]=await pool.execute('SELECT id,username,status FROM nightmare_game_commands WHERE id=? LIMIT 1',[req.params.id]);
      if(!rows.length)return res.status(404).json({status:'error',message:'Không tìm thấy yêu cầu game.'});
      if(rows[0].status!=='pending')return res.status(409).json({status:'error',message:'Yêu cầu không còn ở trạng thái chờ.'});
      const status=decision==='approve'?'approved':'rejected';
      const [changed]=await pool.execute('UPDATE nightmare_game_commands SET status=?,result_message=?,reviewed_by=?,reviewed_at=NOW() WHERE id=? AND status=\'pending\'',
        [status,decision==='approve'?'Đã được Owner duyệt.':'Đã bị Owner từ chối.',String(req.user.username).slice(0,64),req.params.id]);
      if(!changed.affectedRows)return res.status(409).json({status:'error',message:'Yêu cầu vừa được xử lý ở nơi khác.'});
      try{await auditOwnerAction(req,rows[0].username,'game_request_'+decision,req.params.id,'success');}catch{}
      return res.json({status:'success',message:decision==='approve'?'Đã duyệt yêu cầu.':'Đã từ chối yêu cầu.'});
    } catch(err) {
      console.error('[Admin] Game request review failed:',err.code||'DB_ERROR');
      return res.status(503).json({status:'error',message:'Không thể xử lý yêu cầu game.'});
    }
  });

  app.get('/api/admin/actions', ...guard, async (req,res) => {
    try {
      await ensureOwnerAudit();
      const [rows]=await pool.query('SELECT actor,target_username AS target,action_type AS type,details,result,created_at AS createdAt FROM nightmare_owner_admin_actions ORDER BY created_at DESC LIMIT 100');
      return res.json({status:'success',actions:rows});
    } catch(err) { console.error('[Admin] Action log failed:',err.code||'DB_ERROR'); return res.status(503).json({status:'error',message:'Không tải được nhật ký Owner.'}); }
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
      const sql='SELECT a.username,a.realname,a.regdate,s.rank_name AS rank,s.points,s.balance,s.synced_at AS syncedAt,w.balance_vnd AS walletBalanceVnd,d.discord_username AS discordUsername,d.discord_global_name AS discordGlobalName,d.linked_at AS discordLinkedAt FROM authme a LEFT JOIN (SELECT p1.username,p1.rank_name,p1.points,p1.balance,p1.synced_at FROM nightmare_player_sync p1 INNER JOIN (SELECT LOWER(username) AS uname,MAX(synced_at) AS latest FROM nightmare_player_sync GROUP BY LOWER(username)) p2 ON LOWER(p1.username)=p2.uname AND p1.synced_at=p2.latest) s ON LOWER(s.username)=LOWER(a.username) LEFT JOIN nightmare_discord_links d ON LOWER(d.minecraft_username)=LOWER(a.username) LEFT JOIN nightmare_wallet_accounts w ON LOWER(w.username)=LOWER(a.username) '+where+' ORDER BY a.regdate DESC LIMIT ? OFFSET ?';
      const [rows]=await pool.execute(sql,[...params,p.limit,p.offset]);
      return res.json({status:'success',page:p.page,limit:p.limit,total:Number(count.total||0),members:rows.map(x=>({username:x.username,realname:x.realname,registeredAt:x.regdate,rank:x.rank||null,points:x.points==null?null:String(x.points),balance:x.balance==null?null:Number(x.balance),walletBalanceVnd:x.walletBalanceVnd==null?'0':String(x.walletBalanceVnd),syncedAt:x.syncedAt||null,discord:x.discordUsername?{username:x.discordUsername,globalName:x.discordGlobalName,linkedAt:x.discordLinkedAt}:null}))});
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
        source ENUM('live','legacy','plugin') NOT NULL DEFAULT 'live', code_hash CHAR(64) NULL, serial_hash CHAR(64) NULL,
        provider_response_status VARCHAR(32) NULL, provider_status VARCHAR(32) NULL,
        external_transaction_id VARCHAR(120) NULL, callback_value BIGINT UNSIGNED NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        submitted_at DATETIME NULL, updated_at DATETIME NULL, credited_at DATETIME NULL,
        INDEX idx_card_recharge_user (username, created_at), INDEX idx_card_recharge_status (status, created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      const [[count]]=await pool.execute('SELECT COUNT(*) AS total FROM nightmare_card_recharges '+where,params);
      const [rows]=await pool.execute(`SELECT request_id AS requestId,username,telco,requested_value AS amount,
        status,source,provider_response_status AS providerResponseStatus,provider_status AS providerStatus,
        external_transaction_id AS externalTransactionId,callback_value AS callbackValue,created_at AS createdAt,submitted_at AS submittedAt,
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
