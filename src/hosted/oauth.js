// Issue #323: OAuth sign-in (GitHub + Google) as the one-click primary signup path.
// Provider app registration (client id/secret) is owner/ops (label `owner-ops: Master`):
// the code here is fully in-repo and driven entirely by configuration, so a provider with
// no configured app is "Coming soon", never a token-paste form. The token exchange is
// injectable (`oauthExchange`) so tests run a mocked provider with no network.

export const OAUTH_PROVIDERS = Object.freeze({
  github: Object.freeze({
    id: "github",
    label: "GitHub",
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    userUrl: "https://api.github.com/user",
    emailsUrl: "https://api.github.com/user/emails",
    scope: "read:user user:email",
  }),
  google: Object.freeze({
    id: "google",
    label: "Google",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    userUrl: "https://openidconnect.googleapis.com/v1/userinfo",
    scope: "openid email",
  }),
});

// Merge static provider metadata with the operator-supplied { clientId, clientSecret }.
// Returns null when the provider is unknown or has no configured app (→ "Coming soon").
export function resolveOauthProvider(providers, id) {
  const meta = OAUTH_PROVIDERS[id];
  const cfg = providers?.[id];
  if (!meta || !cfg || !cfg.clientId || !cfg.clientSecret) return null;
  return { ...meta, clientId: cfg.clientId, clientSecret: cfg.clientSecret, ...(cfg.scope ? { scope: cfg.scope } : {}) };
}

const isEmail = (e) => typeof e === "string" && /^[^\s@]{1,100}@[^\s@]{1,150}\.[^\s@]{2,40}$/.test(e);

// Default exchange: code -> access token -> verified primary email. Real network.
// Tests inject their own `oauthExchange`; this path is exercised by the hosted unit test
// through a stubbed fetchImpl.
export async function defaultOauthExchange({ provider, code, redirectUri, config, fetchImpl = fetch }) {
  const tokenRes = await fetchImpl(config.tokenUrl, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, code, redirect_uri: redirectUri, grant_type: "authorization_code" }).toString(),
  });
  if (!tokenRes.ok) throw new Error(`oauth token exchange failed (${tokenRes.status})`);
  const tokenBody = await tokenRes.json();
  const accessToken = tokenBody.access_token;
  if (!accessToken) throw new Error("oauth token exchange returned no access_token");
  const auth = { authorization: `Bearer ${accessToken}`, accept: "application/json", "user-agent": "costcap" };

  if (provider === "github") {
    const emailsRes = await fetchImpl(config.emailsUrl, { headers: auth });
    if (emailsRes.ok) {
      const emails = await emailsRes.json();
      const primary = Array.isArray(emails) ? emails.find((e) => e.primary && e.verified) ?? emails.find((e) => e.verified) : null;
      if (primary && isEmail(primary.email)) return { email: primary.email.toLowerCase() };
    }
    const userRes = await fetchImpl(config.userUrl, { headers: auth });
    const user = userRes.ok ? await userRes.json() : {};
    if (isEmail(user.email)) return { email: String(user.email).toLowerCase() };
    throw new Error("no verified email from provider");
  }

  // google / OIDC
  const userRes = await fetchImpl(config.userUrl, { headers: auth });
  if (!userRes.ok) throw new Error(`oauth userinfo failed (${userRes.status})`);
  const info = await userRes.json();
  if (info.email_verified === false) throw new Error("provider email not verified");
  if (isEmail(info.email)) return { email: String(info.email).toLowerCase() };
  throw new Error("no verified email from provider");
}
