import { createStripeBilling, createTestModeStripeBilling, TEAM_BUNDLE_LOOKUP_KEY } from "./billing.js";
import { createTransactionalEmail } from "./email.js";
import { createHostedServer } from "./server.js";
import { createOrgAlertRouter, createDigestDelivery } from "./delivery.js";
import { verifyProductionChallenge } from "./turnstile.js";
import { openPostgresStore } from "./store-postgres.js";
const required = (key) => { if (!process.env[key]) throw new Error(`${key} required`); return process.env[key]; };
if (process.env.COSTCAP_TURNSTILE_FIXTURE || process.env.COSTCAP_EMAIL_FIXTURE) throw new Error("Production launcher rejects test fixtures");
if (process.env.COSTCAP_BILLING && process.env.COSTCAP_BILLING !== "enabled") throw new Error("Unknown billing setting");
// Unset or empty (compose passes "") means test. Live needs an explicit COSTCAP_STRIPE_MODE=live.
const stripeMode = process.env.COSTCAP_STRIPE_MODE || "test";
if (stripeMode !== "live" && stripeMode !== "test") throw new Error("Unknown Stripe mode");
if (process.env.COSTCAP_ENTITLEMENTS && !["enforced", "report"].includes(process.env.COSTCAP_ENTITLEMENTS)) throw new Error("Unknown entitlements setting");
if (process.env.COSTCAP_PUBLIC_PRICING && !["enabled", "disabled"].includes(process.env.COSTCAP_PUBLIC_PRICING)) throw new Error("Unknown public pricing setting");
const origin = required("COSTCAP_ORIGIN");
if (new URL(origin).protocol !== "https:") throw new Error("Production origin must be HTTPS");
const turnstileKey = required("TURNSTILE_SECRET_KEY");
const emailProvider = process.env.COSTCAP_EMAIL_PROVIDER ?? "brevo";
if (emailProvider !== "brevo") throw new Error("COSTCAP_EMAIL_PROVIDER must be brevo");
const emailKey = required("BREVO_API_KEY");
const from = required("COSTCAP_EMAIL_FROM");
const emailTo = process.env.COSTCAP_ALERT_EMAILS?.split(",").map((x) => x.trim()).filter(Boolean);
const authorizedOrg = process.env.COSTCAP_ALERT_ORG_ID;
const sendEmail = createTransactionalEmail({ provider: "brevo", apiKey: emailKey, from });
// Issue #121: each org's alerts go to that org's saved settings. COSTCAP_ALERT_ORG_ID
// (+ COSTCAP_ALERT_EMAILS / COSTCAP_SLACK_WEBHOOK) is a documented fallback for that one org only.
const deliverAlert = createOrgAlertRouter({ emailKey, emailFrom: from, dashboardUrl: origin, fallback: authorizedOrg ? { orgId: authorizedOrg, emailTo, slackWebhook: process.env.COSTCAP_SLACK_WEBHOOK } : undefined });
// FA-CC-04: COSTCAP_DATABASE_URL (application role, not the migration role) switches the
// datastore to Postgres. Unset keeps the JSON file. A database that cannot be read stops startup.
const databaseUrl = process.env.COSTCAP_DATABASE_URL || "";
if (databaseUrl && !/^postgres(ql)?:\/\//.test(databaseUrl)) throw new Error("COSTCAP_DATABASE_URL must be a postgres:// URL");
const store = databaseUrl ? await openPostgresStore({ connectionString: databaseUrl }) : undefined;
// Issue #323: OAuth one-click signup. Provider apps are owner/ops (owner-ops: Master): set
// COSTCAP_OAUTH_<PROVIDER>_CLIENT_ID/_CLIENT_SECRET to light a provider up. A provider with
// no configured app stays "Coming soon" in the UI — never a token-paste form.
const oauthProviders = Object.fromEntries(["github", "google"].map((p) => {
  const clientId = process.env[`COSTCAP_OAUTH_${p.toUpperCase()}_CLIENT_ID`];
  const clientSecret = process.env[`COSTCAP_OAUTH_${p.toUpperCase()}_CLIENT_SECRET`];
  return clientId && clientSecret ? [p, { clientId, clientSecret }] : [p, {}];
}));
const { server, evaluateFleetAlerts, purgeExpiredReceipts, runDigests, billingReady } = createHostedServer({
  origin,
  store,
  stripeMode,
  billingFactory: process.env.COSTCAP_BILLING === "enabled" ? store => {
    const priceId = required("COSTCAP_STRIPE_PRICE_ID");
    const webhookSecret = required("COSTCAP_STRIPE_WEBHOOK_SECRET");
    const secretKey = required("COSTCAP_STRIPE_SECRET_KEY");
    if (stripeMode === "test") {
      const billing = createTestModeStripeBilling({ store, origin, secretKey, webhookSecret, priceId, teamPriceId: process.env.COSTCAP_STRIPE_TEAM_PRICE_ID || undefined, teamLookupKey: process.env.COSTCAP_STRIPE_TEAM_LOOKUP_KEY || TEAM_BUNDLE_LOOKUP_KEY });
      if (!billing) throw new Error("Test-mode Stripe key required");
      return billing;
    }
    return createStripeBilling({
      store, origin, secretKey, webhookSecret, priceId,
      accountId: required("COSTCAP_STRIPE_ACCOUNT_ID"),
      teamLookupKey: process.env.COSTCAP_STRIPE_TEAM_LOOKUP_KEY || TEAM_BUNDLE_LOOKUP_KEY,
    });
  } : undefined,
  turnstileSiteKey: required("TURNSTILE_SITE_KEY"),
  storePath: process.env.COSTCAP_STORE_PATH ?? "/data/costcap.json",
  verifyChallenge: (response, remoteip) => verifyProductionChallenge({ response, remoteip, secret: turnstileKey, origin }),
  sendCode: async ({ email, code }) => {
    // Deployment requires owner-approved transactional-email identity/scope.
    await sendEmail({ to: [email], subject: "CostCap sign-in code", text: `Your CostCap code is ${code}. It expires in 10 minutes. If you did not request it, ignore it.` });
  },
  sendInvite: async ({ email, role, orgName }) => {
    await sendEmail({ to: [email], subject: "CostCap organization invitation", text: `You were invited to the ${orgName} CostCap organization as ${role}. Sign in with this email address. The invitation expires in 7 days. If you did not expect it, ignore it. Guardrails, not guarantees.` });
  },
  deliverAlert,
  oauthProviders,
  // Issue #224: weekly digest to each org's own alert destinations.
  deliverDigest: createDigestDelivery({ emailKey, emailFrom: from }),
  requestLog: (line) => process.stderr.write(`${line}\n`),
});
try { await billingReady; }
catch { console.error("costcap: billing verification failed; billing disabled"); }
let alertRunning = false;
const interval = setInterval(async () => {
  if (alertRunning) return;
  alertRunning = true;
  try { await evaluateFleetAlerts(); } catch { console.error("costcap: alert sweep failed"); }
  try { await runDigests(); } catch { console.error("costcap: digest sweep failed"); }
  finally { alertRunning = false; }
}, 60_000);
// Issue #211: delete receipts past each org's retention setting. Startup, then nightly.
const purge = () => { try { const done = purgeExpiredReceipts(); if (done.length) console.error(`costcap: retention sweep removed receipts in ${done.length} org(s)`); } catch { console.error("costcap: retention sweep failed"); } };
const purgeStart = setTimeout(purge, 60_000);
const purgeInterval = setInterval(purge, 24 * 3600_000);
server.listen(Number(process.env.PORT ?? 3000), "0.0.0.0", () => console.error("costcap: beta service ready"));
const stop = () => { clearInterval(interval); clearInterval(purgeInterval); clearTimeout(purgeStart); server.close(() => process.exit(0)); };
process.on("SIGTERM", stop); process.on("SIGINT", stop);
