'use strict';
const crypto = require('crypto');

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
    await pool.query(\`CREATE TABLE IF NOT EXISTS nightmare_support_tickets (
      id CHAR(36) PRIMARY KEY, username VARCHAR(16) NOT NULL,
      subject VARCHAR(120) NOT NULL, status ENUM('open','closed') NOT NULL DEFAULT 'open',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_support_user (username,updated_at), INDEX idx_support_status (status,updated_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4\`);
    await pool.query(\`CREATE TABLE IF NOT EXISTS nightmare_support_messages (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, ticket_id CHAR(36) NOT NULL,
      sender_username VARCHAR(32) NOT NULL, sender_type ENUM('player','staff') NOT NULL,
      message TEXT NOT NULL, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_support_messages_ticket (ticket_id,id),
      CONSTRAINT fk_support_message_ticket FOREIGN KEY (ticket_id) REFERENCES nightmare_support_tickets(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4\`);
  })().catch(e=>{schemaPromise=null;throw e;});
  const cleanMessage=v=>typeof v==='string'?v.trim():'';
  const user=req=>String(req.user?.username||'').slice(0,16);
  const fail=(res,e)=>{console.error('[Support chat]',e.code||'DB_ERROR');return res.status(503).json({status:'error',message:'Hệ thống hỗ trợ đang tạm thời gián đoạn.'});};
  async function messages(ticketId) {
    const [rows]=await pool.execute(\`SELECT id,sender_username AS sender,sender_type AS senderType,message,created_at AS createdAt
      FROM nightmare_support_messages WHERE ticket_id=? ORDER BY id ASC LIMIT 500\`,[ticketId]);
    return rows;
  }
  app.post('/api/support/tickets',authenticateToken,async(req,res)=>{
    const subject=cleanMessage(req.body?.subject).slice(0,120), message=cleanMessage(req.body?.message);
    if(subject.length<3||!message||message.length>4000)return res.status(400).json({status:'error',message:'Tiêu đề tối thiểu 3 ký tự và nội dung không quá 4.000 ký tự.'});
    try{await ensureSchema();const id=crypto.randomUUID();await pool.execute('INSERT INTO nightmare_support_tickets(id,username,subject) VALUES(?,?,?)',[id,user(req),subject]);await pool.execute("INSERT INTO nightmare_support_messages(ticket_id,sender_username,sender_type,message) VALUES(?,?,'player',?)",[id,user(req),message]);return res.status(201).json({status:'success',ticket:{id,subject,status:'open',messages:await messages(id)}});}catch(e){return fail(res,e);}
  });
  app.get('/api/support/tickets',authenticateToken,async(req,res)=>{
    try{await ensureSchema();const [rows]=await pool.execute(\`SELECT t.id,t.subject,t.status,t.created_at AS createdAt,t.updated_at AS updatedAt,
      (SELECT message FROM nightmare_support_messages m WHERE m.ticket_id=t.id ORDER BY id DESC LIMIT 1) AS lastMessage
      FROM nightmare_support_tickets t WHERE t.username=? ORDER BY t.updated_at DESC LIMIT 100\`,[user(req)]);return res.json({status:'success',tickets:rows});}catch(e){return fail(res,e);}
  });
  app.get('/api/support/tickets/:id',authenticateToken,async(req,res)=>{
    try{await ensureSchema();const [rows]=await pool.execute('SELECT id,username,subject,status,created_at AS createdAt,updated_at AS updatedAt FROM nightmare_support_tickets WHERE id=? AND username=?',[req.params.id,user(req)]);if(!rows.length)return res.status(404).json({status:'error',message:'Không tìm thấy yêu cầu hỗ trợ.'});return res.json({status:'success',ticket:{...rows[0],messages:await messages(rows[0].id)}});}catch(e){return fail(res,e);}
  });
  app.post('/api/support/tickets/:id/messages',authenticateToken,async(req,res)=>{
    const message=cleanMessage(req.body?.message);if(!message||message.length>4000)return res.status(400).json({status:'error',message:'Tin nhắn không hợp lệ hoặc vượt quá 4.000 ký tự.'});
    try{await ensureSchema();const [rows]=await pool.execute("SELECT id,status FROM nightmare_support_tickets WHERE id=? AND username=?",[req.params.id,user(req)]);if(!rows.length)return res.status(404).json({status:'error',message:'Không tìm thấy yêu cầu hỗ trợ.'});if(rows[0].status==='closed')return res.status(409).json({status:'error',message:'Yêu cầu đã đóng.'});await pool.execute("INSERT INTO nightmare_support_messages(ticket_id,sender_username,sender_type,message) VALUES(?,?,'player',?)",[req.params.id,user(req),message]);await pool.execute('UPDATE nightmare_support_tickets SET updated_at=CURRENT_TIMESTAMP WHERE id=?',[req.params.id]);return res.json({status:'success',messages:await messages(req.params.id)});}catch(e){return fail(res,e);}
  });

  const staff=[authenticateToken,requireSupportStaff];
  app.get('/api/admin/support/tickets',...staff,async(req,res)=>{
    try{await ensureSchema();const [rows]=await pool.query(\`SELECT t.id,t.username,t.subject,t.status,t.created_at AS createdAt,t.updated_at AS updatedAt,
      (SELECT message FROM nightmare_support_messages m WHERE m.ticket_id=t.id ORDER BY id DESC LIMIT 1) AS lastMessage
      FROM nightmare_support_tickets t ORDER BY (t.status='open') DESC,t.updated_at DESC LIMIT 200\`);return res.json({status:'success',tickets:rows});}catch(e){return fail(res,e);}
  });
  app.get('/api/admin/support/tickets/:id',...staff,async(req,res)=>{
    try{await ensureSchema();const [rows]=await pool.execute('SELECT id,username,subject,status,created_at AS createdAt,updated_at AS updatedAt FROM nightmare_support_tickets WHERE id=?',[req.params.id]);if(!rows.length)return res.status(404).json({status:'error',message:'Không tìm thấy yêu cầu hỗ trợ.'});return res.json({status:'success',ticket:{...rows[0],messages:await messages(rows[0].id)}});}catch(e){return fail(res,e);}
  });
  app.post('/api/admin/support/tickets/:id/messages',...staff,async(req,res)=>{
    const message=cleanMessage(req.body?.message);if(!message||message.length>4000)return res.status(400).json({status:'error',message:'Tin nhắn không hợp lệ hoặc vượt quá 4.000 ký tự.'});
    try{await ensureSchema();const [rows]=await pool.execute('SELECT id,status FROM nightmare_support_tickets WHERE id=?',[req.params.id]);if(!rows.length)return res.status(404).json({status:'error',message:'Không tìm thấy yêu cầu hỗ trợ.'});if(rows[0].status==='closed')return res.status(409).json({status:'error',message:'Yêu cầu đã đóng.'});await pool.execute("INSERT INTO nightmare_support_messages(ticket_id,sender_username,sender_type,message) VALUES(?,?,'staff',?)",[req.params.id,user(req),message]);await pool.execute('UPDATE nightmare_support_tickets SET updated_at=CURRENT_TIMESTAMP WHERE id=?',[req.params.id]);return res.json({status:'success',messages:await messages(req.params.id)});}catch(e){return fail(res,e);}
  });
  app.patch('/api/admin/support/tickets/:id',...staff,async(req,res)=>{
    const status=req.body?.status;if(!['open','closed'].includes(status))return res.status(400).json({status:'error',message:'Trạng thái không hợp lệ.'});
    try{await ensureSchema();const [result]=await pool.execute('UPDATE nightmare_support_tickets SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',[status,req.params.id]);if(!result.affectedRows)return res.status(404).json({status:'error',message:'Không tìm thấy yêu cầu hỗ trợ.'});return res.json({status:'success',status});}catch(e){return fail(res,e);}
  });
}
module.exports={registerSupport};
