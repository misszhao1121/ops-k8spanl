'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'gx-ops-test-'));
// 端口必须低于 Windows 动态端口起始值（默认 49152），否则会被系统临时出站连接抢占。
const port = 20000 + Math.floor(Math.random()*19000);
const base=`http://127.0.0.1:${port}`;
const child=spawn(process.execPath,[path.join(__dirname,'..','server.js')],{env:{...process.env,HOST:'127.0.0.1',PORT:String(port),DEMO_MODE:'1',SEED_DEMO:'1',DATA_DIR:tmp,AGENT_TOKEN:'test-agent-token-12345',MONITOR_ENABLED:'0'},stdio:'ignore'});
after(()=>{child.kill();fs.rmSync(tmp,{recursive:true,force:true});});
async function ready(){for(let i=0;i<40;i++){try{const r=await fetch(base+'/api/health');if(r.ok)return;}catch{}await new Promise(resolve=>setTimeout(resolve,100));}throw new Error('backend did not become ready');}
async function request(p,method='GET',data,token){const opts={method,headers:{}};if(data!==undefined){opts.headers['Content-Type']='application/json';opts.body=JSON.stringify(data);}if(token)opts.headers['Authorization']=`Bearer ${token}`;const r=await fetch(base+p,opts);const payload=await r.json();return {status:r.status,payload};}
test('API is healthy and demonstration dataset is available',async()=>{await ready();const r=await request('/api/dashboard');assert.equal(r.status,200);assert.equal(r.payload.serverCount,24);assert.equal(r.payload.online,23);const s=await request('/api/state');assert.equal(s.payload.templates.length,2);});
test('server CRUD, agent auth, alert lifecycle, rules, inspection, backups',async()=>{
  const newServer=await request('/api/servers','POST',{name:'api-test-host',ip:'10.99.99.9'});assert.equal(newServer.status,201);const id=newServer.payload.id;
  const badAgent=await request('/api/agent/report','POST',{id,cpu:50});assert.equal(badAgent.status,401);
  const updated=await request('/api/agent/report','POST',{id,cpu:95,memory:62,disk:33},'test-agent-token-12345');assert.equal(updated.status,200);
  const data=await request('/api/state');assert.equal(data.payload.servers.find(s=>s.id===id).cpu,95);assert.ok(data.payload.alerts.some(a=>a.serverId===id&&a.status==='open'));
  const a=await request('/api/alerts','POST',{title:'manual-test',message:'test',level:'critical'});assert.equal(a.status,201);
  const confirmed=await request('/api/alerts/'+a.payload.id,'PATCH',{status:'acknowledged'});assert.equal(confirmed.payload.status,'acknowledged');
  const resolved=await request('/api/alerts/'+a.payload.id,'PATCH',{status:'resolved'});assert.equal(resolved.payload.status,'resolved');
  const rule=await request('/api/rules','POST',{name:'测试规则',metric:'disk',threshold:93});assert.equal(rule.status,201);
  const inspected=await request('/api/inspections/run','POST');assert.ok(inspected.payload.findings.length>0);
  const backup=await request('/api/backups','POST');assert.equal(backup.status,201);assert.ok(backup.payload.size>0);
  const dl=await fetch(base+'/api/backups/'+backup.payload.id+'/download');assert.equal(dl.status,200);assert.ok((await dl.text()).includes('api-test-host'));
  const del=await request('/api/servers/'+id,'DELETE');assert.equal(del.status,200);
});
