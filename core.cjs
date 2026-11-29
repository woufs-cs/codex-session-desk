const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const io=require('./session-io.cjs');
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const uuid = () => crypto.randomUUID();
const MAX_SESSION_BYTES=io.MAX_BYTES;
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(id);
async function walk(dir) {
  const result = [];
  for (const e of await fs.readdir(dir, {withFileTypes:true}).catch(e => {if(e.code==='ENOENT') return []; throw e;})) {
    if(e.isSymbolicLink()) continue;
    const p = path.join(dir,e.name);
    if(e.isDirectory()) result.push(...await walk(p));
    else if(e.isFile() && (e.name.endsWith('.jsonl')||e.name.endsWith('.jsonl.zst'))) result.push(p);
  }
  return result;
}
function parse(raw, file='') {
  let meta,last,start=0,lineNumber=0;const messages=[];
  while(start<raw.length){
    const newline=raw.indexOf('\n',start),end=newline===-1?raw.length:newline;
    let line=raw.slice(start,end);if(line.endsWith('\r'))line=line.slice(0,-1);start=end+1;lineNumber++;if(!line)continue;
    let r;try{r=JSON.parse(line);}catch{throw Error(`第 ${lineNumber} 行不是完整有效的 JSON${lineNumber===1&&line.charCodeAt(0)===0xfeff?'（文件带 UTF-8 BOM，可能来自旧脚本）':'（可能被截断或正在写入）'}`);}
    if(r?.type==='session_meta'&&!meta)meta=r.payload;last=r;
    const p=r?.payload;
    if(r?.type==='response_item' && p?.type==='message' && ['user','assistant'].includes(p.role)) {
      const text=(p.content || []).filter(c=>['input_text','output_text','text'].includes(c.type)).map(c=>c.text || '').join('\n');
      if(text) messages.push({role:p.role,text});
    }
  }
  if(!meta || !validId(meta.id || meta.session_id)) throw Error('无法识别会话格式');
  const title=messages.find(m=>m.role==='user' && !m.text.startsWith('<') && !m.text.startsWith('# AGENTS'))?.text.slice(0,100) || '未命名会话';
  return {id:meta.id || meta.session_id,cwd:meta.cwd || '',title,messages,file,archived:file.split(path.sep).includes('archived_sessions'),subagent:JSON.stringify(meta.source || '').includes('subagent'),updated:last?.timestamp || '',raw};
}
const scanCache=new Map();
function seedScanCache(entries){for(const [key,value] of entries||[])scanCache.set(key,value);while(scanCache.size>5000)scanCache.delete(scanCache.keys().next().value);}
function exportScanCache(){return [...scanCache].slice(-5000);}
async function readHeader(file){
 let parts=[],length=0;for await(const chunk of io.chunks(file)){const end=chunk.indexOf(10),part=end<0?chunk:chunk.subarray(0,end);length+=part.length;if(length>65536)throw Error('会话头部超过读取限制');parts.push(part);if(end>=0){const r=JSON.parse(Buffer.concat(parts).toString('utf8'));if(r.type!=='session_meta'||!validId(r.payload?.id||r.payload?.session_id))throw Error('无法识别会话头部');return {...r.payload,id:r.payload.id||r.payload.session_id};}}throw Error('缺少完整会话头部');
}
async function oversizedIssue(file,home,message){let id=null;try{id=(await readHeader(file)).id;}catch{}return {kind:'oversized',id,file:path.relative(home,file),message};}
async function scan(home,{previewLimit=64*1024,onProgress=()=>{},threadIds,metadataOnly=false}={}) {
  const expectedIds=new Map(),scope=Array.isArray(threadIds)?new Set(threadIds):null;const sessions=[],warnings=[],issues=[],stats={historyReads:0,cacheHits:0};let retained=0,previewBudget=4*1024*1024;
  const candidates=[...await walk(path.join(home,'sessions')),...await walk(path.join(home,'archived_sessions'))];const names=new Set(candidates);let files=candidates.filter(f=>!f.endsWith('.jsonl.zst')||!names.has(f.slice(0,-4)));
  if(scope){try{const registered=await require('./codex-index.cjs').rolloutPaths(home),targets=[];let complete=true;for(const id of scope){const base=registered.get(id);const match=base&&files.find(f=>require('./project-model.cjs').same(f,base)||f.endsWith('.jsonl.zst')&&require('./project-model.cjs').same(f.slice(0,-4),base));if(!match){complete=false;break;}targets.push(match);expectedIds.set(match,id);}if(complete)files=[...new Set(targets)];}catch{} }
  let scanned=0;for(const file of files) {onProgress({stage:'扫描本机对话',current:scanned++,total:files.length,detail:path.basename(file)});
    for(let attempt=0;attempt<2;attempt++){let observedSignature;
      try {const stat=await fs.stat(file);const signature=[stat.size,stat.mtimeMs,stat.ctimeMs,stat.ino].join(':'),cached=scanCache.get(file);observedSignature=signature;
        let header;if(scope||metadataOnly){header=await readHeader(file);if(expectedIds.has(file)&&expectedIds.get(file)!==header.id)throw Error('Codex 登记的文件身份与对话不一致');if(scope&&!scope.has(header.id))break;
          if(metadataOnly){sessions.push({id:header.id,cwd:header.cwd||'',file,messages:[],messageCount:null,metadataOnly:true,updated:header.timestamp||'',title:'未命名对话',archived:file.split(path.sep).includes('archived_sessions')});break;}}
        if(cached?.signature===signature&&cached.issue){stats.cacheHits++;warnings.push(cached.issue.message);issues.push(cached.issue);break;}
        if(stat.size>MAX_SESSION_BYTES) {const message=`${path.relative(home,file)}：大小 ${(stat.size/1048576).toFixed(1)} MB，超过当前 512 MB 读取限制`;warnings.push(message);const issue=await oversizedIssue(file,home,message);issues.push(issue);scanCache.set(file,{signature,issue});break;}
        const useCache=previewLimit===0&&cached?.signature===signature&&cached.session&&(!header||cached.session.id===header.id);if(useCache)stats.cacheHits++;else stats.historyReads++;const session=useCache?structuredClone(cached.session):await io.inspect(file,{previewLimit:Math.min(previewLimit,previewBudget),onProgress:value=>onProgress({...value,stage:'扫描并校验本机会话',detail:path.basename(file)})});
        const after=await fs.stat(file);if([after.size,after.mtimeMs,after.ctimeMs,after.ino].join(':')!==signature)throw Error('文件正在变化，请结束对话后刷新');
        session.bytes=stat.size;session.storageFormat=file.endsWith('.zst')?'zstd':'jsonl';scanCache.set(file,{signature,session:{...session,messages:[],raw:undefined}});if(scanCache.size>5000)scanCache.delete(scanCache.keys().next().value);
        previewBudget-=session.messages.reduce((n,m)=>n+m.text.length,0);if(!file.endsWith('.zst')&&previewLimit>0&&stat.size<=256*1024&&retained+stat.size<=4*1024*1024){session.raw=await fs.readFile(file,'utf8');retained+=stat.size;}sessions.push(session);break;
      }catch(e){
        if(e.code==='SESSION_TOO_LARGE'){const message=path.relative(home,file)+'：'+e.message;warnings.push(message);const issue=await oversizedIssue(file,home,message);issues.push(issue);const st=await fs.stat(file).catch(()=>null);if(st&&[st.size,st.mtimeMs,st.ctimeMs,st.ino].join(':')===observedSignature)scanCache.set(file,{signature:observedSignature,issue});break;}
        if(!attempt){await new Promise(resolve=>setTimeout(resolve,200));continue;}
        const reason=['EACCES','EPERM'].includes(e.code)?'访问被拒绝，请检查文件权限':e.code==='ENOENT'?'文件已移动或删除，请刷新后重试':e.code?`读取失败（${e.code}）`:e.message;
        warnings.push(`${path.relative(home,file)}：${reason}`);
      }
    }
  }
  // A thread may have historical imports in several directories. Follow Codex's
  // registered rollout, never infer authority from filenames or modification time.
  const groups=new Map();for(const s of sessions){if(!groups.has(s.id))groups.set(s.id,[]);groups.get(s.id).push(s);}
  if([...groups.values()].some(g=>g.length>1)){
    let registered=new Map(),indexError='';try{registered=await require('./codex-index.cjs').rolloutPaths(home);}catch(e){indexError=e.message;}
    const resolved=[];for(const [id,group]of groups){if(group.length===1){resolved.push(group[0]);continue;}
      const expected=registered.get(id),same=require('./project-model.cjs').same;
      const matching=expected?group.filter(s=>same(s.file,expected)||s.file.endsWith('.jsonl.zst')&&same(s.file.slice(0,-4),expected)):[];
      const chosen=matching.length===1?matching[0]:!expected&&!indexError&&group[0].digest&&group.every(s=>s.digest===group[0].digest)?group[0]:null;
      if(chosen){chosen.alternateFiles=group.filter(s=>s!==chosen).map(s=>s.file);resolved.push(chosen);}
      else{resolved.push(...group);warnings.push('对话 '+id+' 有多个历史文件，无法确认当前版本'+(indexError?'（'+indexError+'）':'')+'：'+group.map(s=>path.relative(home,s.file)).join('；')+(expected?'；Codex 登记：'+expected:''));}
    }sessions.splice(0,sessions.length,...resolved);
  }
  onProgress({stage:'本机扫描完成',current:files.length,total:files.length,complete:true});
  sessions.sort((a,b)=>require('./time-format.js').timestamp(b.updated)-require('./time-format.js').timestamp(a.updated));
  return {sessions,warnings,issues,stats};
}
function requireCompleteScan(result,home,action,threadIds){
  const scope=Array.isArray(threadIds)?new Set(threadIds):null;const ignored=new Set((result.issues||[]).filter(i=>scope&&i.kind==='oversized'&&i.id&&!scope.has(i.id)).map(i=>i.message));
  const warnings=result.warnings.filter(w=>!ignored.has(w));if(!warnings.length)return;
  throw Error(`${action}：${warnings.length} 个会话文件读取异常。\n检查目录：${home}\n${warnings.slice(0,12).map(w=>'• '+w).join('\n')}${warnings.length>12?'\n（仅显示前 12 项）':''}\n请完全退出 Codex，确认文件已下载到本机，再重试。若仍失败，请复制上述文件名和原因；不要删除或覆盖原始对话。`);
}
function mapRecord(r,cwd,rootMappings=[]){
  const m=require('./project-model.cjs');
  const globalMap=p=>{if(typeof p!=='string')return p;for(const mapping of [...rootMappings].sort((a,b)=>b.sourcePath.length-a.sourcePath.length)){const rel=m.relative(mapping.sourcePath,p);if(rel!==null)return (/^[a-z]:|^\\\\/i.test(mapping.targetPath)?path.win32:path.posix).join(mapping.targetPath,...rel.split('/').filter(Boolean));}return p;};
  const context=['session_meta','turn_context'].includes(r.type)?r.payload:r.type==='event_msg'?r.payload?.thread_settings:null;
  if(context){
    const old=context.cwd;
    if(typeof old==='string'){
      context.cwd=cwd;
      for(const key of ['workspace_roots','runtime_workspace_roots'])if(Array.isArray(context[key]))context[key]=context[key].map(p=>{const mapped=globalMap(p);return m.same(mapped,globalMap(old))?cwd:mapped;});
      const remap=p=>{const mapped=globalMap(p),base=globalMap(old);return typeof mapped==='string'&&(mapped===base||mapped.startsWith(base+'\\')||mapped.startsWith(base+'/'))?cwd+mapped.slice(base.length).replace(/\\/g,'/'):mapped;};
      for(const entries of [context.permission_profile?.file_system?.entries,context.file_system_sandbox_policy?.entries])if(Array.isArray(entries))for(const entry of entries)if(entry.path&&typeof entry.path.path==='string')entry.path.path=remap(entry.path.path);
    }
  }
  const environment=r.type==='world_state'&&r.payload?.state?.environments?.environments?.local;
  if(environment&&typeof environment.cwd==='string')environment.cwd=cwd;
  return r;
}
function relation(local,remote,rootMappings=[]) {
  if(!local) return 'new';
  // Conservative: unknown metadata changes remain conflicts, never strip execution state.
  const normalize=(text,mappings=[])=>text.trimEnd().split(/\r?\n/).map(line=>{
    try {const record=mapRecord(JSON.parse(line),'[local-project-path]',mappings);if(record.type==='session_meta')for(const k of ['project_id','projectId'])delete record.payload[k];return JSON.stringify(record);}catch{return line;}
  });
  const a=normalize(local),b=normalize(remote,rootMappings);
  const n=Math.min(a.length,b.length);
  for(let i=0;i<n;i++) if(a[i]!==b[i]) return 'conflict';
  return a.length===b.length?'identical':a.length<b.length?'grow':'ahead';
}
async function atomic(file,data) {
  await fs.mkdir(path.dirname(file),{recursive:true});
  const temp=`${file}.${uuid()}.tmp`;
  try {await fs.writeFile(temp,data,{flag:'wx'});await fs.rename(temp,file);} finally {await fs.rm(temp,{force:true});}
}
class Store {
  constructor(config) {
    this.config=config;
    if(config.type==='webdav') {
      const address=typeof config.url==='string'?config.url.trim():'';
      if(!address) throw Error('请填写 WebDAV 服务地址；坚果云可点击“使用坚果云地址”。');
      if(address.includes('\\') || /^[a-z]:/i.test(address)) throw Error('请填写完整的 HTTPS WebDAV 服务网址；本地文件夹请切换到“本地同步文件夹”。');
      let url;
      try {url=new URL(address);} catch {throw Error('WebDAV 地址格式不正确，请填写完整的 HTTPS 网址，例如 https://dav.jianguoyun.com/dav/ ，不要填写本地文件夹路径或带括号的链接。');}
      if(url.protocol!=='https:' || url.username || url.password) throw Error('WebDAV 必须使用 HTTPS，账号密码请单独输入');
      if(url.search || url.hash) throw Error('WebDAV 地址不能包含查询参数或 # 片段，请使用服务端提供的 WebDAV 目录地址。');
      this.url=url.href.replace(/\/+$/,'')+'/';
    } else if(!path.isAbsolute(config.directory || '')) throw Error('请选择绝对路径的同步库目录');
  }
  async request(key,method='GET',body,stream=false,extraHeaders={}) {
    const headers={Authorization:'Basic '+Buffer.from(`${this.config.username || ''}:${this.config.password || ''}`).toString('base64')};
    if(method==='PROPFIND') headers.Depth='1';
    const response=await fetch(this.url+key,{method,body,headers:{...headers,...extraHeaders},...(stream?{duplex:'half'}:{}),redirect:'error',signal:AbortSignal.timeout(method==='GET'||method==='PUT'?300000:30000)});
    if(!response.ok) {const e=Error(`WebDAV ${method}: HTTP ${response.status}`);e.status=response.status;throw e;}
    return response;
  }
  child(name) {
    if(!validId(name)) throw Error('无效目录名称');
    return new Store(this.config.type==='webdav'?{...this.config,url:this.url+name+'/'}:{...this.config,directory:path.join(this.config.directory,name)});
  }
  async ensure() {
    if(this.config.type!=='webdav'){await fs.mkdir(this.config.directory,{recursive:true});return;}
    try {await this.request('','MKCOL');}
    catch(e){if(e.status!==405)throw e;await this.request('','PROPFIND');}
  }
  async get(key) {
    if(this.config.type==='webdav') {
      const r=await this.request(key),chunks=[];let size=0;
      if(Number(r.headers.get('content-length'))>4*1024*1024){await r.body?.cancel();throw Error('元数据超过 4 MB 限制，请使用文件流接口读取会话');}
      if(!r.body)return '';
      for await(const chunk of r.body){size+=chunk.byteLength;if(size>4*1024*1024)throw Error('元数据超过 4 MB 限制，请使用文件流接口读取会话');chunks.push(Buffer.from(chunk));}
      return Buffer.concat(chunks,size).toString('utf8');
    }
    const f=path.join(this.config.directory,key);if((await fs.stat(f)).size>4*1024*1024) throw Error('元数据超过 4 MB 限制，请使用文件流接口读取会话');return fs.readFile(f,'utf8');
  }
  async getFile(key,target,options={}) {
    const temp=target+'.'+uuid()+'.tmp';let receipt;try{
      if(this.config.type==='webdav'){await fs.mkdir(path.dirname(temp),{recursive:true});receipt=await require('./file-transfer.cjs').transfer({url:this.url+key,headers:{Authorization:'Basic '+Buffer.from(`${this.config.username||''}:${this.config.password||''}`).toString('base64')},target:temp,maxBytes:MAX_SESSION_BYTES,stage:'下载会话',...options});}
      else await io.writeChunks(temp,io.chunks(path.join(this.config.directory,key)));
      if(receipt?.notModified)return receipt;
      await fs.rename(temp,target);return receipt;
    }finally{await fs.rm(temp,{force:true});}
  }
  async putFile(key,source,options={}) {
    if((await fs.stat(source)).size>MAX_SESSION_BYTES)throw Error('上传对象超过 512 MB 限制');
    if(this.config.type==='webdav')await require('./file-transfer.cjs').transfer({url:this.url+key,headers:{Authorization:'Basic '+Buffer.from(`${this.config.username||''}:${this.config.password||''}`).toString('base64')},source,maxBytes:MAX_SESSION_BYTES,stage:'上传会话',...options});
    else await io.copyAtomic(source,path.join(this.config.directory,key));
  }
  async put(key,data) {
    if(Buffer.byteLength(data)>MAX_SESSION_BYTES)throw Error('上传对象超过 512 MB 限制');
    if(this.config.type==='webdav') await this.request(key,'PUT',data);
    else await atomic(path.join(this.config.directory,key),data);
  }
  async list() {
    if(this.config.type!=='webdav') return fs.readdir(this.config.directory);
    const names=new Set(),visited=new Set();let key='',bytes=0;
    for(let page=0;page<128;page++){
      if(visited.has(key))throw Error('WebDAV 目录分页重复，无法确认完整清单');visited.add(key);
      const response=await this.request(key,'PROPFIND'),chunks=[];let pageBytes=0;
      for await(const b of response.body){pageBytes+=b.length;bytes+=b.length;if(pageBytes>8*1024*1024||bytes>64*1024*1024)throw Error('WebDAV 目录超过安全读取上限');chunks.push(Buffer.from(b));}
      const xml=Buffer.concat(chunks).toString('utf8');
      for(const m of xml.matchAll(/<(?:[\w-]+:)?href\b[^>]*>([^<]+)<\/(?:[\w-]+:)?href>/gi))names.add(decodeURIComponent(m[1].split('/').filter(Boolean).at(-1)||''));
      if(names.size>100000)throw Error('WebDAV 目录条目超过安全读取上限');
      const links=response.headers.get('link')||'',nextLinks=[...links.matchAll(/<([^>]+)>\s*((?:;\s*[^,<]*)*)/g)].filter(m=>/;\s*rel\s*=\s*(?:"[^"]*\bnext\b[^"]*"|next)(?:\s*;|\s*$)/i.test(m[2]));
      if(!nextLinks.length){if(/\bnext\b/i.test(links))throw Error('WebDAV 下一页链接无法识别');return [...names];}
      if(nextLinks.length!==1)throw Error('WebDAV 返回多个下一页链接');
      const base=new URL(this.url),next=new URL(nextLinks[0][1],this.url+key);
      if(next.origin!==base.origin||next.username||next.password||next.hash||decodeURIComponent(next.pathname)!==decodeURIComponent(base.pathname))throw Error('WebDAV 下一页地址不在当前目录，已停止读取');
      key=next.search;
    }
    throw Error('WebDAV 目录分页超过安全读取上限');
  }
  async test() {
    const key=`probe-${uuid()}.txt`,content=uuid();
    await this.put(key,content);
    try {if(await this.get(key)!==content) throw Error('读回校验失败');await this.list();}
    finally {if(this.config.type==='webdav') await this.request(key,'DELETE');else await fs.unlink(path.join(this.config.directory,key));}
    return '连接、上传、下载校验、列目录和清理测试通过';
  }
}
function validateFileLink(link){
  if(!link)return;
  if(!['git','webdav'].includes(link.kind)||typeof link.url!=='string'||link.url.length>2048)throw Error('项目文件同步配置无效');
  if(link.kind==='git')require('./git-workflow.cjs').validUrl(link.url);
  else{const u=new URL(link.url);if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash)throw Error('项目目录地址无效');}
}
async function publish(store,sessions,projectId,name,deviceId,fileSnapshot,fileLink,definition,onProgress=()=>{}) {
  if(!validId(projectId)||!validId(deviceId)) throw Error('项目或设备 ID 无效');
  const model=require('./project-model.cjs');if(definition)model.validateDefinition(definition);
  const objects=[];
  for(const s of sessions) {
    let digest,transport;
    if(s.file&&store.getFile){
      const temp=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'desk-publish-'));
      let stage='准备本地快照';const report=value=>onProgress({...value,detail:s.nativeName||s.title||s.id});
      const step=name=>{stage=name;report({stage});};
      try{step(stage);const snapshot=path.join(temp,'snapshot.jsonl'),verify=path.join(temp,'verify.jsonl'),before=await fs.stat(s.file);await io.copyAtomic(s.file,snapshot);const after=await fs.stat(s.file);if(before.size!==after.size||before.mtimeMs!==after.mtimeMs)throw Error('会话在发布期间变化，请停止任务后重试');step('校验本地快照');const read=await io.inspect(snapshot,{previewLimit:0,onProgress:report});if(read.id!==s.id||read.cwd!==s.cwd)throw Error('会话身份或目录已变化，请刷新');digest=read.digest;step('压缩与去重同步');transport=await require('./session-pack.cjs').publish(store,snapshot,temp,report);
      }catch(e){throw Error(`${stage}失败（${s.id}）：${e.message}`,{cause:e});
      }finally{await fs.rm(temp,{recursive:true,force:true});}
    }else{parse(s.raw);digest=hash(s.raw);const key='object-'+digest+'.jsonl';try{if(hash(await store.get(key))!==digest)throw Error('远端已有对象损坏');}catch(e){if(e.code!=='ENOENT'&&e.status!==404)throw e;await store.put(key,s.raw);}if(hash(await store.get(key))!==digest)throw Error('上传校验失败');}
    const workspace=definition?model.locate(s.cwd,definition.roots):undefined;
    if(definition&&!workspace)throw Error('对话不在已定义的目录中');
    objects.push({id:s.id,hash:digest,...transport,...(s.nativeName?{name:s.nativeName}:{}),...(workspace?{workspace}:{})});
  }
  const commit={schema:1,projectId,name,deviceId,id:uuid(),created:new Date().toISOString(),objects};
  if(definition){commit.schema=2;commit.definition=definition;}
  if(objects.some(o=>o.encoding))commit.schema=3;
  if(fileSnapshot)commit.fileSnapshot=fileSnapshot;
  if(fileLink){validateFileLink(fileLink);commit.fileLink={kind:fileLink.kind,url:fileLink.url};}
  onProgress({stage:'发布同步清单'});try{await store.put(`commit-${commit.id}.json`,JSON.stringify(commit));}catch(e){throw Error('发布同步清单失败：'+e.message,{cause:e});}return commit;
}
function validateCommit(c){
    if(![1,2,3].includes(c.schema) || !validId(c.id) || typeof c.created!=='string' || typeof c.name!=='string' || !validId(c.projectId) || !validId(c.deviceId) || !Array.isArray(c.objects) || c.objects.length>10000) throw Error('远端清单格式不兼容');
    for(const o of c.objects) if((o.name!==undefined&&(typeof o.name!=='string'||!o.name.trim()||o.name.length>200))||!validId(o.id)||!/^[a-f0-9]{64}$/.test(o.hash)) throw Error('远端对象标识无效');
    if(new Set(c.objects.map(o=>o.id)).size!==c.objects.length)throw Error('远端项目存在重复对话');
    for(const o of c.objects)if(o.encoding!==undefined&&(c.schema!==3||o.encoding!=='image-pack-v1'||!/^[a-f0-9]{64}$/.test(o.manifestHash||'')))throw Error('不支持的会话存储格式，请升级 Session Desk');
    if(c.schema===2||c.schema===3&&c.definition){const m=require('./project-model.cjs');m.validateDefinition(c.definition);for(const o of c.objects)m.validateWorkspace(o.workspace,c.definition);}
    validateFileLink(c.fileLink);
    if(c.fileSnapshot)require('./project-files.cjs').validate(c.fileSnapshot);
  return c;
}
async function catalog(store) {
  const journal=await require('./project-journal.cjs').load(store);if(journal)return [journal];
  const entries=[];const head=await require('./project-current.cjs').read(store);
  const keys=head.value?['current.json']:(await store.list()).filter(n=>/^commit-[a-f0-9-]+\.json$/.test(n));
  for(const key of keys) {
    const c=head.value||JSON.parse(await store.get(key));
    validateCommit(c);
    entries.push(c);
  }
  return entries.sort((a,b)=>require('./time-format.js').newest(a,b));
}
async function download(store,commit,localSessions,cache,onProgress=()=>{},{deferCompare=false,inspect=io.inspect}={}) {
  const rows=[];
  for(const o of commit.objects) {onProgress({stage:'下载与校验',current:rows.length,total:commit.objects.length,detail:o.name||o.id});
    const file=path.join(cache,o.hash+'.jsonl');await fs.mkdir(cache,{recursive:true});
    let cached=null;try{cached=await inspect(file,{previewLimit:0});}catch{}
    if(cached?.digest!==o.hash){cached=null;if(o.encoding)await require('./session-pack.cjs').restore(store,o,file,onProgress);else if(store.getFile)await store.getFile('object-'+o.hash+'.jsonl',file,{stage:'下载会话',onProgress:value=>onProgress({...value,detail:o.name||o.id})});else await atomic(file,await store.get('object-'+o.hash+'.jsonl'));}
    onProgress({stage:'校验下载内容',detail:o.name||o.id});const s=cached||await inspect(file,{previewLimit:0,onProgress:value=>onProgress({...value,detail:o.name||o.id})}).catch(e=>{throw Error('下载校验失败：'+e.message);});if(s.digest!==o.hash)throw Error('下载校验失败，停止应用');if(s.id!==o.id)throw Error('会话 ID 与清单不符');
    if(commit.definition){const m=require('./project-model.cjs');const sourceMap=Object.fromEntries(commit.definition.roots.map(r=>[r.id,r.sourcePath]));if(!m.same(m.targetPath(o.workspace,commit.definition,sourceMap),s.cwd))throw Error('清单中的工作目录与对话记录不一致');}
    const matches=localSessions.filter(x=>x.id===s.id);
    const status=matches.length>1?'conflict':deferCompare?(matches.length?'pending':'new'):await io.compare(matches[0],s);
    rows.push({id:s.id,title:o.name||s.title,remoteName:o.name||null,status,hash:o.hash,sourceCwd:s.cwd,workspace:o.workspace});
  }
  return rows;
}
function readEnv(text) {
  const result={};
  const allowed=new Set(['WEBDAV_URL','WEBDAV_USERNAME','WEBDAV_PASSWORD']);
  for(const line of text.split(/\r?\n/)) {
    const match=line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if(!match||!allowed.has(match[1])) continue;
    let value=match[2];if((value.startsWith('"')&&value.endsWith('"'))||(value.startsWith("'")&&value.endsWith("'"))) value=value.slice(1,-1);
    result[match[1]]=value;
  }
  if(!result.WEBDAV_URL||!result.WEBDAV_USERNAME||!result.WEBDAV_PASSWORD) throw Error('缺少 WEBDAV_URL、WEBDAV_USERNAME 或 WEBDAV_PASSWORD');
  return {type:'webdav',url:result.WEBDAV_URL,username:result.WEBDAV_USERNAME,password:result.WEBDAV_PASSWORD};
}
async function restoreNew(rows,cache,home,cwd) {
  if(!path.isAbsolute(home)||!path.isAbsolute(cwd))throw Error('恢复目录必须为绝对路径');
  const existing=await scan(home,{threadIds:rows.map(r=>r.id)});requireCompleteScan(existing,home,'停止恢复',rows.map(r=>r.id));
  const ids=new Set(existing.sessions.map(s=>s.id)),results=[];
  const dir=path.join(home,'sessions');
  await fs.mkdir(dir,{recursive:true});
  // Refuse symbolic links/junctions along the destination path.
  await require('./recovery.cjs').safePath(dir);
  for(const row of rows) {
    if(row.status!=='new'||ids.has(row.id)){results.push({id:row.id,status:'skipped'});continue;}
    if(!/^[a-f0-9]{64}$/.test(row.hash))throw Error('无效对象');
    const source=path.join(cache,row.hash+'.jsonl'),session=await io.inspect(source,{previewLimit:0}).catch(e=>{throw Error('暂存内容校验失败：'+e.message);});
    if(session.digest!==row.hash||session.id!==row.id)throw Error('暂存内容校验失败');
    const target=path.join(dir,'rollout-'+row.id+'.jsonl'),temp=path.join(dir,'.'+uuid()+'.tmp');
    try{await io.mapFile(source,temp,cwd);await fs.link(temp,target);}finally{await fs.rm(temp,{force:true});}
    ids.add(row.id);results.push({id:row.id,status:'imported'});
  }
  return results;
}
module.exports={validateCommit,MAX_SESSION_BYTES,parse,scan,relation,Store,publish,catalog,download,atomic,uuid,hash,readEnv,restoreNew,mapRecord,requireCompleteScan};

// Each project owns an independent folder; immutable commits are the discovery records.
async function initializeLibrary(store) {
  const library=store.child('SessionDesk');await library.ensure();
  const projects=library.child('projects');await projects.ensure();return projects;
}
async function publishProject(store,sessions,id,name,device,files,fileLink,definition,onProgress=()=>{},base={}) {
  onProgress({stage:'连接同步库'});
  const projects=await initializeLibrary(store),target=projects.child('p-'+id);
  await target.ensure();const manifest=files?await require('./project-files.cjs').upload(target,files):undefined;
  const legacy=require('./project-current.cjs').inheritLegacy(await catalog(target));
  const capture=Object.create(target);capture.put=async(key,data)=>{if(!key.startsWith('commit-'))return target.put(key,data);};
  const candidate=await publish(capture,sessions,id,name,device,manifest,fileLink,definition,onProgress);
  onProgress({stage:'合并完整清单并检查并发发布'});
  return {...await require('./project-journal.cjs').publish(target,candidate,base,legacy),library:true};
}
async function discoverProjects(store) {
  const projects=store.child('SessionDesk').child('projects');let names=[];
  try {names=await projects.list();}catch(e){if(e.status!==404&&e.code!=='ENOENT')throw e;}
  const result=[];
  for(const name of [...new Set(names)].filter(n=>/^p-[a-zA-Z0-9_-]{1,100}$/.test(n))) {
    for(const commit of [require('./project-current.cjs').inheritLegacy(await catalog(projects.child(name)))].filter(Boolean)) {
      if('p-'+commit.projectId!==name)throw Error('项目目录与版本身份不匹配');
      result.push({...commit,library:true});
    }
  }
  // Read older flat stores without moving or deleting their data.
  const flat=new Map();for(const c of await catalog(store)){if(!flat.has(c.projectId))flat.set(c.projectId,[]);flat.get(c.projectId).push(c);}for(const list of flat.values())if(!result.some(c=>c.projectId===list[0].projectId))result.push({...require('./project-current.cjs').inheritLegacy(list),library:false});
  return result.sort((a,b)=>require('./time-format.js').newest(a,b));
}
function projectStore(store,commit){return commit.library?store.child('SessionDesk').child('projects').child('p-'+commit.projectId):store;}
Object.assign(module.exports,{initializeLibrary,publishProject,discoverProjects,projectStore,seedScanCache,exportScanCache});
