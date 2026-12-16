import { notifyRecord } from './send-line-message.mjs';
import { stableKey } from './lib/firebase-rest.mjs';
import { randomUUID } from 'node:crypto';
import { adminAuth, assertSessionInTransaction } from './lib/auth.mjs';
import { transaction, toArray } from './lib/firebase-rest.mjs';
import { operation, record } from './lib/operations.mjs';
import { json, failure, bodyOf, error, number, key } from './lib/http.mjs';
export function adminOperation(root, body, actor) {
  assertSessionInTransaction(root, actor);
  return operation(root, `admin:${actor.sub}`, key(body.operationId), body, () => {
    const {
        action
      } = body,
      date = new Date().toISOString();
    root.transactions ||= {};
    root.rewards ||= {};
    const operator = actor.operator || actor.sub;
    if (['approve','reject','reverse-sale','edit-member','promotion'].includes(action) && actor.owner !== true)
      throw error(403,'owner_required');
    if (action === 'promotion') {
      const {name,startDate,endDate} = body;
      if (typeof name !== 'string' || !name.trim() || name.length > 200 ||
          ![startDate,endDate].every(d=>/^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d))) ||
          endDate < startDate) throw error(400,'invalid_promotion');
      const id=randomUUID();
      root.promotions ||= {};
      root.promotions[id]={id,name:name.trim(),startDate,endDate,status:'ใช้งาน',operator,date};
      return {ok:true};
    }
    if (action === 'edit-member') {
      const c=record(root,'customers',body.id);
      const name=String(body.name||'').trim(), phone=String(body.phone||'').trim();
      if (!name || name.length>150 || !/^0\d{8,9}$/.test(phone)) throw error(400,'invalid_profile');
      if (toArray(root.customers).some(x=>x.id!==c.id && x.phone===phone)) throw error(409,'duplicate_phone');
      root.memberChanges ||= {};
      root.memberChanges[randomUUID()]={customerId:c.id,operator,date,oldName:c.name||'',oldPhone:c.phone||'',name,phone};
      Object.assign(c,{name,phone});
      return {ok:true};
    }
    if (action === 'reverse-sale') {
      const sale=record(root,'transactions',body.id);
      const reason=String(body.reason||'').trim().slice(0,300);
      if (!reason || sale.type!=='earn' || sale.status!=='confirmed' || !['counter','approved'].includes(sale.source) ||
          sale.reversedBy || Object.values(root.transactions).some(t=>t.reversalOf===sale.id))
        throw error(409,'sale_not_reversible');
      const c=record(root,'customers',sale.customerId);
      const before=number(c.points), points=number(sale.points,{integer:true}), amount=number(sale.amount,{min:1});
      if (before<points || number(c.totalSpend)<amount) throw error(409,'insufficient_points_or_spend');
      const id=randomUUID();
      c.points=before-points;
      c.totalSpend=Math.round((c.totalSpend-amount)*100)/100;
      sale.reversedBy=id;
      root.transactions[id]={id,customerId:c.id,type:'sale_reversal',status:'confirmed',date,
        reversalOf:sale.id,amount,points,before,totalPoints:c.points,operator,note:reason};
      return {ok:true,transactionId:id,totalPoints:c.points};
    }
    if (action === 'manual') {
      const customer = record(root, 'customers', body.id);
      const { direction, points, note = '' } = body;
      if (!actor.operator || !['add', 'deduct'].includes(direction) ||
          !Number.isSafeInteger(points) || points < 1 ||
          typeof note !== 'string' || note.length > 200) throw error(400, 'invalid_manual_entry');
      const before = number(customer.points ?? 0, { integer: true });
      const delta = direction === 'add' ? points : -points;
      if (before + delta < 0) throw error(409, 'insufficient_points');
      const totalPoints = number(before + delta, { integer: true });
      const id = randomUUID();
      const expiry = new Date(date);
      expiry.setUTCMonth(expiry.getUTCMonth() + 12);
      root.transactions[id] = {
        id, customerId: customer.id, type: delta > 0 ? 'earn' : 'deduct',
        source: 'manual', status: 'confirmed', points, before, totalPoints,
        date, note: note.trim(), operator: actor.operator,
        operatorRef: stableKey(actor.sid),
        ...(delta > 0 ? { expiresAt: expiry.toISOString() } : {})
      };
      customer.points = totalPoints;
      return { ok: true, transactionId: id, before, totalPoints, delta };
    }
    if (['approve', 'reject'].includes(action)) {
      const pending = record(root, 'pendingPurchases', body.id);
      if (pending.status && pending.status !== 'pending') throw error(409, 'purchase_already_final');
      if (action === 'reject') {
        Object.assign(pending, {
          status: 'rejected',
          reviewedAt: date,
          operator
        });
        return {
          ok: true
        };
      }
      const customer = record(root, 'customers', pending.customerId),
        amount = number(body.amount, {
          min: 1
        });
      const before = number(customer.points ?? 0);
      const points = Math.floor(amount / 100),
        id = randomUUID();
      customer.points = number(number(customer.points ?? 0) + points);
      customer.totalSpend = number(number(customer.totalSpend ?? 0) + amount);
      root.transactions[id] = {
        id,
        customerId: customer.id,
        type: 'earn',
        status: 'confirmed',
        amount,
        points,
        source:'approved', operator, before, totalPoints:customer.points,
        ref: pending.ref || '',
        proof: pending.proof || '',
        requestedAmount: pending.amount,
        approvedAmount: amount,
        adminNote: String(body.note || '').slice(0, 500),
        date,
        expiresAt: new Date(new Date(date).setMonth(new Date(date).getMonth() + 12)).toISOString()
      };
      Object.assign(pending, {
        status: 'approved',
        reviewedAt: date,
        transactionId: id,
        operator
      });
      return {
        ok: true,
        transactionId: id,
        points,
        totalPoints: customer.points
      };
    }
    if (action === 'counter-sale') {
      const purchaseDay = body.purchaseDay || '';
      const today = new Date(Date.now()+7*3600000).toISOString().slice(0,10);
      if (purchaseDay && (!/^\d{4}-\d{2}-\d{2}$/.test(purchaseDay) ||
          !Number.isFinite(Date.parse(purchaseDay)) || new Date(purchaseDay).toISOString().slice(0,10)!==purchaseDay ||
          purchaseDay>today)) throw error(400,'invalid_purchase_date');
      const effective = purchaseDay ? purchaseDay+'T12:00:00+07:00' : date;
      const expires = new Date(effective);
      expires.setUTCMonth(expires.getUTCMonth()+12);
      if (expires.getTime()<=Date.now()) throw error(409,'purchase_already_expired');
      const matches = toArray(root.customers).filter(c => c.phone === body.phone);
      if (matches.length !== 1) throw error(409, 'member_not_found_or_ambiguous');
      const customer = record(root, 'customers', matches[0].id),
        amount = number(body.amount, {
          min: 1
        }),
        points = Math.floor(amount / 100),
        id = randomUUID();
      if ((body.customerId && body.customerId!==customer.id) || customer.active===false || !Number.isSafeInteger(Math.round(amount*100)) || Math.round(amount*100)/100 !== amount)
        throw error(400,'invalid_sale');
      const before = number(customer.points ?? 0);
      customer.points = number(before + points);
      customer.totalSpend = number(Math.round((number(customer.totalSpend ?? 0) + amount)*100)/100);
      root.transactions[id] = {
        id, customerId: customer.id, type:'earn', status:'confirmed', amount, points,
        date:new Date(effective).toISOString(), recordedAt:date, source:'counter', operator, before, totalPoints:customer.points,
        note: 'บันทึกจากหน้าร้านด้วยเบอร์โทร',
        expiresAt: expires.toISOString()
      };
      return {
        ok: true,
        transactionId: id,
        points,
        totalPoints: customer.points
      };
    }
    if (action === 'reward-add') {
      const id = randomUUID(),
        r = body.reward || {};
      if (typeof r.name !== 'string' || !r.name.trim() || r.name.length > 200) throw error(400, 'invalid_reward');
      root.rewards[id] = {
        id,
        name: r.name.trim(),
        points: number(r.points, {
          min: 1
        }),
        stock: r.stock === '' ? '' : number(r.stock, {
          integer: true
        }),
        active: r.active === true,
        imageUrl: validImage(r.imageUrl),
        description: String(r.description || '').slice(0, 2000),
        createdAt: date,
        stockVersion: 0
      };
      return {
        ok: true,
        rewardId: id
      };
    }
    const reward = record(root, 'rewards', body.id);
    if (action === 'reward-image') reward.imageUrl = validImage(body.imageUrl);else if (action === 'reward-toggle') reward.active = reward.active === false;else if (action === 'reward-archive') {
      reward.active = false;
      reward.archived = true;
    } else throw error(400, 'unknown_action');
    reward.updatedAt = date;
    return {
      ok: true
    };
  });
}
function validImage(value) {
  const v = String(value || '').trim();
  if (v && !/^https:\/\//.test(v) && !/^[a-z0-9][a-z0-9._-]*\.(png|jpe?g|webp)$/i.test(v) && !/^assets\/rewards\/[a-zA-Z0-9_./-]+$/.test(v)) throw error(400, 'invalid_image_url');
  if (v.length > 2000) throw error(400, 'invalid_image_url');
  return v;
}
export function createAdminOperationsHandler({
  authenticate = adminAuth,
  notify = notifyRecord,
  tx = transaction
} = {}) {
  return async event => {
    try {
      if (event.httpMethod !== 'POST') throw error(405, 'method_not_allowed');
      const actor = await authenticate(event),
        body = bodyOf(event);
      const result = await tx(root => adminOperation(root, body, actor));
      if (body.action === 'manual' && process.env.LINE_NOTIFICATIONS_ENABLED === 'true') {
        try {
          const sent = await notify({
            type: result.delta > 0 ? 'approved_points' : 'deducted_points',
            id: result.transactionId
          }, { tx, actor });
          return json(200, { ...result, notified: sent.ok });
        } catch {
          return json(200, { ...result, notified: false });
        }
      }
      return json(200, result);
    } catch (e) {
      return failure(e);
    }
  };
}
export const handler = createAdminOperationsHandler();
