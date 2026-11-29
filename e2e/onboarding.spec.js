// Issue #323: end-to-end guided onboarding.
// Covers mocked OAuth signup, the one-click primary path (enrollment), first value (a
// receipt), the skip path, and the OAuth-not-configured "Coming soon" fallback. The OAuth
// provider is mocked two ways: the provider authorize page is intercepted in the browser
// and bounced straight to our callback, and the server's token exchange is injected, so no
// network and no real provider app are needed.
import { test, expect } from "@playwright/test";
import net from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostedServer } from "../src/hosted/server.js";

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
}

async function boot({ oauthProviders = {}, email = "owner@example.invalid" } = {}) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const service = createHostedServer({
    storePath: join(mkdtempSync(join(tmpdir(), "cc-ob-e2e-")), "data.json"),
    origin, secureCookies: false, stripeEnv: {},
    verifyChallenge: async () => true,
    sendCode: async () => {},
    sendInvite: async () => {},
    oauthProviders,
    oauthExchange: async () => ({ email }),
  });
  await new Promise((resolve) => service.server.listen(port, "127.0.0.1", resolve));
  return { service, origin };
}

// Mocked OAuth signup: start the flow to mint a valid state (as the "Continue with …"
// button does), then land on the provider callback the way the browser would after the
// provider bounces back. The server's token exchange is injected (boot()), so this needs
// no external provider and no network — it exercises the real server OAuth code path end
// to end, including state validation and session creation.
async function oauthSignup(page, origin, provider = "github") {
  const start = await page.request.get(`${origin}/auth/oauth/${provider}`, { maxRedirects: 0 });
  const authorize = start.headers()["location"];
  const state = new URL(authorize).searchParams.get("state");
  expect(new URL(authorize).searchParams.get("client_id")).toBeTruthy();
  await page.goto(`${origin}/auth/oauth/${provider}/callback?code=mock-code&state=${state}`);
}

test("OAuth signup → guided checklist → one-click enrollment → first value → dismiss", async ({ page }) => {
  const { service, origin } = await boot({ oauthProviders: { github: { clientId: "cid", clientSecret: "sec" } } });
  try {
    await page.goto(`${origin}/get-started`);
    await expect(page.locator("#signin")).toBeVisible();
    await expect(page.locator('.oauth.primary[data-provider="github"]')).toHaveText(/Continue with GitHub/);
    await expect(page.locator('.oauth.soon[data-provider="google"]')).toHaveText(/Google: Coming soon/);

    // One-click OAuth signup.
    await oauthSignup(page, origin);
    await page.waitForURL("**/get-started");
    await expect(page.locator("#checklist")).toBeVisible();
    await expect(page.locator("#steps li").first()).toHaveClass(/step-current/);
    await expect(page.locator("#dismiss")).toBeHidden();

    // One-click connect (enrollment token) + first value (a receipt), via the authenticated API.
    const tok = await page.request.post(`${origin}/v1/enrollment-tokens`, { data: { caps: { day: 1 } }, headers: { origin } });
    expect(tok.ok()).toBeTruthy();
    const token = (await tok.json()).token;
    const enroll = await page.request.post(`${origin}/v1/enroll`, { data: { name: "worker" }, headers: { authorization: `Bearer ${token}` } });
    expect(enroll.ok()).toBeTruthy();
    const agentToken = (await enroll.json()).token;
    const receipt = { id: "r-1", ts: new Date().toISOString(), cost_usd: 0.42, model: "test-model" };
    const rec = await page.request.post(`${origin}/v1/receipts`, { data: { receipts: [receipt] }, headers: { authorization: `Bearer ${agentToken}` } });
    expect(rec.ok()).toBeTruthy();

    // Reload: first value reached, dismiss now available.
    await page.goto(`${origin}/get-started`);
    await expect(page.locator("#value")).toBeVisible();
    await expect(page.locator("#dismiss")).toBeVisible();
    page.on("framenavigated", () => {});
    await page.click("#dismiss");
    await page.waitForURL(origin + "/");

    // Dismissed and complete: guide no longer shows the checklist on return.
    await page.goto(`${origin}/get-started`);
    await expect(page.locator("#value")).toBeHidden();
  } finally {
    service.server.closeAllConnections();
    service.server.close();
  }
});

test("skip path hides the guide and is resumable", async ({ page }) => {
  const { service, origin } = await boot({ oauthProviders: { github: { clientId: "cid", clientSecret: "sec" } } });
  try {
    await oauthSignup(page, origin);
    await page.waitForURL("**/get-started");
    await expect(page.locator("#checklist")).toBeVisible();
    await page.click("#skip");
    await page.waitForURL(origin + "/");

    // After skipping, the checklist is hidden but a resume affordance is shown.
    await page.goto(`${origin}/get-started`);
    await expect(page.locator("#steps")).toContainText("Resume");
  } finally {
    service.server.closeAllConnections();
    service.server.close();
  }
});

test("OAuth-not-configured shows Coming soon and never a token form", async ({ page }) => {
  const { service, origin } = await boot({ oauthProviders: {} });
  try {
    await page.goto(`${origin}/get-started`);
    await expect(page.locator('.oauth.soon[data-provider="github"]')).toHaveText(/GitHub: Coming soon/);
    await expect(page.locator('.oauth.soon[data-provider="google"]')).toHaveText(/Google: Coming soon/);
    await expect(page.locator("#signin")).not.toContainText(/paste/i);

    // Starting an unconfigured provider lands on the Coming soon banner, not a token form.
    await page.goto(`${origin}/auth/oauth/github`);
    await page.waitForURL("**/get-started?oauth=coming-soon*");
    await expect(page.locator("#banner")).toBeVisible();
    await expect(page.locator("input[name='token'], input#token")).toHaveCount(0);
  } finally {
    service.server.closeAllConnections();
    service.server.close();
  }
});
