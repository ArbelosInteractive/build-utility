import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Promotions } from './promotions.mjs';
import { createPromotionServer } from './http.mjs';
const key = 'test-only-hash-key-not-production-0123456789';
const now = Date.parse('2026-12-02T18:00:00Z');
const config = () => ({id:'test-event',code:'TSWLIVE',title:'Live gift',enabled:true,kind:'gift',percentOff:100,
  startsUtc:'2026-12-02T17:00:00Z',endsUtc:'2026-12-02T19:00:00Z',maximumClaims:2,
  rewardProductIds:['wrestler_test'],terms:'One per account.',apple:{appId:'12345',productId:'wrestler_test'},google:{productId:'wrestler_test'}});
function setup(t,c=config(),clock=()=>now) { const p = new Promotions(':memory:',key,clock); t.after(()=>p.close()); p.configure(c); return p; }
test('preview allocates nothing and reveals no platform code',t=>{
  const p=setup(t); const r=p.resolve('a','tswlive','apple');
  assert.equal(r.redemptionUrl,''); assert.equal(p.report()[0].reservations,0);
});
test('gift retries return the same code and never consume a second claim',t=>{
  const p=setup(t); p.importCodes('test-event','google',['CODE1','CODE2']);
  const a=p.resolve('a','TSWLIVE','google',true), b=p.resolve('a','TSWLIVE','google',true);
  assert.equal(a.claimId,b.claimId); assert.equal(a.redemptionUrl,b.redemptionUrl); assert.equal(p.report()[0].googleRemaining,1);
});
test('campaign cap applies across platforms, existing reservation still works',t=>{
  const p=setup(t,{...config(),maximumClaims:1}); p.importCodes('test-event','apple',['APPLE1']); p.importCodes('test-event','google',['GOOGLE1']);
  p.resolve('a','TSWLIVE','apple',true);
  assert.throws(()=>p.resolve('b','TSWLIVE','google',true),/All rewards/);
  assert.ok(p.resolve('a','TSWLIVE','apple',true).claimId);
});
test('empty pool rolls back the reservation',t=>{
  const p=setup(t); assert.throws(()=>p.resolve('a','TSWLIVE','apple',true),/No codes/);
  assert.equal(p.report()[0].reservations,0);
});
test('opening inclusive and closing exclusive use server time',t=>{
  let time=Date.parse(config().startsUtc)-1; const p=setup(t,config(),()=>time);
  assert.throws(()=>p.resolve('a','TSWLIVE','apple'),/not started/);
  time++; assert.equal(p.resolve('a','TSWLIVE','apple').campaignId,'test-event');
  time=Date.parse(config().endsUtc); assert.throws(()=>p.resolve('a','TSWLIVE','apple'),/ended/);
});
test('disabled and unknown campaigns do not allocate',t=>{
  const p=setup(t); p.setEnabled('test-event',false);
  assert.throws(()=>p.resolve('a','TSWLIVE','apple',true),/unavailable/);
  assert.throws(()=>p.resolve('a','WRONG','apple',true),/not found/);
  assert.equal(p.report()[0].reservations,0);
});
test('same account cannot claim on both platforms',t=>{
  const p=setup(t); p.importCodes('test-event','apple',['APPLE1']); p.resolve('a','TSWLIVE','apple',true);
  assert.throws(()=>p.resolve('a','TSWLIVE','google',true),/other platform/);
});
test('discount routes to configured product without consuming free codes',t=>{
  const c={...config(),kind:'discount',percentOff:25,google:{productId:'dlc_bundle_offer',regularProductId:'wrestler_test'}};
  const p=setup(t,c), r=p.resolve('a','TSWLIVE','google',true);
  assert.equal(r.action,'purchase'); assert.equal(r.productId,c.google.productId); assert.equal(r.redemptionUrl,'');
});
test('issued campaign cannot silently change rewards',t=>{
  const p=setup(t); p.importCodes('test-event','apple',['APPLE1']); p.resolve('a','TSWLIVE','apple',true);
  assert.throws(()=>p.configure({...config(),rewardProductIds:['other']}),/cannot change/);
});
test('rate limiting and malformed configuration fail closed',t=>{
  const p=setup(t); for(let i=0;i<20;i++) p.resolve('a','TSWLIVE','apple');
  assert.throws(()=>p.resolve('a','TSWLIVE','apple'),/Too many/);
  assert.throws(()=>p.configure({...config(),maximumClaims:-1}),/claim limit/);
  assert.throws(()=>p.importCodes('test-event','apple',['<bad>']),/raw platform code/);
});
test('platform codes cannot be reused in a second campaign',t=>{
  const p=setup(t); p.importCodes('test-event','apple',['APPLE1','apple1']);
  assert.equal(p.report()[0].appleRemaining,1);
  p.configure({...config(),id:'second-event',code:'SECOND'});
  assert.equal(p.importCodes('second-event','apple',['APPLE1']),0);
});
test('reservations persist across process restart and separate connections',()=>{
  const dir=mkdtempSync(join(tmpdir(),'dlc-promo-')); const path=join(dir,'db.sqlite');
  let p;
  try {
    p=new Promotions(path,key,()=>now); p.configure(config()); p.importCodes('test-event','apple',['APPLE1']);
    const first=p.resolve('a','TSWLIVE','apple',true); p.close();
    p=new Promotions(path,key,()=>now); assert.equal(p.resolve('a','TSWLIVE','apple',true).redemptionUrl,first.redemptionUrl);
    const other=new Promotions(path,key,()=>now);
    try { assert.throws(()=>other.resolve('b','TSWLIVE','apple',true),/No codes/); } finally {other.close();}
  } finally { p?.close(); rmSync(dir,{recursive:true,force:true}); }
});
test('HTTP derives account identity from authentication and rejects invalid requests',async t=>{
  const p=setup(t); p.importCodes('test-event','google',['GOOGLE1','GOOGLE2']);
  const server=createPromotionServer(p,async ticket=>ticket==='valid'?'actual-account':null);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const url=`http://127.0.0.1:${server.address().port}/promotions/claim`;
  const send=body=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await send({ticket:'bad',code:'TSWLIVE',platform:'google'})).status,401);
  assert.equal((await send(null)).status,400);
  const first=await (await send({ticket:'valid',account:'victim',code:'TSWLIVE',platform:'google'})).json();
  const second=await (await send({ticket:'valid',account:'other',code:'TSWLIVE',platform:'google'})).json();
  assert.equal(first.claimId,second.claimId); assert.equal(p.report()[0].reservations,1);
  assert.equal(p.db.prepare('SELECT account FROM claims').get().account,'actual-account');
});

test('verified completion binds account, platform, product and unique transaction; retries are idempotent',t=>{
  const p=setup(t); p.importCodes('test-event','google',['CODE1','CODE2']);
  const a=p.resolve('a','TSWLIVE','google',true), b=p.resolve('b','TSWLIVE','google',true);
  const receipt={account:'a',claimId:a.claimId,platform:'google',productId:'wrestler_test',transactionId:'verified-transaction'};
  assert.equal(p.status('a','test-event').state,'reserved');
  for(const override of [{account:'b'},{platform:'apple'},{productId:'wrong'}])
    assert.throws(()=>p.recordVerifiedRedemption({...receipt,...override}));
  const first=p.recordVerifiedRedemption(receipt);
  assert.equal(first.state,'redeemed');
  assert.deepEqual(p.recordVerifiedRedemption(receipt),first);
  assert.throws(()=>p.recordVerifiedRedemption({...receipt,account:'b',claimId:b.claimId}),/already completed/);
  assert.throws(()=>p.recordVerifiedRedemption({...receipt,transactionId:'second'}),/already completed/);
  assert.equal(p.report()[0].completed,1);
  assert.equal(p.status('stranger','test-event').state,'unclaimed');
});

test('completion survives restart and accepts delayed verified grants after expiry',()=>{
  const dir=mkdtempSync(join(tmpdir(),'dlc-redemption-')); const path=join(dir,'db.sqlite'); let p;
  try {
    p=new Promotions(path,key,()=>now); p.configure(config()); p.importCodes('test-event','apple',['APPLE1']);
    const {claimId}=p.resolve('a','TSWLIVE','apple',true); p.close();
    p=new Promotions(path,key,()=>now+86400000);
    p.recordVerifiedRedemption({account:'a',claimId,platform:'apple',productId:'wrestler_test',transactionId:'verified-late'});
    p.close(); p=new Promotions(path,key);
    assert.equal(p.status('a','test-event').state,'redeemed');
  } finally {p?.close();rmSync(dir,{recursive:true,force:true});}
});

test('HTTP status is account scoped and simultaneous retries reserve once',async t=>{
  const p=setup(t); p.importCodes('test-event','google',['CODE1','CODE2']);
  const server=createPromotionServer(p,async ticket=>ticket==='valid'?'a':ticket==='other'?'b':null);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const send=(route,body)=>fetch(`http://127.0.0.1:${server.address().port}/promotions/${route}`,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const results=await Promise.all(Array.from({length:8},async()=>{
    const response=await send('claim',{ticket:'valid',code:'TSWLIVE',platform:'google'});
    assert.equal(response.status,200);return response.json();
  }));
  assert.equal(new Set(results.map(r=>r.claimId)).size,1);
  const status=await (await send('status',{ticket:'other',account:'a',campaignId:'test-event'})).json();
  assert.equal(status.state,'unclaimed'); assert.equal(status.claimId,undefined);
  assert.equal((await send('status',{ticket:'bad',campaignId:'test-event'})).status,401);
  assert.equal((await send('complete',{ticket:'valid',claimId:results[0].claimId})).status,404);
});
