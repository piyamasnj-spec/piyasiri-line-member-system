import test from 'node:test';
import assert from 'node:assert/strict';
import { createRewardRedemptionHandler } from '../netlify/functions/reward-redemption.mjs';
import { adminAuth, signSession, cookieName } from '../netlify/functions/lib/auth.mjs';
import { fixture, actor, admin, event, parsed } from './helpers.mjs';
const request = (overrides = {}) => ({
  action: 'request',
  rewardId: 'r',
  operationId: 'op-1',
  ...overrides
});
function setup(overrides = {}) {
  const f = fixture(overrides);
  const handler = createRewardRedemptionHandler({
    tx: f.tx,
    authenticateMember: async e => {
      if (e.headers.authorization !== 'Bearer fixture') throw Object.assign(new Error('invalid_line_identity'), {
        statusCode: 401
      });
      return actor;
    },
    authenticateAdmin: e => adminAuth(e, {
      read: f.read
    })
  });
  process.env.APP_ORIGIN = 'https://staging.example';
  process.env.ADMIN_SESSION_SECRET = 'test-only-session-key-'.repeat(3);
  const call = async body => parsed(await handler(event(body, {
    authorization: 'Bearer fixture'
  })));
  const manage = async body => parsed(await handler(event(body, {
    origin: process.env.APP_ORIGIN,
    cookie: `${cookieName}=${signSession(admin)}`
  })));
  return {
    f,
    handler,
    call,
    manage
  };
}
test('regression: anonymous normal redemption cannot deduct points', async () => {
  const {
    handler,
    f
  } = setup();
  const before = f.state;
  assert.equal((await handler(event(request()))).statusCode, 401);
  assert.deepEqual(f.state, before);
});
test('successful redemption commits points, stock, history and receipt together', async () => {
  const {
    call,
    f
  } = setup();
  const r = await call(request());
  assert.equal(r.status, 200);
  assert.equal(f.state.customers.m.points, 5);
  assert.equal(f.state.rewards.r.stock, 1);
  assert.equal(Object.keys(f.state.redemptions).length, 1);
  assert.equal(Object.keys(f.state.transactions).length, 1);
  assert.equal(Object.keys(f.state.secureOperations).length, 1);
  assert.deepEqual(f.state.unrelated, {
    preserved: true
  });
});
for (const [name, overrides] of [['insufficient points', {
  customers: {
    m: {
      id: 'm',
      lineUserId: actor.sub,
      points: 4
    }
  }
}], ['insufficient stock', {
  rewards: {
    r: {
      id: 'r',
      points: 5,
      stock: 0,
      active: true
    }
  }
}], ['inactive reward', {
  rewards: {
    r: {
      id: 'r',
      points: 5,
      stock: 2,
      active: false
    }
  }
}], ['invalid member', {
  customers: {}
}], ['invalid reward', {
  rewards: {}
}], ['corrupt points', {
  customers: {
    m: {
      id: 'm',
      lineUserId: actor.sub,
      points: 'NaN'
    }
  }
}]]) test(`${name} makes no changes`, async () => {
  const {
      call,
      f
    } = setup(overrides),
    before = f.state;
  const r = await call(request());
  assert.ok(r.status >= 400);
  assert.deepEqual(f.state, before);
});
test('member ID from request cannot impersonate another member', async () => {
  const {
    call,
    f
  } = setup();
  assert.equal((await call(request({
    memberId: 'someone-else'
  }))).status, 403);
  assert.equal(f.state.customers.m.points, 10);
});
for (const quantity of [0, -1, 1.5, 'bad', Number.MAX_SAFE_INTEGER]) test(`invalid or impossible quantity ${quantity} denied`, async () => {
  const {
    call,
    f
  } = setup();
  assert.ok((await call(request({
    quantity
  }))).status >= 400);
  assert.equal(f.state.customers.m.points, 10);
});
test('duplicate/retry/replay returns same receipt without deducting again', async () => {
  const {
    call,
    f
  } = setup();
  const a = await call(request()),
    b = await call(request());
  assert.equal(a.redemptionId, b.redemptionId);
  assert.equal(b.replayed, true);
  assert.equal(f.state.customers.m.points, 5);
});
test('same idempotency key with changed payload rejected', async () => {
  const {
    call,
    f
  } = setup();
  await call(request());
  assert.equal((await call(request({
    quantity: 2
  }))).status, 409);
  assert.equal(f.state.customers.m.points, 5);
});
test('double-click same key commits one receipt under contention', async () => {
  const {
    call,
    f
  } = setup();
  const r = await Promise.all([call(request()), call(request())]);
  assert.deepEqual(r.map(x => x.status), [200, 200]);
  assert.equal(r[0].redemptionId, r[1].redemptionId);
  assert.equal(Object.keys(f.state.redemptions).length, 1);
  assert.ok(f.conflicts > 0);
});
test('regression: simultaneous distinct operationIds cannot overspend points', async () => {
  const {
    call,
    f
  } = setup({
    customers: {
      m: {
        id: 'm',
        lineUserId: actor.sub,
        points: 5
      }
    }
  });
  const r = await Promise.all([call(request()), call(request({
    operationId: 'op-2'
  }))]);
  assert.deepEqual(r.map(x => x.status).sort(), [200, 409]);
  assert.equal(f.state.customers.m.points, 0);
  assert.equal(Object.keys(f.state.redemptions).length, 1);
});
test('simultaneous distinct members cannot oversell shared stock', async () => {
  const f = fixture({
    customers: {
      m: {
        id: 'm',
        lineUserId: 'one',
        points: 10
      },
      n: {
        id: 'n',
        lineUserId: 'two',
        points: 10
      }
    },
    rewards: {
      r: {
        id: 'r',
        points: 5,
        stock: 1,
        active: true
      }
    }
  });
  const handler = createRewardRedemptionHandler({
    tx: f.tx,
    authenticateMember: async e => ({
      role: 'member',
      sub: e.headers.subject
    })
  });
  const r = await Promise.all(['one', 'two'].map((subject, i) => handler(event(request({
    operationId: 'op-' + i
  }), {
    subject
  }))));
  assert.deepEqual(r.map(x => x.statusCode).sort(), [200, 409]);
  assert.equal(f.state.rewards.r.stock, 0);
  assert.equal(Object.keys(f.state.transactions).length, 1);
});
test('response loss after successful commit replays without a second debit', async () => {
  const {
    call,
    f
  } = setup();
  f.loseResponse();
  assert.equal((await call(request())).status, 503);
  const r = await call(request());
  assert.equal(r.status, 200);
  assert.equal(r.replayed, true);
  assert.equal(f.state.customers.m.points, 5);
  assert.equal(Object.keys(f.state.redemptions).length, 1);
});
test('failure before commit leaves neither debit nor redemption', async () => {
  const {
      call,
      f
    } = setup(),
    before = f.state;
  f.failWrite();
  assert.equal((await call(request())).status, 503);
  assert.deepEqual(f.state, before);
  assert.equal((await call(request())).status, 200);
});
test('anonymous cancellation denied, authorized cancellation refunds once', async () => {
  const {
    call,
    manage,
    handler,
    f
  } = setup();
  const r = await call(request());
  const b = {
    action: 'cancel',
    redemptionId: r.redemptionId
  };
  assert.equal((await handler(event(b, {
    origin: process.env.APP_ORIGIN
  }))).statusCode, 401);
  assert.equal((await manage(b)).status, 200);
  assert.equal((await manage(b)).status, 200);
  assert.equal(f.state.customers.m.points, 10);
  assert.equal(f.state.rewards.r.stock, 2);
  assert.equal(Object.keys(f.state.transactions).length, 2);
});
test('cancel/complete race permits only one final transition', async () => {
  const {
    call,
    manage,
    f
  } = setup();
  const r = await call(request());
  const results = await Promise.all(['complete', 'cancel'].map(action => manage({
    action,
    redemptionId: r.redemptionId
  })));
  assert.deepEqual(results.map(x => x.status).sort(), [200, 409]);
  const status = f.state.redemptions[r.redemptionId].status;
  assert.equal(f.state.customers.m.points, status === 'completed' ? 5 : 10);
  assert.equal(f.state.rewards.r.stock, status === 'completed' ? 1 : 2);
});
test('cancellation uses stored snapshot after reward price changes', async () => {
  const {
    call,
    manage,
    f
  } = setup();
  const r = await call(request());
  await f.tx(root => {
    root.rewards.r.points = 999;
  });
  await manage({
    action: 'cancel',
    redemptionId: r.redemptionId
  });
  assert.equal(f.state.customers.m.points, 10);
});
test('testMode requires service authentication and TEST namespace', async () => {
  const {
    handler,
    f
  } = setup();
  process.env.SHEET_SYNC_SECRET = 'fixture-service-only';
  const b = {
    ...request(),
    testMode: true,
    redemptionId: 'TEST-r',
    memberId: 'm'
  };
  assert.equal((await handler(event(b))).statusCode, 401);
  assert.equal((await handler(event(b, {
    'x-sheet-sync-secret': process.env.SHEET_SYNC_SECRET
  }))).statusCode, 400);
  assert.equal(f.state.customers.m.points, 10);
});
test('authorized TEST request/cancel keeps TEST IDs and snapshots; replay refunds once', async () => {
  const f = fixture({
    customers: {
      m: {
        id: 'TEST-m',
        points: 10
      }
    },
    rewards: {
      r: {
        id: 'TEST-r',
        points: 5,
        stock: 2,
        active: true,
        name: 'Test'
      }
    }
  });
  const h = createRewardRedemptionHandler({
    tx: f.tx
  });
  process.env.SHEET_SYNC_SECRET = 'fixture-service-only';
  const hdr = {
    'x-sheet-sync-secret': process.env.SHEET_SYNC_SECRET
  };
  const body = {
    testMode: true,
    memberId: 'TEST-m',
    rewardId: 'TEST-r',
    redemptionId: 'TEST-redemption',
    operationId: 'TEST-request'
  };
  const first = JSON.parse((await h(event(body, hdr))).body);
  assert.match(first.transactionId, /^TEST-POINTS-/);
  const cancel = {
    testMode: true,
    action: 'cancel',
    redemptionId: 'TEST-redemption'
  };
  const result = JSON.parse((await h(event(cancel, hdr))).body);
  assert.match(result.transactionId, /^TEST-REFUND-/);
  await h(event(cancel, hdr));
  assert.equal(f.state.customers.m.points, 10);
  assert.equal(f.state.rewards.r.stock, 2);
});
test('legacy cancellation without a stock snapshot fails closed, preserving data', async () => {
  const {
      manage,
      f
    } = setup({
      redemptions: {
        old: {
          id: 'old',
          customerId: 'm',
          rewardId: 'r',
          points: 5,
          status: 'requested'
        }
      }
    }),
    before = f.state;
  assert.equal((await manage({
    action: 'cancel',
    redemptionId: 'old'
  })).status, 409);
  assert.deepEqual(f.state, before);
});

import { redeem } from '../netlify/functions/reward-redemption.mjs';
import { adminOperation } from '../netlify/functions/admin-operations.mjs';
for (const action of ['reject','cancel','refund']) {
  test('owner settles hold exactly once: '+action, async()=>{
    const f=fixture();
    const {redemptionId}=await f.tx(root=>redeem(root,request(),actor));
    const manage=(action,operationId,user=admin)=>f.tx(root=>redeem(root,{action,operationId,redemptionId,reason:'test'},user));
    const pair=a=>Promise.all([manage(a,a+'1'),manage(a,a+'2')]);
    const row=()=>f.state.redemptions[redemptionId];
    assert.equal(f.state.transactions[row().transactionId].status,'held');
    await assert.rejects(manage(action,'staff',{...admin,owner:false}),/owner_required/);
    await assert.rejects(manage('refund','early'),/already_final/);
    if(action==='refund'){
      await pair('complete');
      assert.equal(row().approvedBy,admin.operator);
      assert.equal(f.state.customers.m.points,5);
      assert.equal(f.state.rewards.r.stock,1);
      await assert.rejects(manage('cancel','late'),/already_final/);
    }
    await pair(action);
    assert.equal(f.state.customers.m.points,10);
    assert.equal(f.state.rewards.r.stock,2);
    assert.equal(Object.keys(f.state.transactions).length,2);
    assert.equal(row().history[row().status].reason,'test');
    assert.equal(Object.keys(row().history).length,action==='refund'?3:2);
    await assert.rejects(manage('complete','again'),/already_final/);
  });
}
test('backdated counter sale, stale phone and single owner reversal',async()=>{
  const f=fixture();
  const run=(body,user=admin)=>f.tx(root=>adminOperation(root,body,user));
  const purchaseDay=new Date(Date.now()-86400000).toISOString().slice(0,10);
  const sale={operationId:'sale1',action:'counter-sale',phone:'0812345678',amount:299.99,purchaseDay};
  await assert.rejects(run({...sale,customerId:'wrong'}),/invalid_sale/);
  const {transactionId:id}=await run(sale,{...admin,owner:false});
  assert.equal(f.state.transactions[id].date.slice(0,10),purchaseDay);
  assert.equal(f.state.customers.m.points,12);
  const undo={operationId:'undo1',action:'reverse-sale',id,reason:'mistake'};
  await assert.rejects(run(undo,{...admin,owner:false}),/owner_required/);
  await run(undo);
  await assert.rejects(run({...undo,operationId:'undo2'}),/sale_not_reversible/);
  assert.equal(f.state.customers.m.points,10);
  assert.equal(f.state.customers.m.totalSpend,0);
  assert.equal(f.state.transactions[f.state.transactions[id].reversedBy].reversalOf,id);
});

import { expirePoints } from '../netlify/functions/lib/operations.mjs';
import { notifyRecord, pushLineMessage } from '../netlify/functions/send-line-message.mjs';
const ledgerFixture = () => {
  const f=fixture({customers:{m:{id:'m',joinedAt:new Date().toISOString(),phone:'0812345678',points:0,lineUserId:actor.sub}}});
  let sequence=0;
  const adjust=(points,direction='add')=>f.tx(root=>adminOperation(root,{
    action:'manual',id:'m',direction,points,operationId:'qa-'+(++sequence)
  },admin));
  return {f,adjust};
};
test('one anniversary for all credits and one concurrent expiry',async()=>{
  const {f,adjust}=ledgerFixture();
  const a=(await adjust(100)).transactionId;
  const b=(await adjust(50)).transactionId;
  await adjust(30,'deduct');
  const due=Date.parse(f.state.transactions[a].expiresAt);
  assert.equal(Date.parse(f.state.transactions[b].expiresAt),due);
  assert.equal(await f.tx(root=>expirePoints(root,due-1)),0);
  assert.equal(f.state.customers.m.points,120);
  const run=()=>f.tx(root=>expirePoints(root,due));
  const results=await Promise.all([run(),run()]);
  assert.equal(results[0]+results[1],1);
  assert.equal(f.state.customers.m.points,0);
  assert.equal(Object.values(f.state.transactions).filter(t=>t.type==='expiry').length,1);
  assert.ok(Date.parse(f.state.customers.m.pointsExpireAt)>due);
});
for (const decision of ['cancel','reject','refund']) {
  test('expired held points cannot return to usable balance on '+decision,async()=>{
    const {f,adjust}=ledgerFixture();
    const id=(await adjust(10)).transactionId;
    const {redemptionId}=await f.tx(root=>redeem(root,request(),actor));
    const settle=action=>f.tx(root=>redeem(root,{action,redemptionId,reason:'QA',operationId:'qa-'+action},admin));
    if(decision==='refund') await settle('complete');
    await f.tx(root=>{root.customers.m.joinedAt='2019-01-01';root.customers.m.pointsExpireAt='2019-12-31T17:00:00.000Z';root.transactions[root.redemptions[redemptionId].transactionId].date='2019-05-01T00:00:00Z'});
    const result=await settle(decision);
    assert.equal(result.totalPoints,0);
    await settle(decision);
    assert.equal(f.state.customers.m.points,0);
    assert.equal(f.state.rewards.r.stock,2);
    assert.equal(Object.values(f.state.transactions).filter(t=>t.type==='expiry').reduce((s,t)=>s+t.points,0),10);
  });
}
test('reversed and spent credits do not expire twice; legacy credits stay unmodified', async()=>{
  const {f,adjust}=ledgerFixture();
  const sale=await f.tx(root=>adminOperation(root,{operationId:'s',action:'counter-sale',phone:'0812345678',amount:500},admin));
  await f.tx(root=>adminOperation(root,{operationId:'r',action:'reverse-sale',id:sale.transactionId,reason:'mistake'},admin));
  await adjust(8);
  await adjust(8,'deduct');
  assert.equal(await f.tx(root=>expirePoints(root,Date.UTC(2099,0,1))),0);
  const legacy={transactions:{x:{id:'x',customerId:'m',type:'earn',points:20,expiresAt:'2001-01-01'}}};
  assert.equal(expirePoints(legacy),0);
});
test('expiry notification reports only remaining points, suppressed after consumption',async()=>{
  const {f,adjust}=ledgerFixture();
  const id=(await adjust(30)).transactionId;
  await adjust(10,'deduct');
  const sent=[];
  const send=()=>notifyRecord({type:'points_expiring',id:'m'},{tx:f.tx,push:async(to,text)=>{sent.push(text);return {ok:false}}});
  await send();
  assert.match(sent[0],/20 แต้ม/);
  await adjust(20,'deduct');
  await send();
  assert.equal(sent.length,1);
});
test('preview refuses live channel or unrelated recipient before network',async()=>{
  const old={...process.env};
  try{
    Object.assign(process.env,{FIREBASE_DATABASE_URL:'https://synthetic-staging.firebaseio.com',
      LINE_NOTIFICATIONS_ENABLED:'true',LINE_CHANNEL_ACCESS_TOKEN:'fixture-only',
      TEST_LINE_CHANNEL_ACCESS_TOKEN:'fixture-only',TEST_LINE_RECIPIENT_ID:actor.sub});
    await assert.rejects(pushLineMessage(actor.sub,'test'),/test_notification_not_configured/);
    process.env.TEST_LINE_CHANNEL_ACCESS_TOKEN='different-test';
    await assert.rejects(pushLineMessage('U'+'c'.repeat(32),'test'),/test_notification_not_configured/);
  }finally{
    for(const k of Object.keys(process.env))if(!(k in old))delete process.env[k];
    Object.assign(process.env,old);
  }
});

import {membershipCycle} from '../netlify/functions/lib/operations.mjs';
test('Bangkok anniversary is midnight, including UTC day rollover and leap years',()=>{
  const at=Date.parse('2026-04-30T17:00:00Z');
  const joined='2025-04-30T17:30:00Z';
  assert.equal(membershipCycle(joined,at-1).end,'2026-04-30T17:00:00.000Z');
  assert.equal(membershipCycle(joined,at).end,'2027-04-30T17:00:00.000Z');
  assert.equal(membershipCycle('2024-02-29',Date.parse('2025-01-01')).end,'2025-02-27T17:00:00.000Z');
  assert.equal(membershipCycle('2024-02-29',Date.parse('2028-01-01')).end,'2028-02-28T17:00:00.000Z');
});
test('legacy balance expires once, same member starts a new year without extending on purchase',()=>{
  const m={id:'m',code:'MB-99',points:90,joinedAt:'2024-05-01'};
  const root={customers:{m}};
  const at=Date.parse('2025-04-30T17:00:00Z');
  assert.equal(expirePoints(root,at-1),0);
  assert.equal(expirePoints(root,at),1);
  assert.equal(m.points,0);
  assert.equal(m.code,'MB-99');
  assert.equal(expirePoints(root,at),0);
  m.points=7;
  assert.equal(expirePoints(root,at+86400000),0);
  assert.equal(m.points,7);
  assert.equal(expirePoints(root,Date.parse('2026-04-30T17:00:00Z')),1);
  assert.deepEqual(Object.values(root.transactions).map(t=>t.points),[90,7]);
});
test('unverified dates and ambiguous legacy balances are flagged, never debited',()=>{
  for(const joinedAt of [undefined,null,'','2023-02-29','01/02/2020','2020-01-01T12:00:00','2099-12-01','2020-01-01']){
    const m={id:'m',points:30,joinedAt};
    const root={customers:{m},transactions:{old:{customerId:'m',date:'2025-05-01',type:'earn',points:30}}};
    assert.equal(expirePoints(root,Date.parse('2026-05-01')),0);
    assert.ok(m.expiryReview);
    assert.equal(m.points,30);
  }
});
test('counter credits use full hundreds and a shared deadline even with backdating',async()=>{
  const {f}=ledgerFixture();
  const now=new Date(Date.now()+7*3600000);
  const day=offset=>new Date(now.getTime()-offset*86400000).toISOString().slice(0,10);
  await f.tx(root=>{root.customers.m.joinedAt=day(30)});
  for(const [i,amount] of [199.99,200,399.99].entries()){
    await f.tx(root=>adminOperation(root,{action:'counter-sale',phone:'0812345678',amount,operationId:'sale-'+i,purchaseDay:day(3-i)},admin));
  }
  const m=f.state.customers.m;
  assert.equal(m.points,6);
  assert.equal(m.pointsExpireAt,membershipCycle(day(30)).end);
  assert.ok(Object.values(f.state.transactions).every(t=>t.expiresAt===m.pointsExpireAt));
});

test('previous-cycle sale rejected and current cycle accepts full hundreds only',async()=>{
  const {f}=ledgerFixture();
  const today=new Date(Date.now()+7*3600000).toISOString().slice(0,10);
  const prior=new Date(Date.now()+7*3600000-86400000).toISOString().slice(0,10);
  await f.tx(root=>{root.customers.m.joinedAt=String(+today.slice(0,4)-4)+today.slice(4)});
  const sale=(purchaseDay,amount)=>f.tx(root=>adminOperation(root,{action:'counter-sale',operationId:'cycle-'+amount,phone:'0812345678',amount,purchaseDay},admin));
  await assert.rejects(sale(prior,200),/purchase_already_expired/);
  await sale(today,100);
  assert.equal(f.state.customers.m.points,1);
});
