// 复现：网关在客户端迁移前启动 → 迁移发生后轮换是否还写对位置
const fs=require('fs'),path=require('path'),os=require('os');
const ws=fs.mkdtempSync(path.join(os.tmpdir(),'rg-e2e-'));
process.env.WORKSPACE_DIR=ws;
process.env.TRAE_API_ENCRYPT_KEY='a'.repeat(64);
process.env.LOGS_DIR=path.join(ws,'logs');
process.env.SCHEDULER_ENABLED='false';
const oldDir=path.join(ws,'old-auth');
const newDir=path.join(ws,'new-auth');
fs.mkdirSync(oldDir,{recursive:true});
fs.mkdirSync(newDir,{recursive:true});
process.env.WB_AUTH_DIR=oldDir;                      // 启动时：客户端还在旧布局

const payload=(uid)=>({account:{uid,nickname:'n-'+uid.slice(0,4),uin:330109315551},auth:{accessToken:'at-'+uid,refreshToken:'rt-'+uid},accounts:[{uid,uin:330109315551}],allAccounts:[{uid,uin:330109315551}]});
fs.writeFileSync(path.join(oldDir,'workbuddy-desktop.info'),JSON.stringify(payload('uid-aaa')));
fs.writeFileSync(path.join(oldDir,'workbuddy-desktop.info.bak-bbbbbbbb'),JSON.stringify(payload('uid-bbb')));

const dir=require('../../src/jobs/rotate-auth-dir');
console.log('1) 启动时 authDir =', dir.authDir());
console.log('   发现账号 =', dir.discoverAccounts().map(a=>a.uid).join(','));

// ---- 模拟客户端升级并完成迁移：主文件复制到新目录 + 写 .migrated ----
fs.writeFileSync(path.join(newDir,'workbuddy-desktop.info'),fs.readFileSync(path.join(oldDir,'workbuddy-desktop.info')));
fs.writeFileSync(path.join(newDir,'workbuddy-desktop.info.migrated'),JSON.stringify({version:1,result:'copied'}));
fs.writeFileSync(path.join(newDir,'workbuddy-desktop.info.bak-bbbbbbbb'),JSON.stringify(payload('uid-bbb')));
delete process.env.WB_AUTH_DIR;                       // 走默认候选解析（模拟 GW 未显式指定）
// 让默认候选指向这两个临时目录
const variant=require('../../src/platform/variant');
const origDirs=variant.clientAuthDirs;
variant.clientAuthDirs=(pid)=>[newDir,oldDir];
variant.clientAuthDirInUse=(pid,exists)=>{
  const f=exists||((p)=>{try{return fs.statSync(p).isFile()}catch{return false}});
  const dirs=[newDir,oldDir];
  if(f(path.join(newDir,'workbuddy-desktop.info.migrated'))) return newDir;
  for(const d of dirs) if(f(path.join(d,'workbuddy-desktop.info'))) return d;
  return newDir;
};

console.log('2) 迁移后 authDir =', dir.authDir());
const acc=dir.discoverAccounts();
console.log('   发现账号 =', acc.map(a=>a.uid+'@'+path.basename(path.dirname(a.path))).join(' , '));

// ---- 验证 seed 写到新目录 ----
const seed=require('../../src/jobs/rotate-seed');
const store=require('../../src/credentials/store');
store.add({label:'wb-bbb',edition:'workbuddy',token:'t',refreshToken:'rt',userId:'uid-bbb',host:'https://copilot.tencent.com',userRegion:'cn',enabled:true,source:'test',expiredAt:new Date(Date.now()+30*864e5).toISOString(),lastRefreshAt:new Date().toISOString()},'test');
store.add({label:'wb-ccc',edition:'workbuddy',token:'t',refreshToken:'rt',userId:'uid-ccc',host:'https://copilot.tencent.com',userRegion:'cn',enabled:true,source:'test',expiredAt:new Date(Date.now()+30*864e5).toISOString(),lastRefreshAt:new Date().toISOString()},'test');
const r=seed.seedAll({force:true});
const newFiles=fs.readdirSync(newDir), oldFiles=fs.readdirSync(oldDir);
console.log('3) 种子写入新目录 =', r.ok.filter(x=>x.file.startsWith(newDir)).map(x=>path.basename(x.file)).join(' , ')||'(无)');
console.log('   种子误写旧目录 =', r.ok.filter(x=>x.file.startsWith(oldDir)).length);
console.log('   新目录文件:', newFiles.length, '旧目录文件:', oldFiles.length);
console.log('   authFile =', dir.authFile());
try { fs.rmSync(ws,{recursive:true,force:true,maxRetries:5,retryDelay:100}); } catch { console.log("   (临时目录清理跳过：SQLite 句柄仍持有)"); }
