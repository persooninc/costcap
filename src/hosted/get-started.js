// Issue #323: the resumable /get-started onboarding checklist page.
// Server-rendered shell + a small client script that reads the workspace state from
// /v1/fleet (so the checklist always resumes at the first unfinished step), posts
// per-step drop-off events, and supports skip + dismiss. OAuth buttons are rendered as
// one-click primary paths; a provider without a configured OAuth app shows "Coming soon"
// (never a token-paste form), per the portfolio onboarding standard.

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// providers: [{ id, label, configured }]
export function getStartedPage({ providers = [] } = {}) {
  const buttons = providers.map((p) => p.configured
    ? `<a class="oauth primary" data-provider="${esc(p.id)}" href="/auth/oauth/${esc(p.id)}">Continue with ${esc(p.label)}</a>`
    : `<span class="oauth soon" data-provider="${esc(p.id)}" aria-disabled="true">${esc(p.label)}: Coming soon</span>`
  ).join("\n");

  const body = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Get started · CostCap</title>
<style>
  body{font:16px/1.5 system-ui,sans-serif;max-width:640px;margin:2rem auto;padding:0 1rem;color:#111}
  h1{font-size:1.5rem} .muted{color:#555}
  .oauth{display:inline-block;margin:.25rem .25rem .25rem 0;padding:.6rem 1rem;border-radius:8px;border:1px solid #ccc;text-decoration:none;color:#111}
  .oauth.primary{background:#111;color:#fff;border-color:#111}
  .oauth.soon{opacity:.6;cursor:not-allowed}
  ol{padding-left:1.25rem} li{margin:.5rem 0} li.done{color:#167c3a}
  li.done::marker{content:"✓ "}
  .step-current{font-weight:600}
  button{font:inherit;padding:.4rem .8rem;border-radius:6px;border:1px solid #ccc;background:#fff;cursor:pointer}
  #banner{padding:.5rem .75rem;border-radius:6px;margin:.5rem 0;display:none}
  .err{background:#fde8e8;color:#9b1c1c} .ok{background:#e6f4ea;color:#167c3a}
</style>
</head><body>
<h1>Get started with CostCap</h1>
<div id="banner" role="status"></div>
<section id="signin" hidden>
  <p class="muted">Sign up in one click — no password required.</p>
  ${buttons}
  <p class="muted">Prefer email? <a href="/#login">Sign in with a one-time code.</a></p>
</section>
<section id="checklist" hidden>
  <p class="muted">Follow these steps to see a real agent's spend. You can leave and come back — this list resumes where you left off.</p>
  <ol id="steps"></ol>
  <p id="value" class="ok" hidden>🎉 First value reached: your first receipt is in. </p>
  <p>
    <button id="skip" type="button">Skip for now</button>
    <button id="dismiss" type="button" hidden>Dismiss</button>
  </p>
</section>
<script>
(function(){
  var q = new URLSearchParams(location.search);
  var banner = document.getElementById("banner");
  function flash(msg, cls){ banner.textContent = msg; banner.className = cls; banner.style.display = "block"; }
  if (q.get("oauth") === "coming-soon") flash("That sign-in option isn't available yet. Try email, or another provider.", "err");
  if (q.get("oauth") === "error") flash("Sign-in didn't complete. Please try again.", "err");

  function post(url, data){ return fetch(url, { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify(data||{}) }); }

  fetch("/v1/fleet", { headers: { accept: "application/json" } }).then(function(r){
    if (r.status === 401){ document.getElementById("signin").hidden = false; return null; }
    return r.json();
  }).then(function(data){
    if (!data) return;
    var ob = data.onboarding || {};
    if (!ob.visible){ // skipped or dismissed: show a minimal resume affordance
      document.getElementById("checklist").hidden = false;
      var li = document.createElement("li");
      li.appendChild(document.createTextNode("Onboarding hidden. "));
      var a = document.createElement("a");
      a.href = "/get-started?resume=1";
      a.textContent = "Resume";
      li.appendChild(a);
      document.getElementById("steps").appendChild(li);
      return;
    }
    document.getElementById("checklist").hidden = false;
    var ol = document.getElementById("steps");
    (ob.steps || []).forEach(function(s){
      var li = document.createElement("li");
      li.textContent = s.title;
      if (s.done) li.className = "done";
      else if (s.id === ob.next) li.className = "step-current";
      ol.appendChild(li);
      // drop-off event: the user has viewed the current step.
      if (s.id === ob.next) post("/v1/onboarding/event", { step: s.id, event: "view" });
    });
    if (ob.reachedValue) document.getElementById("value").hidden = false;
    document.getElementById("dismiss").hidden = !ob.complete;
    document.getElementById("skip").onclick = function(){ post("/v1/onboarding/skip", { skipped: true }).then(function(){ location.href = "/"; }); };
    document.getElementById("dismiss").onclick = function(){ post("/v1/onboarding/dismiss", {}).then(function(){ location.href = "/"; }); };
  });
})();
</script>
</body></html>`;
  return { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" }, body };
}
