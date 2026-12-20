import { adminAuth, assertSessionInTransaction } from './lib/auth.mjs';
import { transaction, stableKey, databaseUrl } from './lib/firebase-rest.mjs';
import { record } from './lib/operations.mjs';
import { bodyOf, json, failure, error } from './lib/http.mjs';
export async function pushLineMessage(to, text, retryKey) {
  databaseUrl(); // Staging guard applies even to notification-only requests.
  if (process.env.LINE_NOTIFICATIONS_ENABLED !== 'true') return {
    ok: false,
    status: 'notifications_disabled'
  };
  // This branch only operates on staging. Never inherit the live OA token.
  const token = process.env.TEST_LINE_CHANNEL_ACCESS_TOKEN;
  if (!token || token === process.env.LINE_CHANNEL_ACCESS_TOKEN ||
      !/^U[a-f0-9]{32}$/.test(to || '') || to !== process.env.TEST_LINE_RECIPIENT_ID)
    throw error(403, 'test_notification_not_configured');
  const response = await fetch('https://api.line.me/v2/bot/message/push', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(retryKey ? {
        'X-Line-Retry-Key': retryKey
      } : {})
    },
    body: JSON.stringify({
      to,
      messages: [{
        type: 'text',
        text
      }]
    }),
    signal: AbortSignal.timeout(10_000)
  });
  return {
    ok: response.ok || response.status === 409 && !!response.headers.get('x-line-accepted-request-id')
  };
}
export async function notifyRecord(body, {
  tx = transaction,
  push = pushLineMessage,
  actor
} = {}) {
  if (!['redeem_requested','redeem_rejected','redeem_refunded','deducted_points', 'approved_points', 'redeem_completed', 'redeem_cancelled', 'points_expiring'].includes(body.type)) throw error(400, 'unknown_notification');
  if (push === pushLineMessage && process.env.LINE_NOTIFICATIONS_ENABLED !== 'true')
    return {ok:false,status:'notifications_disabled'};
  const expiry=body.type==='points_expiring';
  const job = await tx(root => {
    const member=expiry ? record(root,'customers',body.id) : null;
    if (expiry && (member.expiryReview || !member.points || !(Date.parse(member.pointsExpireAt)>Date.now()) ||
        member.notifiedCycle===member.pointsExpireAt)) return {sent:true};
    const hash=stableKey(body.type+':'+body.id+(expiry?':'+member.pointsExpireAt:'')),
      retryKey=hash.slice(0,8)+'-'+hash.slice(8,12)+'-4'+hash.slice(13,16)+'-8'+hash.slice(17,20)+'-'+hash.slice(20,32);
    if (actor) assertSessionInTransaction(root, actor);
    root.notificationJobs ||= {};
    const prior = root.notificationJobs[hash];
    if (prior?.sent) return {
      sent: true
    };
    // Persist the exact payload: retries must not change after balances change.
    const redemption = body.type.startsWith('redeem_');
    const item = member || record(root, redemption ? 'redemptions' : 'transactions', body.id),
      customer = member || record(root, 'customers', item.customerId);
    if (redemption && body.type !== 'redeem_' + item.status) throw error(409, 'notification_state_mismatch');
    if (!expiry && !redemption && (item.type !== (body.type === 'deducted_points' ? 'deduct' : 'earn') || ![undefined, 'confirmed'].includes(item.status))) throw error(409, 'notification_state_mismatch');
    if (!redemption && item.reversedBy) throw error(409,'notification_state_mismatch');
    const remaining = customer.points;
    if (prior) {
      if (prior.to !== customer.lineUserId ||
          (body.type === 'points_expiring' && prior.remaining !== remaining))
        throw error(409,'notification_requires_reconciliation');
      return {...prior,hash};
    }
    const labels = {
      redeem_requested:'รับคำขอแล้ว กันคะแนนไว้รอเจ้าของร้านอนุมัติ',
      redeem_completed:'อนุมัติการแลกแล้ว',
      redeem_rejected:'ไม่อนุมัติและคืนคะแนนแล้ว',
      redeem_cancelled:'ยกเลิกและคืนคะแนนแล้ว',
      redeem_refunded:'คืนคะแนนหลังอนุมัติแล้ว'
    };
    const text = redemption ? [labels[body.type],item.rewardName,item.points+' คะแนน','ใช้ได้ '+customer.points+' คะแนน'].join('\n') : body.type === 'deducted_points' ? `ร้านปิยสิริเคมีเกษตรหัก ${item.points} คะแนน คงเหลือหลังทำรายการ ${item.totalPoints} คะแนน` : body.type === 'approved_points' ? `ร้านปิยสิริเคมีเกษตรเพิ่มคะแนนให้แล้ว +${item.points} คะแนน\nคะแนนรวมปัจจุบัน: ${customer.points}` : body.type === 'points_expiring' ? `แจ้งเตือนแต้มใกล้หมดอายุ ${remaining} แต้ม วันที่ ${new Date(customer.pointsExpireAt).toLocaleDateString("th-TH",{timeZone:"Asia/Bangkok"})} เวลา 00:00 น.` : `${body.type === 'redeem_completed' ? 'จัดการคำขอแลกของเรียบร้อยแล้ว' : 'ยกเลิกคำขอแลกและคืนคะแนนแล้ว'}\nรายการ: ${item.rewardName}\nคะแนนรวมปัจจุบัน: ${customer.points}`;
    const next = {
      ...(body.type === 'points_expiring' ? {remaining,cycle:customer.pointsExpireAt} : {}),
      to: customer.lineUserId || '',
      text,
      retryKey,
      createdAt: new Date().toISOString()
    };
    root.notificationJobs[hash] = next;
    return {...next,hash};
  });
  if (job.sent) return {
    ok: true,
    replayed: true
  };
  // LINE only retains retry keys for 24h. Never blindly resend an ambiguous old delivery.
  if (Date.now() - Date.parse(job.createdAt) > 23 * 3600_000) throw error(409, 'notification_requires_reconciliation');
  const result = await push(job.to, job.text, job.retryKey);
  if (result.ok) await tx(root => {
    const hash=job.hash;
    root.notificationJobs[hash].sent = true;
    root.notificationJobs[hash].sentAt = new Date().toISOString();
    if (body.type === 'points_expiring') {
      const t = record(root, 'customers', body.id);
      if (t.pointsExpireAt!==job.cycle) return;
      t.notifiedCycle=job.cycle;
      t.expiryNotifiedAt = new Date().toISOString();
      t.expiryNotificationStatus = 'sent';
    }
  });
  return result;
}
export function createNotificationHandler({
  authenticate = adminAuth,
  tx = transaction,
  push = pushLineMessage
} = {}) {
  return async event => {
    try {
      if (event.httpMethod !== 'POST') throw error(405, 'method_not_allowed');
      const actor = await authenticate(event);
      return json(200, await notifyRecord(bodyOf(event), {
        tx,
        push,
        actor
      }));
    } catch (e) {
      return failure(e);
    }
  };
}
export const handler = createNotificationHandler();
