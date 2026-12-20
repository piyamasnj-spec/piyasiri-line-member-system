import { stableKey, toArray } from './firebase-rest.mjs';
import { error, key } from './http.mjs';
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}
export function operation(root, scope, operationId, payload, perform) {
  key(operationId);
  const id = stableKey(`${scope}:${operationId}`),
    fingerprint = stableKey(JSON.stringify(canonical(payload)));
  const previous = root.secureOperations?.[id];
  if (previous) {
    if (previous.fingerprint !== fingerprint) throw error(409, 'idempotency_payload_mismatch');
    return {
      ...previous.result,
      replayed: true
    };
  }
  const now=Date.now();
  const tracksPoints = scope.startsWith('admin:') || scope.startsWith('redemption:');
  if (tracksPoints || scope.startsWith('sale-')) expirePoints(root,now);
  const result = perform();
  if (tracksPoints && result.transactionId) allocatePoints(root,result,now);
  root.secureOperations ||= {};
  root.secureOperations[id] = {
    fingerprint,
    result,
    completedAt: new Date().toISOString()
  };
  return result;
}
export function record(root, collection, id) {
  key(id);
  const matches = toArray(root[collection]).filter(x => x.id === id);
  if (matches.length !== 1) throw error(409, `${collection}_not_found_or_ambiguous`);
  if (root[collection][matches[0].firebaseKey].id !== id) throw error(409, `${collection}_identity_requires_reconciliation`);
  return root[collection][matches[0].firebaseKey];
}
export function memberByLine(root, subject) {
  const matches = toArray(root.customers).filter(x => x.lineUserId === subject);
  if (matches.length > 1) throw error(409, 'member_identity_ambiguous');
  if (matches[0] && root.customers[matches[0].firebaseKey].id !== matches[0].id) throw error(409, 'member_identity_requires_reconciliation');
  return matches[0] ? root.customers[matches[0].firebaseKey] : null;
}

// Only ledgers started from a verified zero balance use allocation tracking.
// Older accounts are never auto-migrated from a guessed opening balance.
function lotsFor(root, customerId) {
  return Object.values(root.transactions || {}).filter(t =>
    t.customerId === customerId && t.type === 'earn' && t.remainingPoints !== undefined
  ).sort((a,b) => Date.parse(a.expiresAt)-Date.parse(b.expiresAt) || a.id.localeCompare(b.id));
}
function requireLedger(ok) {
  if (!ok) throw error(409, 'point_ledger_requires_review');
}
function validateLots(lots, balance) {
  requireLedger(lots.every(t => Number.isSafeInteger(t.remainingPoints) && t.remainingPoints >= 0 &&
    t.remainingPoints <= t.points && (!t.expiresAt || Number.isFinite(Date.parse(t.expiresAt)))));
  requireLedger(lots.reduce((sum,t) => sum+t.remainingPoints,0) === balance);
}

// Membership days begin at midnight in Asia/Bangkok (UTC+07).
const bangkok = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Bangkok',year:'numeric',month:'2-digit',day:'2-digit'});
function joinDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/.test(value)) return;
  const day = value.slice(0,10), parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || new Date(day).toISOString().slice(0,10)!==day) return;
  return value.length===10 ? day : bangkok.format(parsed);
}
export function membershipCycle(joinedAt, now=Date.now()) {
  const day=joinDay(joinedAt);
  if (!Number.isFinite(now) || !day || day>bangkok.format(now) || (joinedAt.length>10 && Date.parse(joinedAt)>now)) return null;
  const suffix=day.slice(4);
  function anniversary(year) {
    const date=year+suffix;
    const clamped=suffix==='-02-29' && new Date(date).getUTCMonth()!==1 ? year+'-02-28' : date;
    return new Date(clamped+'T00:00:00+07:00').toISOString();
  }
  let year=Number(bangkok.format(now).slice(0,4));
  if (Date.parse(anniversary(year))>now) year--;
  return {start:anniversary(year),end:anniversary(year+1),first:anniversary(Number(day.slice(0,4))+1)};
}

function postExpiry(root,c,points,deadline,now,refundId='') {
  if (!points) return 0;
  const id='expiry-'+stableKey(JSON.stringify([c.id,deadline,refundId]));
  root.transactions ||= {};
  requireLedger(!root.transactions[id] && Number.isSafeInteger(points) && points>0 && points<=c.points);
  const before=c.points;
  c.points-=points;
  root.transactions[id]={id,customerId:c.id,type:'expiry',source:'expiry',status:'confirmed',
    operator:'system',date:new Date(now).toISOString(),expiresAt:deadline,points,before,totalPoints:c.points,
    ...(refundId ? {originalTransactionId:refundId} : {})};
  return 1;
}

export function expirePoints(root, now = Date.now(), onlyCustomer) {
  let count=0;
  for (const c of Object.values(root.customers || {})) {
    if (!c || (onlyCustomer && c.id!==onlyCustomer)) continue;
    const cycle=membershipCycle(c.joinedAt,now);
    if (!cycle) {
      c.expiryReview='joinedAt';
      delete c.pointsExpireAt;
      continue;
    }
    const due=c.pointsExpireAt || cycle.first;
    if (!Number.isFinite(Date.parse(due)) || Date.parse(due)>Date.parse(cycle.end) ||
        membershipCycle(c.joinedAt,Date.parse(due))?.start!==due) {
      c.expiryReview='cycle';
      continue;
    }
    if (Date.parse(due)<=now) {
      // A legacy balance with activity across an unrecorded boundary needs review.
      if (!c.pointsExpireAt && c.points && Object.values(root.transactions||{}).some(t=>
        t.customerId===c.id && (!Number.isFinite(Date.parse(t.date)) || Date.parse(t.date)>=Date.parse(due)))) {
        c.expiryReview='balance';
        continue;
      }
      count+=postExpiry(root,c,c.points,due,now);
      for (const lot of lotsFor(root,c.id)) lot.remainingPoints=0;
    }
    if (c.pointsExpireAt!==cycle.end) delete c.expiryNotifiedAt;
    delete c.expiryReview;
    c.pointsExpireAt=cycle.end;
  }
  return count;
}

function allocatePoints(root, result, now) {
  const entry = root.transactions?.[result.transactionId];
  if (!entry || !['earn','deduct','redeem','refund','sale_reversal'].includes(entry.type)) return;
  const c=record(root,'customers',entry.customerId);
  const cycle=!c.expiryReview && membershipCycle(c.joinedAt,now);
  if (entry.type==='earn' && cycle) {
    if (entry.source==='counter' && Date.parse(entry.date)<Date.parse(cycle.start))
      throw error(409,'purchase_already_expired');
    entry.expiresAt=c.pointsExpireAt;
  }
  if (cycle && entry.type==='sale_reversal' && Date.parse(record(root,'transactions',entry.reversalOf).date)<Date.parse(cycle.start))
    throw error(409,'sale_points_already_used');
  if (cycle && entry.type==='refund') {
    const held=record(root,'transactions',record(root,'redemptions',entry.redemptionId).transactionId);
    const old=membershipCycle(c.joinedAt,Date.parse(held.date));
    if (!old) throw error(409,'point_ledger_requires_review');
    if (old.end!==c.pointsExpireAt) {
      postExpiry(root,c,entry.points,old.end,Date.now(),entry.id);
      result.totalPoints=c.points;
      return;
    }
  }
  const lots = lotsFor(root,entry.customerId);
  if (!lots.length) {
    if (entry.type !== 'earn' || entry.before !== 0 || Object.values(root.transactions).some(t =>
        t !== entry && t.customerId === entry.customerId && t.points !== 0)) return;
  }
  const customer = record(root,'customers',entry.customerId);
  validateLots(lots,entry.before);
  let left = entry.points;
  requireLedger(Number.isSafeInteger(left) && left >= 0);
  if (entry.type === 'earn') {
    entry.remainingPoints = left;
    lots.push(entry);
  } else if (entry.type === 'refund') {
    const request = record(root,'redemptions',entry.redemptionId);
    const held = record(root,'transactions',request.transactionId);
    for (const part of held.allocations || []) {
      const lot = lots.find(t => t.id === part.id);
      requireLedger(lot && Number.isSafeInteger(part.points) && part.points > 0);
      lot.remainingPoints += part.points;
      left -= part.points;
    }
    requireLedger(left === 0);
  } else {
    const reversal = entry.type === 'sale_reversal';
    const sources = reversal ? lots.filter(t => t.id === entry.reversalOf) : lots;
    const allocations = [];
    for (const lot of sources) {
      const points = Math.min(lot.remainingPoints,left);
      if (!points) continue;
      allocations.push({id:lot.id,points});
      lot.remainingPoints -= points;
      left -= points;
      if (!left) break;
    }
    if (left) throw error(409, reversal ? 'sale_points_already_used' : 'insufficient_points');
    if (allocations.length) entry.allocations = allocations;
  }
  validateLots(lots,customer.points);

}
