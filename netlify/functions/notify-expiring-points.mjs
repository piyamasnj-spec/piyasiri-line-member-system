import { expirePoints } from './lib/operations.mjs';
import { transaction, toArray } from './lib/firebase-rest.mjs';
import { notifyRecord } from './send-line-message.mjs';

// Netlify scheduled functions are not callable through the public function URL.
// Keep config.schedule: removing it would require explicit caller authorization.
export default async function handler() {
  const now = Date.now(),
    end = now + 30 * 24 * 3600_000;
  const { expired, transactions } = await transaction(root => ({
    expired: expirePoints(root, now), transactions: toArray(root.transactions)
  }));
  const targets = transactions.filter(t => t.type === 'earn' && !t.reversedBy && t.remainingPoints > 0 && (!t.status || t.status === 'confirmed') && !t.expiryNotifiedAt && Date.parse(t.expiresAt) >= now && Date.parse(t.expiresAt) <= end);
  let sent = 0, failed = 0;
  for (const item of targets) {
    if (process.env.LINE_NOTIFICATIONS_ENABLED !== 'true') break;
    const result = await notifyRecord({
      type: 'points_expiring',
      id: item.id
    }).catch(() => ({ok:false}));
    if (result.ok && !result.replayed) sent++;
    else if (!result.ok) failed++;
  }
  return new Response(JSON.stringify({
    ok: true,
    sent, failed, expired
  }), {
    headers: {
      'Content-Type': 'application/json'
    }
  });
}
export const config = {
  schedule: '@daily'
};
