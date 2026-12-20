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
  const tracksPoints = scope.startsWith('admin:') || scope.startsWith('redemption:');
  if (tracksPoints) expirePoints(root);
  const result = perform();
  if (tracksPoints && result.transactionId) allocatePoints(root,result);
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
    t.remainingPoints <= t.points && Number.isFinite(Date.parse(t.expiresAt))));
  requireLedger(lots.reduce((sum,t) => sum+t.remainingPoints,0) === balance);
}

export function expirePoints(root, now = Date.now(), onlyCustomer) {
  let count = 0;
  const due = new Set(Object.values(root.transactions || {}).filter(t =>
    t.type === 'earn' && t.remainingPoints > 0 && Date.parse(t.expiresAt) <= now &&
    (!onlyCustomer || t.customerId === onlyCustomer)).map(t => t.customerId));
  for (const id of due) {
    const customer = record(root,'customers',id);
    const lots = lotsFor(root,id);
    validateLots(lots,customer.points);
    for (const lot of lots) {
      if (!lot.remainingPoints || Date.parse(lot.expiresAt) > now) continue;
      const points = lot.remainingPoints, before = customer.points;
      const txId = 'expiry-' + stableKey(JSON.stringify([id,lot.id,lot.expiryCount || 0]));
      requireLedger(!root.transactions[txId]);
      lot.remainingPoints = 0;
      lot.expiryCount = (lot.expiryCount || 0) + 1;
      customer.points -= points;
      root.transactions[txId] = {
        id:txId, customerId:id, type:'expiry', source:'expiry', status:'confirmed',
        originalTransactionId:lot.id, operator:'system', date:new Date(now).toISOString(),
        points, before, totalPoints:customer.points
      };
      count++;
    }
  }
  return count;
}

function allocatePoints(root, result) {
  const entry = root.transactions?.[result.transactionId];
  if (!entry || !['earn','deduct','redeem','refund','sale_reversal'].includes(entry.type)) return;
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
  // Returning a hold after its original deadline must not revive expired points.
  if (entry.type === 'refund' && expirePoints(root,Date.now(),customer.id))
    result.totalPoints = customer.points;
}
