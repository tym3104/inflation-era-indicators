// ローカル開発用サーバー（scripts/server.py）の配信範囲とCSRF対策の回帰テスト。
// 一時ディレクトリにダミーの .env / .git を置き、外部から読めないことを確かめる（実キーは使わない）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,copyFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const python=['python3','python'].find(c=>spawnSync(c,['--version']).status===0);
const scripts=fileURLToPath(new URL('../scripts/',import.meta.url));
const DUMMY='dummy-fred-value-not-a-key';

async function fixture(){
 const dir=await mkdtemp(join(tmpdir(),'econ-server-'));
 const put=async(p,c)=>{await mkdir(join(dir,p,'..'),{recursive:true});await writeFile(join(dir,p),c);};
 await mkdir(join(dir,'scripts'));
 for(const f of ['server.py','generate_analysis.py'])await copyFile(join(scripts,f),join(dir,'scripts',f));
 await put('.env',`FRED_API_KEY=${DUMMY}\n`);
 await put('.git/config','[core]\n');
 await put('.claude/settings.json','{}');
 await put('web/index.html','<!doctype html><title>dash</title>');
 await put('web/app.js','console.log(1)');
 await put('web/foundation/foundation.css','body{}');
 await put('web/.hidden','x');
 await put('data/manifest.json','{"mode":"fred","indicators":[{"key":"cpi","status":"ok"},{"key":"payems","status":"ok"}]}');
 await put('data/analysis/2026-09.json','{"month":"2026-09"}');
 await put('data/analysis/latest.json','{"month":"latest"}');
 await put('config/events.json','{"events":[]}');
 await put('config/indicators.json','{"indicators":[{"key":"cpi"},{"key":"payems"}]}');
 await put('outside/secret.json','{"leak":true}');
 return dir;
}

async function start(dir,args=[]){
 const port=20000+Math.floor(Math.random()*20000);
 const env={...process.env};delete env.ANTHROPIC_API_KEY;
 const proc=spawn(python,['-u',join(dir,'scripts','server.py'),String(port),...args],{env,stdio:['ignore','pipe','pipe']});
 await new Promise((ok,ng)=>{const t=setTimeout(()=>{proc.kill();ng(Error('server did not start'));},10000);proc.stdout.on('data',d=>{if(String(d).includes('Ctrl+C')){clearTimeout(t);ok();}});proc.on('exit',c=>ng(Error('exit '+c)));});
 return {port,proc};
}
// fetch は URL を正規化してしまうので、生のパスを送るため http.request を使う
import http from 'node:http';
function req(port,path,{method='GET',headers={}}={}){
 return new Promise((ok,ng)=>{const r=http.request({host:'127.0.0.1',port,path,method,headers:{Host:`localhost:${port}`,...headers}},res=>{let b='';res.on('data',d=>b+=d);res.on('end',()=>ok({status:res.statusCode,body:b}));});r.on('error',ng);r.end();});
}

for(const mode of [[],['--public']]){
 test(`server.py ${mode[0]||'local'}: only web/, data/, config/ are served; .env, .git and traversal are refused`,{skip:!python&&'python not installed'},async()=>{
  const dir=await fixture();const {port,proc}=await start(dir,mode);
  try{
   for(const p of ['/web/','/app.js','/foundation/foundation.css','/data/manifest.json','/config/events.json'])
    assert.equal((await req(port,p)).status,200,p);
   for(const p of ['/api/analysis?month=2026-09','/api/analysis'])assert.equal((await req(port,p)).status,mode.length?404:200,p);
   const evil=['/.env','/%2eenv','/%2Eenv','/.git/config','/%2egit/config','/%73cripts/server.py','/scripts/server.py','/.claude/settings.json',
    '/web/.hidden','/web/%2e%2e/.env','/data/%2e%2e/.env','/..%2f.env','/web/..%2f..%2f.env','/%2e%2e/%2e%2e/etc/passwd','/data/','/web/foundation/',
    '/outside/secret.json','/%252eenv','/%ff','/web\\..\\.env'];
   for(const p of evil){const r=await req(port,p);assert.notEqual(r.status,200,p);assert(!r.body.includes(DUMMY)&&!r.body.includes('[core]')&&!r.body.includes('leak'),p);}
   for(const m of ['../outside/secret','../../outside/secret','..%2F..%2Foutside%2Fsecret','2026-9','latest','2026-09.json']){
    const r=await req(port,`/api/analysis?month=${m}`);assert.notEqual(r.status,200,m);assert(!r.body.includes('leak'),m);
   }
  }finally{proc.kill();await rm(dir,{recursive:true,force:true});}
 });
}

test('server.py local: generation POST needs this server as Origin and Host (CSRF / DNS rebinding)',{skip:!python&&'python not installed'},async()=>{
 const dir=await fixture();const {port,proc}=await start(dir);
 try{
  const post=h=>req(port,'/api/analysis/generate',{method:'POST',headers:h});
  assert.equal((await post({Origin:'https://evil.example'})).status,403);
  assert.equal((await post({})).status,403,'no Origin');
  assert.equal((await post({Origin:'null'})).status,403);
  assert.equal((await post({Host:'evil.example',Origin:'http://evil.example'})).status,403);
  assert.equal((await post({Host:`evil.example:${port}`,Origin:`http://localhost:${port}`})).status,403,'rebinding Host');
  assert.equal((await req(port,'/web/',{headers:{Host:`evil.example:${port}`}})).status,403,'rebinding GET');
  // 正しいOriginはCSRFの関門を通過し、キー未設定の案内（400）に進む
  const ok=await post({Origin:`http://localhost:${port}`});assert.equal(ok.status,400);assert.match(ok.body,/no_api_key/);
 }finally{proc.kill();await rm(dir,{recursive:true,force:true});}
});

for(const mode of [[],['--public']]){
 test(`server.py ${mode[0]||'local'}: symlinks are judged by the file they finally open`,{skip:!python&&'python not installed'},async()=>{
  const dir=await fixture();
  const put=async(p,c)=>{await mkdir(join(dir,p,'..'),{recursive:true});await writeFile(join(dir,p),c);};
  const link=async(target,p)=>{await mkdir(join(dir,p,'..'),{recursive:true});await symlink(target,join(dir,p));};
  await put('web/.secret',DUMMY);
  await put('web/.private/a.txt',DUMMY);
  await put('data/analysis/.hidden.json',`{"leak":"${DUMMY}"}`);
  await link('.secret','web/linked.txt');
  await link('../.secret','web/sub/index.html');
  await link('.private','web/dirlink');
  await link('../outside/secret.json','web/out.json');
  await link('../../outside/secret.json','web/sub2/index.html');
  await link('loop-b','web/loop-a');await link('loop-a','web/loop-b');
  await link('index.html','web/loopdir/index.html');
  await link('missing.txt','web/dangling.txt');
  await link('app.js','web/alias.js');
  await link('../../../../.env','node_modules/chart.js/dist/chart.umd.js');
  await link('.hidden.json','data/analysis/index.json');
  await link('.hidden.json','data/analysis/2026-08.json');
  await link('../../outside/secret.json','data/analysis/2026-07.json');
  await link('2026-06.json','data/analysis/2026-06.json');
  const {port,proc}=await start(dir,mode);
  try{
   for(const p of ['/web/linked.txt','/linked.txt','/web/sub/','/web/sub','/web/sub/index.html','/web/dirlink/a.txt','/web/out.json','/web/sub2/','/web/loop-a','/web/loopdir/','/web/dangling.txt',
    '/vendor/chart.umd.js','/api/analysis/months','/api/analysis?month=2026-08','/api/analysis?month=2026-07','/api/analysis?month=2026-06']){
    const r=await req(port,p);assert.equal(r.status,404,p);assert(!r.body.includes(DUMMY)&&!r.body.includes('leak'),p);
   }
   // 許可範囲内の通常ファイルを指すリンクは従来どおり配信する
   const ok=await req(port,'/web/alias.js');assert.equal(ok.status,200);assert.equal(ok.body,'console.log(1)');
   // リンクでない通常の配布物・一覧は配信し、一覧が無いときは空配列を返す
   await rm(join(dir,'node_modules/chart.js/dist/chart.umd.js'));await put('node_modules/chart.js/dist/chart.umd.js','chart');
   assert.equal((await req(port,'/vendor/chart.umd.js')).body,'chart');
   await rm(join(dir,'data/analysis/index.json'));
   const months=async()=>JSON.parse((await req(port,'/api/analysis/months')).body);
   assert.deepEqual(await months(),mode.length?{status:'not_found'}:{months:[]});
   await put('data/analysis/index.json','{"months":["2026-09"]}');
   assert.deepEqual(await months(),mode.length?{status:'not_found'}:{months:['2026-09']});
  }finally{proc.kill();await rm(dir,{recursive:true,force:true});}
 });
}

test('server.py --public serves only the public build range of data/; local mode is unchanged',{skip:!python&&'python not installed'},async()=>{
 const dir=await fixture();
 const put=async(p,c)=>{await mkdir(join(dir,p,'..'),{recursive:true});await writeFile(join(dir,p),c);};
 await put('data/cpi.json','{"key":"cpi"}');
 await put('data/sp500_monthly.json','{"series":[{"date":"2026-09-01","value":12345}]}');
 await put('data/analysis/index.json','{"months":["2026-09"]}');
 await put('data/snapshots/index.json','{"snapshots":[]}');
 await put('data/snapshots/2026-09.json','{"snap":true}');
 await put('data/extra.json','{}');
 await symlink('sp500_monthly.json',join(dir,'data/payems.json')); // 公開対象の名前でも中身が非公開なら出さない
 const priv=['/data/analysis/2026-09.json','/data/analysis/latest.json','/data/analysis/index.json','/data/snapshots/index.json','/data/snapshots/2026-09.json','/data/extra.json','/data/payems.json'];
 const apis=['/api/analysis?month=2026-09','/api/analysis','/api/analysis/months'];
 const pub=await start(dir,['--public']);
 try{
  const sp=await req(pub.port,'/data/sp500_monthly.json');assert.equal(sp.status,200);
  assert.deepEqual(JSON.parse(sp.body),{series:[],source_url:'https://fred.stlouisfed.org/series/SP500',status:'external-link'});
  for(const p of [...priv,'/data/%61nalysis/2026-09.json','/data//analysis/2026-09.json','/data/%73p500_monthly.json']){
   const r=await req(pub.port,p);assert.equal(r.status,404,p);assert(!r.body.includes('12345'),p);
  }
  for(const p of ['/data/manifest.json','/data/cpi.json'])assert.equal((await req(pub.port,p)).status,200,p);
  for(const p of apis){const r=await req(pub.port,p);assert.equal(r.status,404,p);assert.deepEqual(JSON.parse(r.body),{status:'not_found'},p);}
 }finally{pub.proc.kill();}
 const local=await start(dir);
 try{
  for(const p of [...priv,...apis])assert.equal((await req(local.port,p)).status,200,p);
  assert.match((await req(local.port,'/data/sp500_monthly.json')).body,/12345/);
 }finally{local.proc.kill();await rm(dir,{recursive:true,force:true});}
});

test('server.py --public never serves data/ unless manifest.mode is "fred"; local mode is unchanged',{skip:!python&&'python not installed'},async()=>{
 const dir=await fixture();
 const paths=['/data/manifest.json','/data/cpi.json'],manifest=join(dir,'data/manifest.json');
 await writeFile(join(dir,'data/cpi.json'),'{"key":"cpi"}');
 const pub=await start(dir,['--public']);
 try{
  for(const p of paths)assert.equal((await req(pub.port,p)).status,200,p);
  // 起動後にサンプルへ差し替わった場合も止める
  for(const c of ['{"mode":"sample"}','{}','[]','broken']){
   await writeFile(manifest,c);
   for(const p of paths)assert.equal((await req(pub.port,p)).status,404,`${p} ${c}`);
  }
  await rm(manifest);assert.equal((await req(pub.port,'/data/cpi.json')).status,404,'no manifest');
  assert.equal((await req(pub.port,'/web/')).status,200);
 }finally{pub.proc.kill();}
 await writeFile(manifest,'{"mode":"sample"}');
 const local=await start(dir);
 try{for(const p of paths)assert.equal((await req(local.port,p)).status,200,p);}
 finally{local.proc.kill();await rm(dir,{recursive:true,force:true});}
});

test('server.py --public serves a series only when its manifest entry has status "ok" (stale sample left by a failed fetch)',{skip:!python&&'python not installed'},async()=>{
 const dir=await fixture();
 const manifest=c=>writeFile(join(dir,'data/manifest.json'),typeof c==='string'?c:JSON.stringify(c));
 await writeFile(join(dir,'data/cpi.json'),'{"key":"cpi"}');
 await writeFile(join(dir,'data/payems.json'),'{"key":"payems","stale":"sample"}');
 const mixed={mode:'fred',indicators:[{key:'cpi',status:'ok'},{key:'payems',status:'error'}]};
 await manifest(mixed);
 const pub=await start(dir,['--public']);
 const status=async p=>(await req(pub.port,p)).status;
 try{
  assert.equal(await status('/data/manifest.json'),200);
  assert.equal(await status('/data/cpi.json'),200);
  const r=await req(pub.port,'/data/payems.json');assert.equal(r.status,404);assert(!r.body.includes('stale'));
  // ok の指標名のリンクが error の系列を指す場合は、リンク解決後の名前で拒否する
  await rm(join(dir,'data/cpi.json'));await symlink('payems.json',join(dir,'data/cpi.json'));
  assert.equal(await status('/data/cpi.json'),404,'link to error series');
  await rm(join(dir,'data/cpi.json'));await writeFile(join(dir,'data/cpi.json'),'{"key":"cpi"}');
  // 項目が無い・status が無い・indicators の形が不正なら系列は出さない（manifest 自体は mode だけで判定）
  for(const indicators of [undefined,null,{},[],[null,'cpi'],[{key:'cpi'}],[{key:'payems',status:'ok'}]]){
   await manifest({mode:'fred',indicators});
   assert.equal(await status('/data/cpi.json'),404,JSON.stringify(indicators));
   assert.equal(await status('/data/manifest.json'),200,JSON.stringify(indicators));
  }
  await manifest('broken');assert.equal(await status('/data/cpi.json'),404,'broken manifest');
 }finally{pub.proc.kill();}
 await manifest(mixed);
 const local=await start(dir);
 try{assert.equal((await req(local.port,'/data/payems.json')).status,200,'local mode is unchanged');}
 finally{local.proc.kill();await rm(dir,{recursive:true,force:true});}
});
