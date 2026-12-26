// Bonus: Web Push notifications for wickets. VAPID keys come from env or are generated once
// and stored in the database, so every instance (and every restart) uses the same keys.
import webpush from 'web-push';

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
      if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) {
        throw Object.assign(new Error('invalid push subscription'), { status: 400 });
      }
      await store.savePushSubscription(matchId, { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
    },
    unsubscribe: (endpoint) => store.deletePushSubscription(endpoint),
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
            .then(() => { sent += 1; })
            .catch((err) => {
              if (err.statusCode === 404 || err.statusCode === 410) return store.deletePushSubscription(s.endpoint);
              log.warn?.(`[push] send failed ${err.statusCode || err.message}`);
              return null;
            }),
        ),
      );
      return sent;
    },
  };
}
