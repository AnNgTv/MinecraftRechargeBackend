'use strict';
const path = require('path');
const crypto = require('crypto');
const { Readable, PassThrough } = require('stream');
const { Client: SshClient } = require('ssh2');
const ftp = require('basic-ftp');

const MAX_BYTES = 1024 * 1024;
const sessions = new Map();
const protocol = () => ['sftp','ftp','ftps'].includes(String(process.env.SERVER_FILE_PROTOCOL || 'sftp').toLowerCase()) ? String(process.env.SERVER_FILE_PROTOCOL || 'sftp').toLowerCase() : 'sftp';
function config() {
  const p = protocol(), ssh = p === 'sftp';
  return {
    protocol:p,
    host:process.env.SERVER_FILE_HOST || (ssh ? process.env.SFTP_HOST : process.env.FTP_HOST),
    port:Number(process.env.SERVER_FILE_PORT || (ssh ? process.env.SFTP_PORT : process.env.FTP_PORT) || (ssh ? 22 : 21)),
    user:process.env.SERVER_FILE_USER || (ssh ? process.env.SFTP_USER : process.env.FTP_USER),
    password:process.env.SERVER_FILE_PASSWORD || (ssh ? process.env.SFTP_PASSWORD : process.env.FTP_PASSWORD),
    privateKey:ssh && process.env.SFTP_PRIVATE_KEY ? process.env.SFTP_PRIVATE_KEY.replace(/\\n/g,'\n') : null,
    root:process.env.SERVER_FILE_ROOT || process.env.SFTP_ROOT || process.env.FTP_ROOT || '.',
    secure:p === 'ftps'
  };
}
function configured() { const c=config(); return Boolean(c.host && c.user && (c.password || c.privateKey)); }
function relative(value) {
  const raw=String(value || '').replace(/\\/g,'/');
  if(raw.includes('\0') || raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) throw Error('INVALID_PATH');
  const parts=raw.split('/').filter(Boolean);
  if(parts.some(x=>x==='.'||x==='..'||/[\\x00-\\x1f\\x7f]/.test(x))) throw Error('INVALID_PATH');
  return parts.join('/');
}
function inside(root, candidate) { const base=path.posix.normalize(root).replace(/\/$/,''); const target=path.posix.normalize(candidate); return target===base || target.startsWith(base+'/'); }
function sshConnect(c) {
  return new Promise((resolve,reject)=>{
    const client=new SshClient(), opts={host:c.host,port:c.port,username:c.user,readyTimeout:12000};
    if(c.privateKey) opts.privateKey=c.privateKey; else opts.password=c.password;
    client.once('ready',()=>client.sftp((err,sftp)=>err?(client.end(),reject(err)):resolve({client,sftp})));
    client.once('error',reject); client.connect(opts);
  });
}
function sftpCall(sftp,method,...args) { return new Promise((resolve,reject)=>sftp[method](...args,(err,value)=>err?reject(err):resolve(value))); }
function sftpRead(sftp,remote) {
  return new Promise((resolve,reject)=>{
    const chunks=[];let size=0;const stream=sftp.createReadStream(remote);
    stream.on('data',chunk=>{size+=chunk.length;if(size>MAX_BYTES)stream.destroy(Error('FILE_TOO_LARGE'));else chunks.push(chunk)});
    stream.once('error',reject);stream.once('end',()=>resolve(Buffer.concat(chunks)));
  });
}
function sftpWrite(sftp,remote,data) {
  return new Promise((resolve,reject)=>{
    const stream=sftp.createWriteStream(remote,{flags:'w',mode:0o600});
    stream.once('error',reject);stream.once('close',resolve);Readable.from(data).pipe(stream);
  });
}
async function withRemote(fn) {
  if(!configured()) throw Error('FILE_ACCESS_NOT_CONFIGURED');
  const c=config();
  if(c.protocol==='sftp') {
    const {client,sftp}=await sshConnect(c);
    try { const root=await sftpCall(sftp,'realpath',c.root);return await fn({type:'sftp',sftp,root}); }
    finally { client.end(); }
  }
  const client=new ftp.Client(15000);client.ftp.verbose=false;
  try {
    await client.access({host:c.host,port:c.port,user:c.user,password:c.password,secure:c.secure});
    const root=path.posix.normalize(c.root);
    if(root!=='.') await client.cd(root);
    return await fn({type:'ftp',client,root});
  } finally { client.close(); }
}
async function sftpTarget(ctx,rel) {
  const target=path.posix.join(ctx.root,rel);
  const resolved=await sftpCall(ctx.sftp,'realpath',target);
  if(!inside(ctx.root,resolved)) throw Error('PATH_OUTSIDE_ROOT');
  return resolved;
}
function mapError(err) {
  const message=String(err?.message||''),code=String(err?.code||'');
  if(['INVALID_PATH','PATH_OUTSIDE_ROOT','FILE_TOO_LARGE','FILE_ACCESS_NOT_CONFIGURED'].includes(message))return message;
  if(['ECONNREFUSED','ECONNRESET'].includes(code))return 'FILE_CONNECTION_REFUSED';
  if(['ENOTFOUND','EAI_AGAIN'].includes(code))return 'FILE_HOST_NOT_FOUND';
  if(['ETIMEDOUT','ERR_SOCKET_TIMEOUT'].includes(code))return 'FILE_CONNECTION_TIMEOUT';
  if(['EACCES','EPERM','SSH_FX_PERMISSION_DENIED'].includes(code)||/permission denied|not enough permissions/i.test(message))return 'FILE_PERMISSION_DENIED';
  if(/authentication|login|password|530|auth fail/i.test(message))return 'FILE_AUTH_FAILED';
  if(/no such file|not found|550/i.test(message))return 'FILE_NOT_FOUND';
  return 'REMOTE_FILE_OPERATION_FAILED';
}
function fileConfigMissing() {
  const c=config(),missing=[];
  if(!c.host)missing.push('SERVER_FILE_HOST');
  if(!c.user)missing.push('SERVER_FILE_USER');
  if(!c.password&&!c.privateKey)missing.push(c.protocol==='sftp'?'SERVER_FILE_PASSWORD hoặc SFTP_PRIVATE_KEY':'SERVER_FILE_PASSWORD');
  return missing;
}
function registerServerControl(app, authenticateToken, requireWebsiteOwner, executeMcCommand) {
  const guard=[authenticateToken,requireWebsiteOwner];
  app.get('/api/admin/server/status',...guard,(req,res)=>{
    const c=config(),missing=fileConfigMissing();
    res.json({status:'success',consoleConfigured:Boolean(process.env.RCON_HOST&&process.env.RCON_PASSWORD),consolePort:Number(process.env.RCON_PORT||25575),fileConfigured:configured(),protocol:c.protocol,fileConfigMissing:missing,note:missing.length?'Thiếu cấu hình truy cập máy chủ tệp trong Environment của backend.':'Đã có đủ cấu hình; cần kiểm tra kết nối thực tế.'});
  });
  app.get('/api/admin/server/connection-test',...guard,async(req,res)=>{
    try {
      const result=await withRemote(async ctx=>{
        if(ctx.type==='sftp'){const rows=await sftpCall(ctx.sftp,'readdir',ctx.root);return {protocol:'SFTP',rootReadable:true,items:rows.length};}
        const rows=await ctx.client.list();return {protocol:ctx.type==='ftps'?'FTPS':'FTP',rootReadable:true,items:rows.length};
      });
      return res.json({status:'success',message:'Đã kết nối và đọc được thư mục gốc.',...result});
    } catch(err) {
      const reason=mapError(err);
      console.error('[Server connection test]:',reason,err.code||'');
      return res.status(reason==='FILE_ACCESS_NOT_CONFIGURED'?503:502).json({status:'error',code:reason,message:reason});
    }
  });
  app.post('/api/admin/server/console',...guard,async(req,res)=>{
    const command=String(req.body?.command||'').trim();
    if(!command||command.length>300||/[\r\n\0]/.test(command)||command.startsWith('/'))return res.status(400).json({status:'error',message:'Lệnh không hợp lệ. Không cần thêm dấu /.'});
    try { const output=String(await executeMcCommand(command)??'').slice(0,12000);return res.json({status:'success',output}); }
    catch(err){console.error('[Server console] RCON failed:',err.code||'RCON_ERROR');return res.status(503).json({status:'error',message:'Không gửi được lệnh qua RCON.'});}
  });
  app.get('/api/admin/server/files',...guard,async(req,res)=>{
    try {
      const dir=relative(req.query.path);
      const entries=await withRemote(async ctx=>{
        if(ctx.type==='sftp'){
          const target=dir?await sftpTarget(ctx,dir):ctx.root;
          const rows=await sftpCall(ctx.sftp,'readdir',target);
          return rows.filter(x=>x.filename!=='.'&&x.filename!=='..').map(x=>({name:x.filename,type:x.attrs.isDirectory()?'directory':'file',size:x.attrs.size,modifiedAt:x.attrs.mtime?new Date(x.attrs.mtime*1000).toISOString():null})).sort((a,b)=>a.type===b.type?a.name.localeCompare(b.name):a.type==='directory'?-1:1);
        }
        if(dir)await ctx.client.cd(dir);
        const rows=await ctx.client.list();
        return rows.map(x=>({name:x.name,type:x.isDirectory?'directory':'file',size:x.size,modifiedAt:x.modifiedAt||null})).sort((a,b)=>a.type===b.type?a.name.localeCompare(b.name):a.type==='directory'?-1:1);
      });
      res.json({status:'success',path:dir,entries});
    } catch(err){console.error('[Server files] list:',mapError(err));res.status(err.message==='FILE_ACCESS_NOT_CONFIGURED'?503:400).json({status:'error',message:mapError(err)});}
  });
  app.get('/api/admin/server/file',...guard,async(req,res)=>{
    try {
      const rel=relative(req.query.path);if(!rel)return res.status(400).json({status:'error',message:'Thiếu đường dẫn tệp.'});
      const content=await withRemote(async ctx=>{
        if(ctx.type==='sftp'){
          const target=await sftpTarget(ctx,rel),stat=await sftpCall(ctx.sftp,'lstat',target);
          if(stat.isSymbolicLink()||stat.isDirectory())throw Error('INVALID_PATH');
          if(stat.size>MAX_BYTES)throw Error('FILE_TOO_LARGE');
          return (await sftpRead(ctx.sftp,target)).toString('utf8');
        }
        const parent=path.posix.dirname(rel),name=path.posix.basename(rel);if(parent!=='.')await ctx.client.cd(parent);
        const stream=new PassThrough(),chunks=[];let size=0;
        stream.on('data',b=>{size+=b.length;if(size>MAX_BYTES)stream.destroy(Error('FILE_TOO_LARGE'));else chunks.push(b)});
        await ctx.client.downloadTo(stream,name);return Buffer.concat(chunks).toString('utf8');
      });
      res.json({status:'success',path:rel,content});
    } catch(err){console.error('[Server files] read:',mapError(err));res.status(400).json({status:'error',message:mapError(err)});}
  });
  app.put('/api/admin/server/file',...guard,async(req,res)=>{
    const rel=relative(req.body?.path),content=String(req.body?.content??'');
    if(!rel||Buffer.byteLength(content,'utf8')>MAX_BYTES)return res.status(400).json({status:'error',message:'Tệp tối đa 1 MB hoặc đường dẫn không hợp lệ.'});
    try {
      const backup=await withRemote(async ctx=>{
        if(ctx.type==='sftp'){
          const target=path.posix.join(ctx.root,rel),parent=await sftpCall(ctx.sftp,'realpath',path.posix.dirname(target));
          if(!inside(ctx.root,parent))throw Error('PATH_OUTSIDE_ROOT');
          let backupPath=null;
          try{
            const stat=await sftpCall(ctx.sftp,'lstat',target);
            if(stat.isSymbolicLink()||stat.isDirectory())throw Error('INVALID_PATH');
            const old=await sftpRead(ctx.sftp,target);
            const folder=path.posix.join(ctx.root,'.nmtcyt-backups');
            try{await sftpCall(ctx.sftp,'mkdir',folder)}catch{}
            backupPath='.nmtcyt-backups/'+Date.now()+'-'+crypto.randomBytes(4).toString('hex')+'-'+path.posix.basename(rel);
            await sftpWrite(ctx.sftp,path.posix.join(ctx.root,backupPath),old);
          }catch(e){if(e.message==='INVALID_PATH'||e.message==='FILE_TOO_LARGE')throw e;if(!['ENOENT','NO_SUCH_FILE'].includes(e.code)&&!String(e.message).includes('No such file'))throw e;}
          await sftpWrite(ctx.sftp,target,Buffer.from(content,'utf8'));return backupPath;
        }
        const parent=path.posix.dirname(rel),name=path.posix.basename(rel);
        const rootPwd=await ctx.client.pwd();
        if(parent!=='.')await ctx.client.cd(parent);
        const oldStream=new PassThrough(),oldChunks=[];let oldSize=0;
        oldStream.on('data',b=>{oldSize+=b.length;if(oldSize<=MAX_BYTES)oldChunks.push(b)});
        let backupPath=null;
        try{
          await ctx.client.downloadTo(oldStream,name);
          if(oldSize<=MAX_BYTES){
            const backupName=Date.now()+'-'+crypto.randomBytes(4).toString('hex')+'-'+name;
            await ctx.client.cd(rootPwd);
            await ctx.client.ensureDir('.nmtcyt-backups');
            await ctx.client.uploadFrom(Readable.from(Buffer.concat(oldChunks)),backupName);
            backupPath='.nmtcyt-backups/'+backupName;
          }
        }catch(err){
          if(err.code!=='550'&&!String(err.message||'').includes('550'))throw err;
        }finally{
          await ctx.client.cd(rootPwd);
          if(parent!=='.')await ctx.client.cd(parent);
        }
        await ctx.client.uploadFrom(Readable.from(Buffer.from(content,'utf8')),name);return backupPath;
      });
      res.json({status:'success',message:'Đã lưu tệp.',backup});
    }catch(err){console.error('[Server files] save:',mapError(err));res.status(400).json({status:'error',message:mapError(err)});}
  });
  app.post('/api/admin/server/folder',...guard,async(req,res)=>{
    const rel=relative(req.body?.path);if(!rel)return res.status(400).json({status:'error',message:'Thiếu đường dẫn thư mục.'});
    try{await withRemote(async ctx=>{if(ctx.type==='sftp'){const target=path.posix.join(ctx.root,rel),parent=await sftpCall(ctx.sftp,'realpath',path.posix.dirname(target));if(!inside(ctx.root,parent))throw Error('PATH_OUTSIDE_ROOT');await sftpCall(ctx.sftp,'mkdir',target)}else await ctx.client.ensureDir(rel)});res.json({status:'success',message:'Đã tạo thư mục.'});}
    catch(err){res.status(400).json({status:'error',message:mapError(err)});}
  });
  app.post('/api/admin/server/rename',...guard,async(req,res)=>{
    const from=relative(req.body?.from),to=relative(req.body?.to);if(!from||!to)return res.status(400).json({status:'error',message:'Đường dẫn đổi tên không hợp lệ.'});
    try{await withRemote(async ctx=>{if(ctx.type==='sftp'){const a=path.posix.join(ctx.root,from),b=path.posix.join(ctx.root,to),pa=await sftpCall(ctx.sftp,'realpath',path.posix.dirname(a)),pb=await sftpCall(ctx.sftp,'realpath',path.posix.dirname(b));if(!inside(ctx.root,pa)||!inside(ctx.root,pb))throw Error('PATH_OUTSIDE_ROOT');await sftpCall(ctx.sftp,'rename',a,b)}else await ctx.client.rename(from,to)});res.json({status:'success',message:'Đã đổi tên.'});}
    catch(err){res.status(400).json({status:'error',message:mapError(err)});}
  });
  app.delete('/api/admin/server/file',...guard,async(req,res)=>{
    const rel=relative(req.query.path);if(!rel)return res.status(400).json({status:'error',message:'Đường dẫn xóa không hợp lệ.'});
    try{await withRemote(async ctx=>{if(ctx.type==='sftp'){const target=await sftpTarget(ctx,rel),stat=await sftpCall(ctx.sftp,'lstat',target);if(stat.isSymbolicLink())throw Error('INVALID_PATH');await sftpCall(ctx.sftp,stat.isDirectory()?'rmdir':'unlink',target)}else{const parent=path.posix.dirname(rel),name=path.posix.basename(rel);if(parent!=='.')await ctx.client.cd(parent);const item=(await ctx.client.list()).find(x=>x.name===name);if(!item)throw Error('NOT_FOUND');if(item.isDirectory)await ctx.client.removeDir(name);else await ctx.client.remove(name)}});res.json({status:'success',message:'Đã xóa.'});}
    catch(err){res.status(400).json({status:'error',message:mapError(err)});}
  });
}
module.exports={registerServerControl};
