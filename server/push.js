// Bonus: Web Push notifications for wickets. VAPID keys come from env or are generated once
// and stored in the database, so every instance (and every restart) uses the same keys.
import webpush from 'web-push';

// Only real browser push services: the server must never POST to an arbitrary URL.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/, /^web\.push\.apple\.com$/, /\.push\.apple\.com$/];
const b64len = (s) => (typeof s === 'string' && /^[A-Za-z0-9_-]+=*$/.test(s) ? Buffer.from(s, 'base64url').length : -1);

export function validSubscription(sub) {
  if (!sub || typeof sub.endpoint !== 'string' || sub.endpoint.length > 1000) return false;
  let url;
  try { url = new URL(sub.endpoint); } catch { return false; }
  if (url.protocol !== 'https:' || !PUSH_HOSTS.some((re) => re.test(url.hostname))) return false;
  return b64len(sub.keys?.p256dh) === 65 && b64len(sub.keys?.auth) === 16;
}

export async function createPush({ store, config, log = console }) {
  let keys = null;
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    keys = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  } else {
    keys = (await store.kvGet('vapid')) || (await store.kvSetIfAbsent('vapid', webpush.generateVAPIDKeys()));
  }
  webpush.setVapidDetails(config.vapidSubject, keys.publicKey, keys.privateKey);

  return {
    publicKey: keys.publicKey,
    async subscribe(matchId, sub) {
      if (!validSubscription(sub)) throw Object.assign(new Error('invalid push subscription'), { status: 400, code: 'invalid_subscription' });
      await store.savePushSubscription(matchId, { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
    },
    unsubscribe: (endpoint) => store.deletePushSubscription(endpoint),
    /** Sends a test alert to one stored subscription so a fan can confirm alerts reach them. */
    async sendTest(endpoint) {
      const sub = await store.pushSubscriptionByEndpoint(endpoint);
      if (!sub) throw Object.assign(new Error('subscription not found'), { status: 404, code: 'subscription_not_found' });
      const payload = JSON.stringify({ title: 'Krikbuzz wicket alerts are on 🏏', body: "We'll ping you the moment a wicket falls.", url: '/', tag: 'krikbuzz-test' });
      const r = await webpush.sendNotification(sub, payload, { TTL: 60 });
      log.info?.(`[push] test alert accepted by ${new URL(endpoint).host} (HTTP ${r?.statusCode})`);
      return { sent: true };
    },
    async notifyWicket(ball) {
      const subs = await store.pushSubscriptions(ball.matchId);
      if (!subs.length) return 0;
      const payload = JSON.stringify({
        title: `WICKET! ${ball.dismissed} is out`,
        body: `${ball.battingTeam} ${ball.score.runs}/${ball.score.wickets} (${ball.score.overs}) — ${ball.bowler} strikes`,
        url: `/?match=${ball.matchId}`,
        tag: `wicket-${ball.matchId}-${ball.seq}`,
      });
      let sent = 0;
      await Promise.all(
        subs.map((s) =>
          webpush
            .sendNotification(s, payload, { TTL: 60 })
            .then((r) => { sent += 1; log.info?.(`[push] wicket alert accepted by ${new URL(s.endpoint).host} (HTTP ${r?.statusCode})`); })
            .catch((err) => {
              if (err.statusCode === 404 || err.statusCode === 410) return store.deletePushSubscription(s.endpoint);
              log.warn?.(`[push] send failed ${err.statusCode || err.message}`);
              return null;
            }),
        ),
      );
      log.info?.(`[push] wicket alert for seq ${ball.seq}: sent to ${sent}/${subs.length} subscribers`);
      return sent;
    },
  };
}
