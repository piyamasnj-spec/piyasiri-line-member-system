import { lineAuth, adminAuth } from './lib/auth.mjs';
import { firebaseRead, toArray } from './lib/firebase-rest.mjs';
import { memberByLine, expirePoints } from './lib/operations.mjs';
import { json, error, failure } from './lib/http.mjs';
// Keep internal notes, bill details and audit fields out of customer history.
const pick = fields => entry => Object.fromEntries(
  fields.filter(key => Object.hasOwn(entry, key)).map(key => [key, entry[key]])
);
export function selectMemberState(root, actor) {
  const promotions = toArray(root.promotions).map(({id,name,startDate,endDate,status,description})=>({code:id,name,startDate,endDate,status,description}));
  const names = ['customers', 'transactions', 'pendingPurchases', 'redemptions', 'rewards'];
  if (actor.role === 'admin') return {owner:actor.owner===true,promotions,...Object.fromEntries(names.map(n => [n, toArray(root[n]).filter(item => n === 'pendingPurchases' ? !item.status || item.status === 'pending' : n === 'rewards' ? !item.archived : true)]))};
  const member = memberByLine(root, actor.sub);
  return {
    promotions,
    customers: member ? [member] : [],
    transactions: toArray(root.transactions)
      .filter(t => member && t.customerId === member.id)
      .map(pick(['id','customerId','date','type','status','points','expiresAt','reversedBy','remainingPoints'])),
    pendingPurchases: [],
    redemptions: toArray(root.redemptions).filter(t => member && t.customerId === member.id)
      .map(pick(['id','customerId','rewardId','rewardName','date','points','status'])),
    rewards: toArray(root.rewards).filter(r => r.active !== false && !r.archived)
  };
}
export function createMemberStateHandler({
  authenticate = lineAuth,
  authenticateAdmin = adminAuth,
  read = firebaseRead
} = {}) {
  return async event => {
    try {
      if (event.httpMethod !== 'GET') throw error(405, 'method_not_allowed');
      const actor = event.queryStringParameters?.admin === 'true' ? await authenticateAdmin(event) : await authenticate(event);
      // A single snapshot keeps balances and ledgers consistent; only selectMemberState
      // is serialized, never security/session/operation records from the root.
      const root = (await read('')).value || {};
      // Read-only projection until the next atomic write or scheduled sweep.
      if (actor.role === 'admin') expirePoints(root);
      else {
        const member = memberByLine(root,actor.sub);
        if (member) expirePoints(root, Date.now(), member.id);
      }
      return json(200, {
        ok: true,
        state: selectMemberState(root, actor)
      });
    } catch (e) {
      return failure(e);
    }
  };
}
export const handler = createMemberStateHandler();
