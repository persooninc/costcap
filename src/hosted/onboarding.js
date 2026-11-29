// First-run checklist for a new workspace (issue #323: one-click + guided onboarding).
// The value moment is the first synced receipt: the owner sees a real agent's spend in
// the hosted view. The checklist is resumable (state is derived from workspace data, so a
// returning user always re-enters at the first unfinished step), skippable, and dismissible
// once complete.
export const ONBOARDING_STEPS = Object.freeze([
  Object.freeze({ id: "token", title: "Set caps and create an enrollment token" }),
  Object.freeze({ id: "enroll", title: "Enroll an agent from its machine" }),
  Object.freeze({ id: "receipt", title: "Run the agent wrapped and see its first receipt" }),
]);

// The step that delivers first value: once a receipt lands, the user has reached value.
export const FIRST_VALUE_STEP = "receipt";

export function onboardingState({ tokensIssued = 0, agents = 0, receipts = 0, skipped = false, dismissed = false } = {}) {
  const done = {
    token: tokensIssued > 0 || agents > 0,
    enroll: agents > 0,
    receipt: receipts > 0,
  };
  const steps = ONBOARDING_STEPS.map((step) => ({ ...step, done: done[step.id] }));
  const next = steps.find((step) => !step.done)?.id ?? null;
  const complete = next === null;
  const reachedValue = done[FIRST_VALUE_STEP];
  // Resume: the next unfinished step. Skip hides the guide without finishing it; a skipped
  // guide is resumable (data-derived next is preserved). Dismiss only takes effect once
  // complete, so the checklist cannot be dismissed before first value.
  return {
    steps,
    next,
    complete,
    reachedValue,
    skipped: Boolean(skipped) && !complete,
    dismissed: Boolean(dismissed) && complete,
    // The UI shows the guide unless it was explicitly skipped, or completed and dismissed.
    visible: !(Boolean(skipped) && !complete) && !(Boolean(dismissed) && complete),
  };
}

// Per-step drop-off: of the users who viewed a step, how many advanced past it.
// events: [{ step, event: "view" | "advance" | "first_value", userId }]. Returns an
// array aligned with ONBOARDING_STEPS: { id, views, advanced, dropped, dropOffRate }.
export function dropOff(events = []) {
  const byStep = new Map(ONBOARDING_STEPS.map((s) => [s.id, { views: new Set(), advanced: new Set() }]));
  for (const e of events) {
    const bucket = byStep.get(e?.step);
    if (!bucket || typeof e.userId === "undefined") continue;
    if (e.event === "view") bucket.views.add(e.userId);
    if (e.event === "advance" || e.event === "first_value") bucket.advanced.add(e.userId);
  }
  return ONBOARDING_STEPS.map((s) => {
    const b = byStep.get(s.id);
    const views = b.views.size;
    const advanced = [...b.advanced].filter((u) => b.views.has(u)).length;
    const dropped = Math.max(0, views - advanced);
    return { id: s.id, views, advanced, dropped, dropOffRate: views === 0 ? 0 : Number((dropped / views).toFixed(4)) };
  });
}

// p50 (median) of a list of numbers. Used for the first-value time target (< 120_000 ms).
export function p50(values = []) {
  const nums = values.filter((n) => typeof n === "number" && Number.isFinite(n)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

// First-value durations (ms) per user, from signup "view" of the first step to the
// user's first "first_value" event. Users who never reached value are excluded.
export function firstValueDurations(events = []) {
  const firstStart = new Map();
  const firstValue = new Map();
  for (const e of events) {
    if (typeof e?.userId === "undefined" || typeof e.ts !== "number") continue;
    if (e.event === "view" && !firstStart.has(e.userId)) firstStart.set(e.userId, e.ts);
    if (e.event === "first_value" && !firstValue.has(e.userId)) firstValue.set(e.userId, e.ts);
  }
  const out = [];
  for (const [userId, start] of firstStart) {
    const value = firstValue.get(userId);
    if (typeof value === "number" && value >= start) out.push(value - start);
  }
  return out;
}
