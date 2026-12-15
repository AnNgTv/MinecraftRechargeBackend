'use strict';
const crypto = require('crypto');
const axios = require('axios');

function staffNames() {
  return [...new Set(['OWNER_USERNAMES','NEWS_OWNER_USERNAMES','NEWS_STAFF_USERNAMES']
    .flatMap(k => String(process.env[k] || '').split(','))
    .map(x => x.trim().toLowerCase()).filter(Boolean))];
}
function requireSupportStaff(req,res,next) {
  if (!req.user?.username || !staffNames().includes(String(req.user.username).toLowerCase()))
    return res.status(403).json({status:'error',message:'Bạn không có quyền truy cập hộp thư hỗ trợ.'});
  next();
}
function registerSupport(app,pool,authenticateToken) {
  let schemaPromise;
  const ensureSchema=()=>schemaPromise ||= (async()=>{
    await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_support_tickets (
      id CHAR(36) PRIMARY KEY, username VARCHAR(16) NOT NULL, ign VARCHAR(16) NULL,
      subject VARCHAR(120) NOT NULL,
      status ENUM('open','waiting_player','resolved') NOT NULL DEFAULT 'open',
      last_player_read_at DATETIME NULL, last_staff_read_at DATETIME NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_support_user (username,updated_at), INDEX idx_support_status (status,updated_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await pool.query(`CREATE TABLE IF NOT EXISTS nightmare_support_messages (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, ticket_id CHAR(36) NOT NULL,
      sender_username VARCHAR(32) NOT NULL, sender_type ENUM('player','staff') NOT NULL,
      message TEXT NOT NULL, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_support_messages_ticket (ticket_id,id),
      CONSTRAINT fk_support_message_ticket FOREIGN KEY (ticket_id) REFERENCES nightmare_support_tickets(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    // Idempotent upgrades for installations created by earlier support versions.
    for (const [column,definition] of [
      ['ign','VARCHAR(16) NULL'],
      ['last_player_read_at','DATETIME NULL'],
      ['last_staff_read_at','DATETIME NULL'],
      ['rating','TINYINT NULL'],
      ['rating_feedback','VARCHAR(500) NULL']
    ]) {
      try { await pool.query(`ALTER TABLE nightmare_support_tickets ADD COLUMN ${column} ${definition}`); }
      catch (err) { if (err.code !== 'ER_DUP_FIELDNAME') throw err; }
    }
    await pool.query("ALTER TABLE nightmare_support_tickets MODIFY status ENUM('open','closed','waiting_player','resolved') NOT NULL DEFAULT 'open'");
    await pool.query("UPDATE nightmare_support_tickets SET status='resolved' WHERE status='closed'");
    await pool.query("ALTER TABLE nightmare_support_tickets MODIFY status ENUM('open','waiting_player','resolved') NOT NULL DEFAULT 'open'");
  })().catch(e=>{schemaPromise=null;throw e;});
  const cleanMessage=v=>typeof v==='string'?v.trim():'';
  const user=req=>String(req.user?.username||'').slice(0,16);
  const validIgn=v=>typeof v==='string'&&/^[A-Za-z0-9_]{3,16}$/.test(v.trim());
  const fail=(res,e)=>{console.error('[Support chat]',e.code||'DB_ERROR');return res.status(503).json({status:'error',message:'Hệ thống hỗ trợ đang tạm thời gián đoạn.'});};
  const windows=new Map();
  function rateLimit(key,max,windowMs) {
    const now=Date.now(),entry=windows.get(key);
    if(!entry||now-entry.start>=windowMs){windows.set(key,{start:now,count:1});return false;}
    entry.count++;
    return entry.count>max;
  }
  async function messages(ticketId) {
    const [rows]=await pool.execute(`SELECT id,sender_username AS sender,sender_type AS senderType,message,created_at AS createdAt
      FROM nightmare_support_messages WHERE ticket_id=? ORDER BY id ASC LIMIT 500`,[ticketId]);
    return rows;
  }
  const playerStatus=s=>s==='resolved'?'Đã giải quyết':s==='waiting_player'?'Chờ người chơi':'Đang xử lý';
  app.post('/api/support/tickets',authenticateToken,async(req,res)=>{
    const subject=cleanMessage(req.body?.subject).slice(0,120), message=cleanMessage(req.body?.message), ign=cleanMessage(req.body?.ign);
    if(!validIgn(ign)||ign.toLowerCase()!==user(req).toLowerCase())
      return res.status(400).json({status:'error',message:'IGN phải hợp lệ và trùng với tên tài khoản Minecraft đang đăng nhập.'});
    if(subject.length<3||!message||message.length>4000)
      return res.status(400).json({status:'error',message:'Tiêu đề tối thiểu 3 ký tự và nội dung không quá 4.000 ký tự.'});
    if(rateLimit('new:'+user(req).toLowerCase(),3,10*60*1000))
      return res.status(429).json({status:'error',message:'Bạn đã tạo quá nhiều yêu cầu. Vui lòng thử lại sau 10 phút.'});
    try{
      await ensureSchema();const id=crypto.randomUUID();
      await pool.execute("INSERT INTO nightmare_support_tickets(id,username,ign,subject,last_player_read_at) VALUES(?,?,?,?,NOW())",[id,user(req),ign,subject]);
      await pool.execute("INSERT INTO nightmare_support_messages(ticket_id,sender_username,sender_type,message) VALUES(?,?,'player',?)",[id,user(req),message]);
      return res.status(201).json({status:'success',ticket:{id,subject,ign,status:'open',messages:await messages(id)}});
    }catch(e){return fail(res,e);}
  });
  app.get('/api/support/tickets',authenticateToken,async(req,res)=>{
    try{
      await ensureSchema();
      const [rows]=await pool.execute(`SELECT t.id,t.subject,t.ign,t.status,t.created_at AS createdAt,t.updated_at AS updatedAt,
        (SELECT message FROM nightmare_support_messages m WHERE m.ticket_id=t.id ORDER BY id DESC LIMIT 1) AS lastMessage,
        (SELECT COUNT(*) FROM nightmare_support_messages m WHERE m.ticket_id=t.id AND m.sender_type='staff'
          AND m.created_at>COALESCE(t.last_player_read_at,'1970-01-01')) AS unreadCount
        FROM nightmare_support_tickets t WHERE t.username=? ORDER BY t.updated_at DESC LIMIT 100`,[user(req)]);
      return res.json({status:'success',tickets:rows});
    }catch(e){return fail(res,e);}
  });
  app.get('/api/support/tickets/:id',authenticateToken,async(req,res)=>{
    try{
      await ensureSchema();
      const [rows]=await pool.execute('SELECT id,username,ign,subject,status,rating,rating_feedback AS ratingFeedback,created_at AS createdAt,updated_at AS updatedAt FROM nightmare_support_tickets WHERE id=? AND username=?',[req.params.id,user(req)]);
      if(!rows.length)return res.status(404).json({status:'error',message:'Không tìm thấy yêu cầu hỗ trợ.'});
      await pool.execute('UPDATE nightmare_support_tickets SET last_player_read_at=NOW() WHERE id=?',[req.params.id]);
      return res.json({status:'success',ticket:{...rows[0],messages:await messages(rows[0].id)}});
    }catch(e){return fail(res,e);}
  });
  app.post('/api/support/tickets/:id/messages',authenticateToken,async(req,res)=>{
    const message=cleanMessage(req.body?.message);
    if(!message||message.length>4000)return res.status(400).json({status:'error',message:'Tin nhắn không hợp lệ hoặc vượt quá 4.000 ký tự.'});
    if(rateLimit('player-msg:'+user(req).toLowerCase(),12,60*1000))
      return res.status(429).json({status:'error',message:'Bạn gửi tin nhắn quá nhanh. Vui lòng đợi một phút.'});
    try{
      await ensureSchema();
      const [rows]=await pool.execute("SELECT id,status FROM nightmare_support_tickets WHERE id=? AND username=?",[req.params.id,user(req)]);
      if(!rows.length)return res.status(404).json({status:'error',message:'Không tìm thấy yêu cầu hỗ trợ.'});
      await pool.execute("INSERT INTO nightmare_support_messages(ticket_id,sender_username,sender_type,message) VALUES(?,?,'player',?)",[req.params.id,user(req),message]);
      await pool.execute("UPDATE nightmare_support_tickets SET status='open',updated_at=CURRENT_TIMESTAMP,last_player_read_at=NOW() WHERE id=?",[req.params.id]);
      return res.json({status:'success',messages:await messages(req.params.id)});
    }catch(e){return fail(res,e);}
  });

  app.post('/api/support/tickets/:id/rating',authenticateToken,async(req,res)=>{
    const rating=Number(req.body?.rating), feedback=cleanMessage(req.body?.feedback);
    if(!Number.isInteger(rating)||rating<1||rating>5||feedback.length>500)
      return res.status(400).json({status:'error',message:'Đánh giá phải từ 1 đến 5 sao, phản hồi tối đa 500 ký tự.'});
    try{
      await ensureSchema();
      const channelId=String(process.env.DISCORD_SUPPORT_FEEDBACK_CHANNEL_ID||'').trim();
      const sharedKey=String(process.env.DISCORD_BOT_SHARED_KEY||'').trim();
      const relayUrl=String(process.env.DISCORD_BOT_SERVICE_URL||process.env.DISCORD_BOT_RELAY_URL||'https://nightmare-discord-bot.onrender.com').replace(/\/+$/,'');
      if(!/^\d{17,20}$/.test(channelId)||!sharedKey||!relayUrl.startsWith('https://'))
        return res.status(503).json({status:'error',message:'Kênh đánh giá Discord chưa được cấu hình. Vui lòng báo đội ngũ hỗ trợ.'});
      const [rows]=await pool.execute(`SELECT t.id,t.status,t.rating,t.ign,l.discord_username,l.discord_global_name
        FROM nightmare_support_tickets t
        LEFT JOIN nightmare_discord_links l ON LOWER(l.minecraft_username)=LOWER(t.username)
        WHERE t.id=? AND t.username=? LIMIT 1`,[req.params.id,user(req)]);
      if(!rows.length)return res.status(404).json({status:'error',message:'Không tìm thấy yêu cầu hỗ trợ.'});
      const ticket=rows[0];
      if(ticket.status!=='resolved')return res.status(409).json({status:'error',message:'Chỉ có thể đánh giá khi yêu cầu đã được giải quyết.'});
      if(ticket.rating!==null)return res.status(409).json({status:'error',message:'Yêu cầu này đã được đánh giá.'});
      // Ratings are delivered to the configured feedback channel even when the player
      // has not linked Discord; keep the Minecraft IGN as the reliable identity.
      const discordName=ticket.discord_username
        ? String(ticket.discord_global_name||ticket.discord_username).slice(0,64)
        : 'Chưa liên kết Discord';
      const starText='⭐'.repeat(rating)+'☆'.repeat(5-rating);
      const embed={title:'Đánh giá hỗ trợ NIGHTMARE TCYT',color:rating>=4?0x8b5cf6:rating===3?0xf59e0b:0xef4444,
        fields:[
          {name:'Tên Discord/user(name) - [IGN]',value:discordName+' - ['+String(ticket.ign||user(req))+']',inline:false},
          {name:'Đánh giá',value:starText+' ('+rating+'/5)',inline:false},
          {name:'Nhận xét',value:feedback||'Không có nhận xét.',inline:false},
        ],timestamp:new Date().toISOString(),footer:{text:'NIGHTMARE TCYT · Support Feedback'}};
      // Atomically reserve this ticket's single rating before sending to Discord.
      // This prevents two simultaneous submissions from creating duplicate embeds.
      const [claim]=await pool.execute("UPDATE nightmare_support_tickets SET rating=?,rating_feedback=? WHERE id=? AND username=? AND rating IS NULL AND status='resolved'",
        [rating,feedback||null,req.params.id,user(req)]);
      if(!claim.affectedRows)return res.status(409).json({status:'error',message:'Yêu cầu đã được đánh giá hoặc thay đổi. Hãy tải lại trang.'});
      try{
        const discordResponse=await axios.post(relayUrl+'/internal/support-feedback',
          {channelId,embed},
          {headers:{'X-Discord-Key':sharedKey,'Content-Type':'application/json'},timeout:15000});
        if(!discordResponse.data?.messageId)throw new Error('Discord relay did not return a message ID');
      }catch(discordError){
        console.error('[Support rating] Discord delivery failed:',discordError.response?.status||discordError.code||'DISCORD_ERROR');
        try{
          await pool.execute("UPDATE nightmare_support_tickets SET rating=NULL,rating_feedback=NULL WHERE id=? AND username=? AND rating=? AND status='resolved'",
            [req.params.id,user(req),rating]);
        }catch(resetError){
          console.error('[Support rating] Could not release rating reservation:',resetError.code||'DB_ERROR');
        }
        return res.status(502).json({status:'error',message:'Discord chưa nhận được đánh giá. Vui lòng thử lại sau.'});
      }
      return res.json({status:'success',discordSent:true,message:'Đã gửi đánh giá lên Discord. Cảm ơn bạn!'});
    }catch(e){return fail(res,e);}
  });

  const staff=[authenticateToken,requireSupportStaff];
  app.get('/api/admin/support/tickets',...staff,async(req,res)=>{
    try{
      await ensureSchema();
      const [rows]=await pool.query(`SELECT t.id,t.username,t.ign,t.subject,t.status,t.rating,t.rating_feedback AS ratingFeedback,t.created_at AS createdAt,t.updated_at AS updatedAt,
        (SELECT message FROM nightmare_support_messages m WHERE m.ticket_id=t.id ORDER BY id DESC LIMIT 1) AS lastMessage,
        (SELECT COUNT(*) FROM nightmare_support_messages m WHERE m.ticket_id=t.id AND m.sender_type='player'
          AND m.created_at>COALESCE(t.last_staff_read_at,'1970-01-01')) AS unreadCount
        FROM nightmare_support_tickets t ORDER BY (t.status='resolved') ASC,t.updated_at DESC LIMIT 200`);
      return res.json({status:'success',tickets:rows});
    }catch(e){return fail(res,e);}
  });
  app.get('/api/admin/support/tickets/:id',...staff,async(req,res)=>{
    try{
      await ensureSchema();
      const [rows]=await pool.execute('SELECT id,username,ign,subject,status,rating,rating_feedback AS ratingFeedback,created_at AS createdAt,updated_at AS updatedAt FROM nightmare_support_tickets WHERE id=?',[req.params.id]);
      if(!rows.length)return res.status(404).json({status:'error',message:'Không tìm thấy yêu cầu hỗ trợ.'});
      await pool.execute('UPDATE nightmare_support_tickets SET last_staff_read_at=NOW() WHERE id=?',[req.params.id]);
      return res.json({status:'success',ticket:{...rows[0],messages:await messages(rows[0].id)}});
    }catch(e){return fail(res,e);}
  });
  app.post('/api/admin/support/tickets/:id/messages',...staff,async(req,res)=>{
    const message=cleanMessage(req.body?.message);
    if(!message||message.length>4000)return res.status(400).json({status:'error',message:'Tin nhắn không hợp lệ hoặc vượt quá 4.000 ký tự.'});
    if(rateLimit('staff-msg:'+user(req).toLowerCase(),30,60*1000))
      return res.status(429).json({status:'error',message:'Bạn gửi tin nhắn quá nhanh. Vui lòng đợi một phút.'});
    try{
      await ensureSchema();
      const [rows]=await pool.execute('SELECT id FROM nightmare_support_tickets WHERE id=?',[req.params.id]);
      if(!rows.length)return res.status(404).json({status:'error',message:'Không tìm thấy yêu cầu hỗ trợ.'});
      await pool.execute("INSERT INTO nightmare_support_messages(ticket_id,sender_username,sender_type,message) VALUES(?,?,'staff',?)",[req.params.id,user(req),message]);
      await pool.execute("UPDATE nightmare_support_tickets SET status='waiting_player',updated_at=CURRENT_TIMESTAMP,last_staff_read_at=NOW() WHERE id=?",[req.params.id]);
      return res.json({status:'success',messages:await messages(req.params.id)});
    }catch(e){return fail(res,e);}
  });
  app.patch('/api/admin/support/tickets/:id',...staff,async(req,res)=>{
    const status=req.body?.status;
    if(!['open','waiting_player','resolved'].includes(status))
      return res.status(400).json({status:'error',message:'Trạng thái không hợp lệ.'});
    try{
      await ensureSchema();
      const [result]=await pool.execute('UPDATE nightmare_support_tickets SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',[status,req.params.id]);
      if(!result.affectedRows)return res.status(404).json({status:'error',message:'Không tìm thấy yêu cầu hỗ trợ.'});
      return res.json({status:'success',ticketStatus:status,label:playerStatus(status)});
    }catch(e){return fail(res,e);}
  });
  ensureSchema().then(()=>console.log('[Support chat] schema ready')).catch(err=>console.error('[Support chat] schema unavailable:',err.code||'DB_ERROR'));
}
module.exports={registerSupport};
