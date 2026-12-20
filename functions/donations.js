// ─────────────────────────────────────────────────────────────
// ART FOR CURE — IN-HOUSE DONATIONS (Stripe, charity account)
//
//   createDonationCheckout  (callable)  donate.html → Stripe Checkout
//   stripeWebhook           (https)     Stripe → records donations,
//                                       sends receipts, tracks refunds
//                                       and monthly-gift cancellations
//
// Secrets (set once, see setup notes):
//   STRIPE_SECRET_KEY      the charity Stripe account's secret key (sk_live_…)
//   STRIPE_WEBHOOK_SECRET  the webhook endpoint's signing secret (whsec_…)
//
// Talks to Stripe's REST API with fetch, so no extra npm package is needed.
// ─────────────────────────────────────────────────────────────
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');
const sgMail = require('@sendgrid/mail');
const crypto = require('crypto');

const STRIPE_SECRET_KEY = defineSecret('STRIPE_SECRET_KEY');
const STRIPE_WEBHOOK_SECRET = defineSecret('STRIPE_WEBHOOK_SECRET');
const SENDGRID_KEY = defineSecret('SENDGRID_KEY');

const REGION = 'europe-west2';
const FROM_EMAIL = 'belinda@artforcure.org.uk';
const FROM_NAME = 'Belinda - Art for Cure';
const ALERT_EMAIL = 'alex@artforcure.org.uk';
const CHARITY_NO = '1175161';
const PINK = '#D30582';
const DONATE_URL = 'https://submit.artforcure.org.uk/donate.html';
const STRIPE_VERSION = '2024-06-20';
// Gift Aid declaration wording (based on HMRC's model online declaration). Stored with each donation.
const GIFT_AID_VERSION = 'GA-2026-12';
const giftAidText = (amountStr) =>
  `I want to Gift Aid my donation of ${amountStr} and any donations I make in the future or have made in the past 4 years to Art for Cure (registered charity ${CHARITY_NO}). ` +
  `I am a UK taxpayer and understand that if I pay less Income Tax and/or Capital Gains Tax than the amount of Gift Aid claimed on all my donations in that tax year it is my responsibility to pay any difference.`;

const htmlEsc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const gbp = pence => '£' + (pence / 100).toFixed(2);
const clean = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

// ── Stripe REST helpers ──
function formEncode(obj, prefix, out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') formEncode(v, key, out);
    else out.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(v)));
  }
  return out.join('&');
}
async function stripe(method, path, params) {
  const res = await fetch('https://api.stripe.com/v1/' + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + STRIPE_SECRET_KEY.value(),
      'Content-Type': 'application/x-www-form-urlencoded',
      'Stripe-Version': STRIPE_VERSION,
    },
    body: params ? formEncode(params) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error('Stripe: ' + (data.error && data.error.message || res.status));
  return data;
}
// Stripe-Signature: t=timestamp,v1=hex(HMAC_SHA256(secret, `${t}.${rawBody}`))
function verifyStripeSignature(rawBody, header, secret) {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map(p => p.split('=')).filter(p => p.length === 2).map(([k, v]) => [k, v]));
  const sigs = header.split(',').filter(p => p.startsWith('v1=')).map(p => p.slice(3));
  const t = parts.t;
  if (!t || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 600) return false; // 10-minute tolerance
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return sigs.some(s => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}

// ─────────────────────────────────────────
// CALLABLE: start a donation → returns a Stripe Checkout URL
// ─────────────────────────────────────────
exports.createDonationCheckout = onCall(
  { region: REGION, secrets: [STRIPE_SECRET_KEY], invoker: 'public' },
  async (request) => {
    const d = request.data || {};
    // Bots: honeypot filled or submitted implausibly fast → pretend nothing happened
    if (d.website || Number(d.elapsedMs) < 2500) throw new HttpsError('invalid-argument', 'Please try again.');

    const pounds = Math.round(Number(d.amount) * 100) / 100;
    if (!isFinite(pounds) || pounds < 2 || pounds > 10000) throw new HttpsError('invalid-argument', 'Please choose an amount between £2 and £10,000.');
    const amountPence = Math.round(pounds * 100);
    const frequency = d.frequency === 'monthly' ? 'monthly' : 'once';
    const firstName = clean(d.firstName, 35), lastName = clean(d.lastName, 35);
    const email = clean(d.email, 200).toLowerCase();
    if (!firstName || !lastName) throw new HttpsError('invalid-argument', 'Please enter your first name and surname.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpsError('invalid-argument', 'Please enter a valid email address.');
    const giftAid = d.giftAid === true;
    const intent = {
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      amountPence, frequency, firstName, lastName, email,
      title: clean(d.title, 4),
      giftFor: clean(d.giftFor, 200),
      marketingOptIn: d.marketingOptIn === true,
      giftAid, status: 'started',
    };
    if (giftAid) {
      const house = clean(d.house, 40), line1 = clean(d.addressLine1, 100), town = clean(d.town, 60);
      const postcode = clean(d.postcode, 10).toUpperCase();
      const country = clean(d.country || 'United Kingdom', 40);
      if (!house || !postcode) throw new HttpsError('invalid-argument', 'For Gift Aid, please enter your house name or number and your postcode.');
      if (d.giftAidConfirmed !== true) throw new HttpsError('invalid-argument', 'Please tick the Gift Aid declaration, or untick Gift Aid.');
      intent.giftAidDeclaration = {
        house, addressLine1: line1, town, postcode, country,
        version: GIFT_AID_VERSION,
        text: giftAidText(gbp(amountPence) + (frequency === 'monthly' ? ' a month' : '')),
        declaredAt: new Date().toISOString(),
      };
    }

    const db = admin.firestore();
    const ref = await db.collection('donationIntents').add(intent);
    const meta = { intentId: ref.id };
    const productName = frequency === 'monthly' ? 'Monthly donation to Art for Cure' : 'Donation to Art for Cure';
    const params = {
      mode: frequency === 'monthly' ? 'subscription' : 'payment',
      customer_email: email,
      success_url: DONATE_URL + '?thanks=1&session={CHECKOUT_SESSION_ID}',
      cancel_url: DONATE_URL + '?cancelled=1',
      client_reference_id: ref.id,
      metadata: meta,
      submit_type: frequency === 'monthly' ? undefined : 'donate',
      line_items: { 0: { quantity: 1, price_data: {
        currency: 'gbp', unit_amount: amountPence,
        product_data: { name: productName },
        ...(frequency === 'monthly' ? { recurring: { interval: 'month' } } : {}),
      } } },
    };
    if (frequency === 'monthly') params.subscription_data = { metadata: meta, description: productName };
    else params.payment_intent_data = { metadata: meta, description: productName };
    const session = await stripe('POST', 'checkout/sessions', params);
    await ref.update({ checkoutSessionId: session.id });
    return { url: session.url };
  }
);

// ─────────────────────────────────────────
// Record one received payment (idempotent on paymentKey)
// ─────────────────────────────────────────
async function recordDonation({ paymentKey, intentId, amountPence, paidAt, paymentIntent, subscriptionId, kind }) {
  const db = admin.firestore();
  const docRef = db.collection('donations').doc(paymentKey);
  if ((await docRef.get()).exists) return null;            // already recorded (Stripe retries)
  const intentSnap = intentId ? await db.collection('donationIntents').doc(intentId).get() : null;
  const it = intentSnap && intentSnap.exists ? intentSnap.data() : {};
  const donation = {
    date: paidAt.toISOString().slice(0, 10),
    paidAt: paidAt.toISOString(),
    amountPence, amount: amountPence / 100,
    frequency: it.frequency || (subscriptionId ? 'monthly' : 'once'),
    kind,                                                   // 'one-off' | 'monthly-first' | 'monthly-repeat'
    title: it.title || '', firstName: it.firstName || '', lastName: it.lastName || '', email: it.email || '',
    giftFor: it.giftFor || '', marketingOptIn: !!it.marketingOptIn,
    giftAid: !!it.giftAid, giftAidDeclaration: it.giftAidDeclaration || null,
    giftAidClaimedAt: null,
    intentId: intentId || '', paymentIntent: paymentIntent || '', subscriptionId: subscriptionId || '',
    refundedPence: 0, status: 'paid', source: 'stripe',
  };
  await docRef.set(donation);
  if (intentSnap && intentSnap.exists) await intentSnap.ref.update({ status: 'paid', lastPaidAt: donation.paidAt, subscriptionId: subscriptionId || admin.firestore.FieldValue.delete() });
  return donation;
}

async function sendReceipt(donation) {
  if (!donation || !donation.email) return;
  sgMail.setApiKey(SENDGRID_KEY.value());
  const monthly = donation.frequency === 'monthly';
  const first = donation.kind !== 'monthly-repeat';
  const amt = gbp(donation.amountPence);
  const ga = donation.giftAid
    ? `<p>Because you've chosen <strong>Gift Aid</strong>, we can claim an extra ${gbp(Math.round(donation.amountPence * 0.25))} from HMRC at no cost to you. Please let us know if you change your name or address, or stop paying enough UK tax.</p>`
    : '';
  const cancel = monthly ? `<p style="font-size:13px;color:#6e5c64">To change or cancel your monthly gift at any time, just reply to this email.</p>` : '';
  const html = `<!DOCTYPE html><html><body style="margin:0;background:#faf8f9;font-family:'Century Gothic',CenturyGothic,AppleGothic,sans-serif;color:#251a1f">
    <div style="max-width:560px;margin:32px auto;background:#fff;border:1px solid #e6dfe3;border-radius:12px;overflow:hidden">
      <div style="padding:24px;text-align:center;border-bottom:1px solid #e6dfe3"><img src="https://submit.artforcure.org.uk/AFC1.png" alt="Art for Cure" height="56"></div>
      <div style="padding:28px 32px;font-size:15px;line-height:1.7">
        <p>Dear ${htmlEsc(donation.firstName)},</p>
        <p>${first ? `Thank you so much for your ${monthly ? 'monthly ' : ''}donation of <strong>${amt}</strong> to Art for Cure.` : `Thank you — your monthly donation of <strong>${amt}</strong> to Art for Cure has been received.`}
           Your generosity makes a real difference to our work.</p>
        ${ga}
        <table style="width:100%;font-size:14px;border-collapse:collapse;margin:16px 0">
          <tr><td style="padding:6px 0;color:#6e5c64">Amount</td><td style="text-align:right">${amt}${monthly ? ' a month' : ''}</td></tr>
          <tr><td style="padding:6px 0;color:#6e5c64">Date</td><td style="text-align:right">${new Date(donation.paidAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}</td></tr>
          ${donation.giftFor ? `<tr><td style="padding:6px 0;color:#6e5c64">Your gift is for</td><td style="text-align:right">${htmlEsc(donation.giftFor)}</td></tr>` : ''}
          <tr><td style="padding:6px 0;color:#6e5c64">Gift Aid</td><td style="text-align:right">${donation.giftAid ? 'Yes' : 'No'}</td></tr>
        </table>
        ${cancel}
        <p>With heartfelt thanks,<br>Belinda Gray MBE<br>Founder, Art for Cure</p>
      </div>
      <div style="padding:14px 32px;background:${PINK};color:#fff;font-size:12px;text-align:center">Art for Cure · Registered charity ${CHARITY_NO} · Bredfield House, Bredfield, Woodbridge, Suffolk, IP13 6AA</div>
    </div></body></html>`;
  try {
    await sgMail.send({ to: donation.email, from: { email: FROM_EMAIL, name: FROM_NAME },
      subject: first ? 'Thank you for your donation to Art for Cure' : 'Your monthly donation to Art for Cure', html });
  } catch (e) { console.error('Donation receipt email failed:', e.response ? e.response.body : e); }
  if (first) {
    try {
      await sgMail.send({ to: ALERT_EMAIL, from: { email: FROM_EMAIL, name: FROM_NAME },
        subject: `New ${monthly ? 'monthly ' : ''}donation — ${amt} from ${donation.firstName} ${donation.lastName}`,
        html: `<p><strong>${htmlEsc(donation.firstName)} ${htmlEsc(donation.lastName)}</strong> (${htmlEsc(donation.email)}) donated <strong>${amt}${monthly ? ' a month' : ''}</strong>${donation.giftAid ? ' with Gift Aid' : ''}.${donation.giftFor ? ' For: ' + htmlEsc(donation.giftFor) + '.' : ''}</p><p>See the 📊 Sales tab in the portal for all donations.</p>` });
    } catch (e) { console.error('Donation alert email failed:', e.response ? e.response.body : e); }
  }
}

// ─────────────────────────────────────────
// WEBHOOK: Stripe → us
// Events to enable on the endpoint: checkout.session.completed, invoice.paid,
// charge.refunded, customer.subscription.deleted
// ─────────────────────────────────────────
exports.stripeWebhook = onRequest(
  { region: REGION, secrets: [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, SENDGRID_KEY], invoker: 'public' },
  async (req, res) => {
    if (req.method !== 'POST') { res.status(405).send('Method not allowed'); return; }
    const raw = req.rawBody ? req.rawBody.toString('utf8') : '';
    if (!verifyStripeSignature(raw, req.get('stripe-signature'), STRIPE_WEBHOOK_SECRET.value())) {
      console.warn('stripeWebhook: bad signature'); res.status(400).send('Bad signature'); return;
    }
    let event;
    try { event = JSON.parse(raw); } catch (e) { res.status(400).send('Bad JSON'); return; }
    const obj = event.data && event.data.object || {};
    const db = admin.firestore();
    try {
      if (event.type === 'checkout.session.completed' && obj.mode === 'payment' && obj.payment_status === 'paid') {
        const intentId = (obj.metadata && obj.metadata.intentId) || obj.client_reference_id;
        const pi = typeof obj.payment_intent === 'string' ? obj.payment_intent : (obj.payment_intent && obj.payment_intent.id);
        const don = await recordDonation({ paymentKey: pi || obj.id, intentId, amountPence: obj.amount_total,
          paidAt: new Date((obj.created || Date.now() / 1000) * 1000), paymentIntent: pi, kind: 'one-off' });
        await sendReceipt(don);
      }
      else if (event.type === 'invoice.paid' && obj.amount_paid > 0) {
        // Monthly gifts (first payment and every renewal). Field names differ by Stripe API version.
        const subMeta = (obj.subscription_details && obj.subscription_details.metadata)
          || (obj.parent && obj.parent.subscription_details && obj.parent.subscription_details.metadata) || {};
        const subscriptionId = (typeof obj.subscription === 'string' ? obj.subscription : obj.subscription && obj.subscription.id)
          || (obj.parent && obj.parent.subscription_details && obj.parent.subscription_details.subscription) || '';
        let intentId = subMeta.intentId;
        if (!intentId && subscriptionId) {                    // fall back to the subscription's own metadata
          const sub = await stripe('GET', 'subscriptions/' + subscriptionId);
          intentId = sub.metadata && sub.metadata.intentId;
        }
        if (!intentId) { console.log('stripeWebhook: invoice not from a donation, ignored', obj.id); res.json({ received: true }); return; }
        const pi = (typeof obj.payment_intent === 'string' ? obj.payment_intent : '')
          || (obj.payments && obj.payments.data && obj.payments.data[0] && obj.payments.data[0].payment && obj.payments.data[0].payment.payment_intent) || '';
        const paidTs = (obj.status_transitions && obj.status_transitions.paid_at) || obj.created;
        const don = await recordDonation({ paymentKey: obj.id, intentId, amountPence: obj.amount_paid,
          paidAt: new Date(paidTs * 1000), paymentIntent: pi, subscriptionId,
          kind: obj.billing_reason === 'subscription_create' ? 'monthly-first' : 'monthly-repeat' });
        await sendReceipt(don);
      }
      else if (event.type === 'charge.refunded') {
        const pi = typeof obj.payment_intent === 'string' ? obj.payment_intent : '';
        if (pi) {
          const snap = await db.collection('donations').where('paymentIntent', '==', pi).limit(1).get();
          if (!snap.empty) {
            const refunded = obj.amount_refunded || 0;
            await snap.docs[0].ref.update({ refundedPence: refunded, status: refunded >= obj.amount ? 'refunded' : 'part-refunded',
              refundedAt: new Date().toISOString() });
          } else console.log('stripeWebhook: refund for unknown payment', pi);
        }
      }
      else if (event.type === 'customer.subscription.deleted') {
        const intentId = obj.metadata && obj.metadata.intentId;
        if (intentId) await db.collection('donationIntents').doc(intentId).set({ status: 'cancelled', cancelledAt: new Date().toISOString() }, { merge: true });
      }
      res.json({ received: true });
    } catch (err) {
      console.error('stripeWebhook error:', event.type, err);
      res.status(500).send('Error');                          // Stripe will retry
    }
  }
);
