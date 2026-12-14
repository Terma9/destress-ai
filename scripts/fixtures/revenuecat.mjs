/**
 * RevenueCat fixtures for the tests: webhook events and subscriber states in
 * the documented formats. No real purchase or account stands behind them.
 *
 * Formats (checked on 2026-12-14):
 *   events       https://www.revenuecat.com/docs/integrations/webhooks/event-types-and-fields
 *                https://www.revenuecat.com/docs/integrations/webhooks/sample-events
 *   subscribers  https://www.revenuecat.com/docs/api-v1/customers
 */

const DAY = 86_400_000;
export const PRODUCT = 'destress_monthly';
export const ENTITLEMENT = 'pro';

/**
 * A webhook body: `{ api_version, event }`. `type` is one of RevenueCat's
 * event types; `fields` overrides or adds event fields.
 */
export function webhook(type, userId, fields = {}) {
  const now = Date.now();
  return {
    api_version: '1.0',
    event: {
      id: crypto.randomUUID().toUpperCase(),
      type,
      event_timestamp_ms: now,
      app_id: 'app1a2b3c4d5e',
      app_user_id: userId,
      original_app_user_id: userId,
      aliases: [userId],
      product_id: PRODUCT,
      entitlement_id: null,
      entitlement_ids: [ENTITLEMENT],
      period_type: 'NORMAL',
      purchased_at_ms: now - 1000,
      expiration_at_ms: now + 30 * DAY,
      environment: 'PRODUCTION',
      store: 'APP_STORE',
      is_family_share: false,
      country_code: 'DE',
      currency: 'EUR',
      price: 8.64,
      price_in_purchased_currency: 7.99,
      tax_percentage: 0.1597,
      commission_percentage: 0.15,
      takehome_percentage: 0.7,
      presented_offering_id: 'default',
      transaction_id: '2000000123456789',
      original_transaction_id: '2000000123456789',
      offer_code: null,
      renewal_number: 1,
      // Free-form attributes an app can attach to a customer. Must never reach our database.
      subscriber_attributes: { $email: { value: 'must-not-be-stored@example.test', updated_at_ms: now } },
      ...fields,
    },
  };
}

/** A TRANSFER has no app_user_id and no product fields: only who lost and who gained. */
export function transfer(fromId, toId) {
  return {
    api_version: '1.0',
    event: {
      id: crypto.randomUUID().toUpperCase(),
      type: 'TRANSFER',
      event_timestamp_ms: Date.now(),
      app_id: 'app1a2b3c4d5e',
      environment: 'PRODUCTION',
      store: 'APP_STORE',
      transferred_from: [fromId],
      transferred_to: [toId],
    },
  };
}

const iso = (ms) => (ms === null || ms === undefined ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z'));

/**
 * The `subscriber` object of GET /v1/subscribers/{id} for a user with one
 * subscription. Times are offsets from now in days (negative = past).
 */
export function subscriber({ expiresInDays = 30, graceInDays = null, unsubscribed = false, billingIssue = false, refunded = false, sandbox = false, lifetime = false, entitlement = ENTITLEMENT } = {}) {
  const now = Date.now();
  const expires = lifetime ? null : iso(now + expiresInDays * DAY);
  const grace = graceInDays === null ? null : iso(now + graceInDays * DAY);
  return {
    entitlements: {
      [entitlement]: { expires_date: expires, grace_period_expires_date: grace, product_identifier: PRODUCT, purchase_date: iso(now - 5 * DAY) },
    },
    subscriptions: {
      [PRODUCT]: {
        expires_date: expires,
        purchase_date: iso(now - 5 * DAY),
        original_purchase_date: iso(now - 65 * DAY),
        period_type: 'normal',
        store: 'app_store',
        is_sandbox: sandbox,
        unsubscribe_detected_at: unsubscribed ? iso(now - DAY) : null,
        billing_issues_detected_at: billingIssue ? iso(now - DAY) : null,
        grace_period_expires_date: grace,
        refunded_at: refunded ? iso(now - 60_000) : null,
        auto_resume_date: null,
        ownership_type: 'PURCHASED',
        store_transaction_id: '2000000123456789',
      },
    },
    non_subscriptions: {},
  };
}

/** A user RevenueCat knows, without any purchase. */
export const noPurchases = () => ({ entitlements: {}, subscriptions: {}, non_subscriptions: {} });
