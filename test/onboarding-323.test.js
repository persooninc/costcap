// Issue #323: one-click + guided onboarding (portfolio standard).
// Unit coverage for the checklist state machine, the funnel metrics helpers, the OAuth
// signup callback (mocked provider, no network), the /get-started page, and the skip/
// dismiss/event routes.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostedServer } from "../src/hosted/server.js";
import { onboardingState, dropOff, p50, firstValueDurations, ONBOARDING_STEPS } from "../src/hosted/onboarding.js";
import { defaultOauthExchange, resolveOauthProvider, OAUTH_PROVIDERS } from "../src/hosted/oauth.js";

test("resolveOauthProvider: configured only when id + secret are present", () => {
  assert.equal(resolveOauthProvider({}, "github"), null);
  assert.equal(resolveOauthProvider({ github: { clientId: "x" } }, "github"), null);
  assert.equal(resolveOauthProvider({ github: { clientId: "x", clientSecret: "y" } }, "nope"), null);
  const g = resolveOauthProvider({ google: { clientId: "x", clientSecret: "y" } }, "google");
  assert.equal(g.clientId, "x");
  assert.equal(g.authorizeUrl, OAUTH_PROVIDERS.google.authorizeUrl);
});

test("defaultOauthExchange: github verified primary email, google OIDC, and failures", async () => {
  const github = OAUTH_PROVIDERS.github;
  const google = OAUTH_PROVIDERS.google;
  const json = (body, ok = true, status = 200) => ({ ok, status, json: async () => body });

  // GitHub: token then /user/emails primary verified.
  const ghFetch = async (url) => {
    if (url === github.tokenUrl) return json({ access_token: "t" });
    if (url === github.emailsUrl) return json([{ email: "sec@x.invalid", primary: false, verified: true }, { email: "Primary@X.Invalid", primary: true, verified: true }]);
    throw new Error("unexpected " + url);
  };
  assert.deepEqual(await defaultOauthExchange({ provider: "github", code: "c", redirectUri: "r", config: github, fetchImpl: ghFetch }), { email: "primary@x.invalid" });

  // Google: OIDC userinfo with verified email.
  const gFetch = async (url) => {
    if (url === google.tokenUrl) return json({ access_token: "t" });
    if (url === google.userUrl) return json({ email: "Me@G.Invalid", email_verified: true });
    throw new Error("unexpected " + url);
  };
  assert.deepEqual(await defaultOauthExchange({ provider: "google", code: "c", redirectUri: "r", config: google, fetchImpl: gFetch }), { email: "me@g.invalid" });

  // Token exchange failure.
  await assert.rejects(defaultOauthExchange({ provider: "google", code: "c", redirectUri: "r", config: google, fetchImpl: async () => json({}, false, 400) }));
  // No access token.
  await assert.rejects(defaultOauthExchange({ provider: "google", code: "c", redirectUri: "r", config: google, fetchImpl: async () => json({}) }));
  // Google unverified email.
  const gBad = async (url) => url === google.tokenUrl ? json({ access_token: "t" }) : json({ email: "x@y.invalid", email_verified: false });
  await assert.rejects(defaultOauthExchange({ provider: "google", code: "c", redirectUri: "r", config: google, fetchImpl: gBad }));
  // GitHub falls back to /user when /user/emails has nothing usable.
  const ghUser = async (url) => {
    if (url === github.tokenUrl) return json({ access_token: "t" });
    if (url === github.emailsUrl) return json([]);
    if (url === github.userUrl) return json({ email: "fallback@gh.invalid" });
    throw new Error("unexpected");
  };
  assert.deepEqual(await defaultOauthExchange({ provider: "github", code: "c", redirectUri: "r", config: github, fetchImpl: ghUser }), { email: "fallback@gh.invalid" });
});

test("onboardingState: resume at first unfinished step; skip/dismiss gated by completion", () => {
  const fresh = onboardingState({});
  assert.equal(fresh.next, "token");
  assert.equal(fresh.complete, false);
  assert.equal(fresh.reachedValue, false);
  assert.equal(fresh.visible, true);

  // Resume: a token issued advances to the enroll step.
  assert.equal(onboardingState({ tokensIssued: 1 }).next, "enroll");
  assert.equal(onboardingState({ agents: 1 }).next, "receipt");

  // First value: a receipt completes the guide and reaches value.
  const done = onboardingState({ agents: 1, receipts: 2 });
  assert.equal(done.complete, true);
  assert.equal(done.reachedValue, true);
  assert.equal(done.next, null);

  // Skip hides the guide only while incomplete; it is not "skipped" once complete.
  assert.equal(onboardingState({ skipped: true }).visible, false);
  assert.equal(onboardingState({ skipped: true }).skipped, true);
  assert.equal(onboardingState({ agents: 1, receipts: 1, skipped: true }).skipped, false);

  // Dismiss only takes effect once complete (cannot dismiss before first value).
  assert.equal(onboardingState({ dismissed: true }).dismissed, false);
  assert.equal(onboardingState({ dismissed: true }).visible, true);
  assert.equal(onboardingState({ agents: 1, receipts: 1, dismissed: true }).visible, false);
});

test("funnel metrics: drop-off per step, p50, and first-value durations", () => {
  const ev = (userId, step, event, ts = 0) => ({ userId, step, event, ts });
  const events = [
    ev("u1", "token", "view"), ev("u1", "token", "advance"), ev("u1", "enroll", "view"),
    ev("u2", "token", "view"), // u2 drops at token
    ev("u3", "token", "view"), ev("u3", "token", "advance"), ev("u3", "enroll", "view"), ev("u3", "enroll", "advance"), ev("u3", "receipt", "view"), ev("u3", "receipt", "first_value"),
  ];
  const d = dropOff(events);
  const token = d.find((x) => x.id === "token");
  assert.equal(token.views, 3);
  assert.equal(token.advanced, 2);
  assert.equal(token.dropped, 1);
  assert.equal(d.length, ONBOARDING_STEPS.length);

  assert.equal(p50([]), null);
  assert.equal(p50([5]), 5);
  assert.equal(p50([1, 2, 3, 4]), 2.5);
  assert.equal(p50([3, 1, 2]), 2);

  const timed = [
    ev("a", "token", "view", 1000), ev("a", "receipt", "first_value", 1000 + 90_000),
    ev("b", "token", "view", 5000), ev("b", "receipt", "first_value", 5000 + 110_000),
    ev("c", "token", "view", 7000), // never reached value → excluded
  ];
  const durations = firstValueDurations(timed);
  assert.deepEqual(durations.sort((x, y) => x - y), [90_000, 110_000]);
  assert.ok(p50(durations) < 120_000, "p50 first value under the 120s target");
});

async function server(t, extra = {}) {
  const storePath = join(mkdtempSync(join(tmpdir(), "cc-ob-")), "store.json");
  let code;
  const svc = createHostedServer({
    storePath, origin: "http://localhost", secureCookies: false, stripeEnv: {},
    verifyChallenge: async (v) => v === "ok",
    sendCode: async (d) => { code = d.code; },
    sendInvite: async () => {},
    ...extra,
  });
  svc.server.keepAliveTimeout = 60_000;
  await new Promise((r) => svc.server.listen(0, "127.0.0.1", r));
  t.after(() => { svc.server.closeAllConnections(); svc.server.close(); });
  const base = () => `http://127.0.0.1:${svc.server.address().port}`;
  const req = async (path, { method, body, cookie, redirect = "manual" } = {}) => {
    const r = await fetch(base() + path, {
      method: method ?? (body === undefined ? "GET" : "POST"), redirect,
      headers: { origin: "http://localhost", "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null; try { json = await r.clone().json(); } catch { /* non-json (html/redirect) */ }
    return { status: r.status, location: r.headers.get("location"), setCookie: r.headers.get("set-cookie")?.split(";")[0], json, text: await r.text() };
  };
  const login = async (email) => {
    const c = await req("/auth/request", { body: { email, turnstileToken: "ok" } });
    const v = await req("/auth/verify", { body: { challengeId: c.json.challengeId, code } });
    return v.setCookie;
  };
  return { req, login };
}

test("GET /get-started renders checklist page with sign-in and Coming soon", async (t) => {
  const { req } = await server(t); // no oauthProviders → both Coming soon
  const r = await req("/get-started");
  assert.equal(r.status, 200);
  assert.match(r.text, /Get started with CostCap/);
  assert.match(r.text, /GitHub: Coming soon/);
  assert.match(r.text, /Google: Coming soon/);
  // The unconfigured path must never fall back to a token-paste form.
  assert.doesNotMatch(r.text, /<input[^>]*token/i);
});

test("OAuth start: unconfigured provider redirects to Coming soon; no token form", async (t) => {
  const { req } = await server(t);
  const r = await req("/auth/oauth/github");
  assert.equal(r.status, 302);
  assert.match(r.location, /\/get-started\?oauth=coming-soon&provider=github/);
});

test("OAuth start: configured provider redirects to the provider with state", async (t) => {
  const { req } = await server(t, { oauthProviders: { github: { clientId: "cid", clientSecret: "sec" } } });
  const r = await req("/auth/oauth/github");
  assert.equal(r.status, 302);
  const u = new URL(r.location);
  assert.equal(u.origin + u.pathname, "https://github.com/login/oauth/authorize");
  assert.equal(u.searchParams.get("client_id"), "cid");
  assert.equal(u.searchParams.get("redirect_uri"), "http://localhost/auth/oauth/github/callback");
  assert.ok(u.searchParams.get("state"));
  assert.equal(u.searchParams.get("response_type"), "code");
});

test("OAuth callback: mocked exchange creates a verified session and lands on /get-started", async (t) => {
  let exchanged = null;
  const { req } = await server(t, {
    oauthProviders: { github: { clientId: "cid", clientSecret: "sec" } },
    oauthExchange: async ({ provider, code }) => { exchanged = { provider, code }; return { email: "New.User@Example.Invalid" }; },
  });
  // Obtain a valid state by starting the flow.
  const start = await req("/auth/oauth/github");
  const state = new URL(start.location).searchParams.get("state");
  const cb = await req(`/auth/oauth/github/callback?code=abc123&state=${state}`);
  assert.equal(cb.status, 302);
  assert.equal(cb.location, "/get-started");
  assert.ok(cb.setCookie?.startsWith("costcap_session="));
  assert.deepEqual(exchanged, { provider: "github", code: "abc123" });
  // The session works and the user is a verified org owner (email lowercased).
  const fleet = await req("/v1/fleet", { cookie: cb.setCookie });
  assert.equal(fleet.status, 200);
  assert.equal(fleet.json.role, "owner");
  assert.equal(fleet.json.onboarding.next, "token");
});

test("OAuth callback rejects a bad/replayed state and a failed exchange", async (t) => {
  const { req } = await server(t, {
    oauthProviders: { github: { clientId: "cid", clientSecret: "sec" } },
    oauthExchange: async () => { throw new Error("boom"); },
  });
  const bad = await req("/auth/oauth/github/callback?code=x&state=forged");
  assert.equal(bad.status, 302);
  assert.match(bad.location, /oauth=error/);

  // Valid state but the exchange throws → error redirect, no session.
  const start = await req("/auth/oauth/github");
  const state = new URL(start.location).searchParams.get("state");
  const failed = await req(`/auth/oauth/github/callback?code=x&state=${state}`);
  assert.equal(failed.status, 302);
  assert.match(failed.location, /oauth=error/);
  assert.equal(failed.setCookie, undefined);
});

test("skip, dismiss, event and metrics routes drive the funnel", async (t) => {
  const { req, login } = await server(t);
  const cookie = await login("owner@example.invalid");

  // Skip hides the guide.
  assert.equal((await req("/v1/onboarding/skip", { body: { skipped: true }, cookie })).json.skipped, true);
  let fleet = await req("/v1/fleet", { cookie });
  assert.equal(fleet.json.onboarding.visible, false);
  assert.equal(fleet.json.onboarding.skipped, true);

  // Un-skip.
  await req("/v1/onboarding/skip", { body: { skipped: false }, cookie });
  assert.equal((await req("/v1/fleet", { cookie })).json.onboarding.visible, true);

  // Events + admin metrics.
  assert.equal((await req("/v1/onboarding/event", { body: { step: "token", event: "view" }, cookie })).status, 200);
  assert.equal((await req("/v1/onboarding/event", { body: {}, cookie })).status, 400);
  const metrics = await req("/v1/onboarding/metrics", { cookie });
  assert.equal(metrics.status, 200);
  assert.ok(Array.isArray(metrics.json.dropOff));
  assert.equal(metrics.json.firstValue.p50UnderTargetMs, 120_000);

  // Dismiss before completion does not hide the guide.
  await req("/v1/onboarding/dismiss", { body: {}, cookie });
  assert.equal((await req("/v1/fleet", { cookie })).json.onboarding.visible, true);
});
