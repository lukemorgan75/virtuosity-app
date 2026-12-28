import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1"

const projectURL = "https://kqvrsohzqpcntqxpahnx.supabase.co"
const publishableKey = "sb_publishable_ckUZpQxDFBC5-E_TG5Js3Q_IWWrRXvc"
const supabase = createClient(projectURL, publishableKey, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
})

const app = document.querySelector("#app")
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 })

let view = "home"
let account = null
let plans = []
let seats = []
let individualSub = null
let teacherSub = null
let scheduledEnd = ""
let nextBillAt = ""
let confirmingCancel = false
let busy = false
let note = ""

boot()
watchReturn()

async function boot() {
  await takeHandoff()
  const { data } = await supabase.auth.getSession()
  if (!data.session) {
    renderSignIn()
    return
  }
  await load()
}

async function takeHandoff() {
  const hash = new URLSearchParams(location.hash.replace(/^#/, ""))
  const access = hash.get("access_token")
  const refresh = hash.get("refresh_token")
  if (!access || !refresh) return
  history.replaceState(null, "", location.pathname + location.search)
  const { error } = await supabase.auth.setSession({ access_token: access, refresh_token: refresh })
  if (error) note = "Sign in again with the email and password from the app."
}

async function load() {
  const { data: sessionData } = await supabase.auth.getSession()
  if (!sessionData.session) {
    renderSignIn()
    return
  }
  const [accountResult, planResult, individualResult, teacherResult] = await Promise.all([
    supabase.from("my_account").select("*").maybeSingle(),
    supabase.from("plan_catalog").select("*"),
    supabase.from("individual_subscriptions").select("status, stripe_subscription_id, current_period_end").maybeSingle(),
    supabase.from("teacher_subscriptions").select("status, stripe_subscription_id, current_period_end").maybeSingle(),
  ])
  if (accountResult.error || !accountResult.data) {
    note = accountResult.error?.message || "The account record is not ready yet. Confirm the email, then sign in again."
    renderSignIn()
    return
  }
  account = accountResult.data
  plans = planResult.data || fallbackPlans()
  individualSub = individualResult.data
  teacherSub = teacherResult.data
  seats = []
  confirmingCancel = false
  if (hasLiveSubscription() || account.individual_paid || account.teacher_paid) await refreshCancelState()
  else {
    scheduledEnd = ""
    nextBillAt = ""
  }
  render()
}

function fallbackPlans() {
  return [
    { plan_code: "individual_month", product: "individual", unit_amount: 700, billing_interval: "month", nickname: "Individual monthly" },
    { plan_code: "individual_year", product: "individual", unit_amount: 50000, billing_interval: "year", nickname: "Individual yearly" },
    { plan_code: "teacher_base", product: "teacher_seat", unit_amount: 5000, billing_interval: "month", nickname: "Teacher, 12 students" },
    { plan_code: "teacher_extra", product: "teacher_seat", unit_amount: 4000, billing_interval: "month", nickname: "12 more students" },
  ]
}

function plan(code) {
  return plans.find((item) => item.plan_code === code)
}

function price(code) {
  const item = plan(code)
  if (!item) return ""
  const dollars = money.format((item.unit_amount || 0) / 100)
  return item.billing_interval === "year" ? `${dollars} for the year` : `${dollars} a month`
}

function render() {
  renderHome()
}

function renderSignIn() {
  app.innerHTML = `
    <h1>Sign in</h1>
    <p class="quiet">Use the email and password from Virtuosity. This is the same account.</p>
    ${noteBlock()}
    <form id="sign-in">
      <label for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="username" required />
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required />
      <button class="wide" type="submit">Sign in</button>
    </form>
  `
  app.querySelector("#sign-in").addEventListener("submit", async (event) => {
    event.preventDefault()
    const form = event.currentTarget
    note = ""
    setBusy(form, true)
    const { error } = await supabase.auth.signInWithPassword({
      email: form.email.value.trim().toLowerCase(),
      password: form.password.value,
    })
    setBusy(form, false)
    if (error) {
      note = error.message
      renderSignIn()
      return
    }
    view = "home"
    await load()
  })
}

function renderHome() {
  const covered = account.individual_paid || account.teacher_paid || account.in_classroom || (account.allowed && !account.trial_open) || hasLiveSubscription()
  app.innerHTML = `
    <h1>Virtuosity Piano</h1>
    <p class="quiet">${escapeHtml(statusLine())}</p>
    ${noteBlock()}
    <article class="plan">
      <p class="eyebrow">Individual</p>
      <p class="price"><span>$7</span><small>per month</small></p>
      <ul>
        <li>That's it! One price includes everything</li>
        <li>40 days free, then $7 billed each month</li>
        <li>Cancel any time</li>
      </ul>
      ${planAction(covered)}
    </article>
    <p class="meta">If more than two days remain on the free trial, billing starts when the trial ends. In the last two days, or after the trial, it starts when you pay.</p>
    <div class="actions">
      <button type="button" id="portal" class="ghost">Payment method</button>
      <button type="button" id="sign-out" class="ghost">Sign out</button>
    </div>
  `
  bindPay()
  bindCancel()
  app.querySelector("#portal").addEventListener("click", openPortal)
  app.querySelector("#sign-out").addEventListener("click", signOut)
}

function canCancel() {
  return hasLiveSubscription() || account?.individual_paid || account?.teacher_paid
}

function planAction(covered) {
  if (canCancel()) return cancelBlock()
  if (covered) return `<p class="note">This plan is active.</p>`
  return `<button class="wide" type="button" data-plan="individual_month">Subscribe</button>`
}

function cancelBlock() {
  if (scheduledEnd) {
    const when = longDate(scheduledEnd)
    const line = when
      ? `This subscription ends on ${when}. It will not renew.`
      : "This subscription will not renew."
    return `<p class="note">${escapeHtml(line)}</p>`
  }
  if (confirmingCancel) {
    const copy = cancelIsTrial()
      ? "Cancel this subscription? You will not be charged. The free trial stays until it ends."
      : "Cancel this subscription? Virtuosity stays available through the time already paid."
    return `
      <p class="quiet">${escapeHtml(copy)}</p>
      <button class="wide cancel" type="button" id="cancel-yes" ${busy ? "disabled" : ""}>Cancel subscription</button>
      <button type="button" id="cancel-no" class="ghost" ${busy ? "disabled" : ""}>Keep this plan</button>
    `
  }
  return `<button class="wide cancel" type="button" id="cancel" ${busy ? "disabled" : ""}>Cancel subscription</button>`
}

function bindCancel() {
  app.querySelector("#cancel")?.addEventListener("click", () => {
    confirmingCancel = true
    note = ""
    render()
  })
  app.querySelector("#cancel-no")?.addEventListener("click", () => {
    confirmingCancel = false
    render()
  })
  app.querySelector("#cancel-yes")?.addEventListener("click", cancelSubscription)
}

function renderIndividual() {
  app.innerHTML = `
    <h1>Individual</h1>
    <p class="quiet">Your own use of Virtuosity. ${escapeHtml(trialTiming())}</p>
    ${noteBlock()}
    ${choice("individual_month", "Monthly", price("individual_month"))}
    ${choice("individual_year", "Yearly", `${price("individual_year")}. Two months are included.`)}
    <button type="button" id="back" class="ghost">Back</button>
  `
  bindPay()
  bindBack()
}

function renderTeacher() {
  const status = account.verification_status || "none"
  let body = ""
  if (account.plan_intent !== "teacher") {
    body = `
      <p>12 student seats, plus your own use. ${escapeHtml(price("teacher_base"))}. You cannot take fewer than 12. Another 12 seats are ${escapeHtml(price("teacher_extra"))}, and 24 is the maximum.</p>
      <p class="quiet">You can look around first. A teaching document is due within two weeks. Virtuosity does not charge a teacher plan until that review is finished.</p>
      <button type="button" id="become">This account is a teacher</button>
    `
  } else if (status === "pending") {
    body = `
      <p>Documents are in review. Your 12 student seats are open now. Virtuosity will not charge you until the review is finished.</p>
      ${inviteBlock()}
    `
  } else if (status === "approved" && account.teacher_paid) {
    body = `
      <p>Your teacher plan is active. ${account.seat_allowance} student seats.</p>
      ${account.extra_pack ? "" : `${choice("teacher_extra", "Add 12 student seats", `${price("teacher_extra")}, added to the next bill. 24 is the maximum.`)}`}
      ${inviteBlock()}
    `
  } else if (status === "approved") {
    body = `
      <p>Verification is complete.</p>
      ${choice("teacher_base", "Start the teacher plan", price("teacher_base"))}
      ${inviteBlock()}
    `
  } else {
    const overdue = account.verification_overdue
      ? "Verification documents are overdue. Student seats stay locked until you upload them."
      : "Upload a teaching ID, a school letter, or another document that shows you teach. Student seats stay locked until the file is in."
    body = `
      <p>${escapeHtml(status === "rejected" ? "Verification was not accepted. Upload the documents again if you want another review." : overdue)}</p>
      <label for="documents">Documents</label>
      <input id="documents" type="file" accept="application/pdf,image/*" multiple />
      <button type="button" id="send-docs">Send for review</button>
    `
  }
  app.innerHTML = `<h1>Teacher</h1>${noteBlock()}${body}<button type="button" id="back" class="ghost">Back</button>`
  app.querySelector("#become")?.addEventListener("click", () => act(() => supabase.rpc("choose_plan", { intent: "teacher" })))
  app.querySelector("#send-docs")?.addEventListener("click", sendDocuments)
  bindPay()
  bindInvite()
  bindBack()
}

function renderClassroom() {
  const line = account.in_classroom
    ? `You are in ${account.teacher_name || "your teacher"}’s classroom${account.classroom_name ? `, ${account.classroom_name}` : ""}.`
    : "A teacher adds the email address on this account. There is no class code. When that seat is open, this page shows the classroom and the app stays available after the trial."
  app.innerHTML = `
    <h1>Classroom</h1>
    <p>${escapeHtml(line)}</p>
    ${noteBlock()}
    <button type="button" id="check">Check again</button>
    <button type="button" id="back" class="ghost">Back</button>
  `
  app.querySelector("#check").addEventListener("click", () => load())
  bindBack()
}

function choice(code, title, detail) {
  return `<article class="card"><strong>${escapeHtml(title)}</strong><span class="quiet">${escapeHtml(detail)}</span><button type="button" data-plan="${escapeHtml(code)}">Continue</button></article>`
}

function inviteBlock() {
  const rows = seats.map((seat) => `
    <div class="seat">
      <span>${escapeHtml(seat.invited_email || "Student")}<br><span class="quiet">${seat.status === "active" ? "Joined" : "Invited"}</span></span>
      <button type="button" class="ghost" data-release="${seat.id}">Release</button>
    </div>
  `).join("")
  return `
    <h2>Students</h2>
    <p class="quiet">${account.seats_used} of ${account.seat_allowance} seats in use. Your own seat is not one of these.</p>
    <form id="invite" class="row">
      <input name="email" type="email" placeholder="Student email" required />
      <button type="submit">Add</button>
    </form>
    ${rows}
    ${account.teacher_paid ? "" : `<p class="meta">These seats last through the free trial. A paid teacher plan, after verification, keeps them going.</p>`}
  `
}

function noteBlock() {
  return note ? `<p class="note">${escapeHtml(note)}</p>` : ""
}

function hasLiveSubscription() {
  return subscriptionLive(individualSub) || subscriptionLive(teacherSub)
}

function subscriptionLive(row) {
  if (!row?.stripe_subscription_id) return false
  return row.status === "trialing" || row.status === "active" || row.status === "past_due"
}

function cancelIsTrial() {
  return individualSub?.status === "trialing" || (account?.trial_open && !account.individual_paid && !account.teacher_paid)
}

function longDate(iso) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  return new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric" }).format(date)
}

function statusLine() {
  if (account.individual_paid || account.teacher_paid || account.in_classroom) return subscribedLine()
  if (account.allowed && !account.trial_open) return "This account is included."
  if (account.trial_open) {
    const days = account.trial_days_left
    if (days <= 0) return "40-day free trial. It ends today."
    if (days === 1) return "40-day free trial. 1 day left."
    return `40-day free trial. ${days} days left.`
  }
  return "The free trial has ended."
}

function subscribedLine() {
  const when = nextBillDate()
  if (!when) return "Subscribed."
  return `Subscribed. Next bill on ${when}.`
}

function nextBillDate() {
  if (scheduledEnd) return ""
  if (!account?.individual_paid && !account?.teacher_paid && !hasLiveSubscription()) return ""
  return longDate(nextBillAt || storedPeriodEnd())
}

function storedPeriodEnd() {
  const ends = [individualSub, teacherSub]
    .filter((row) => subscriptionLive(row) && row.current_period_end)
    .map((row) => row.current_period_end)
  if (ends.length > 0) return ends.sort()[0]
  return individualSub?.current_period_end || teacherSub?.current_period_end || ""
}

function trialTiming() {
  if (!account.trial_open) return "The plan starts today."
  if ((account.trial_days_left || 0) > 2) return "The paid time starts when the free trial ends."
  return "The plan starts today."
}

function bindViews() {
  app.querySelectorAll("[data-view]").forEach((button) => {
    button.addEventListener("click", () => {
      note = ""
      view = button.getAttribute("data-view")
      render()
    })
  })
}

function bindBack() {
  app.querySelector("#back")?.addEventListener("click", () => {
    note = ""
    view = "home"
    render()
  })
}

function bindPay() {
  app.querySelectorAll("[data-plan]").forEach((button) => {
    button.addEventListener("click", () => pay(button.getAttribute("data-plan")))
  })
}

function bindInvite() {
  app.querySelector("#invite")?.addEventListener("submit", async (event) => {
    event.preventDefault()
    const address = event.currentTarget.email.value
    event.currentTarget.email.value = ""
    await act(() => supabase.rpc("invite_student", { address }))
  })
  app.querySelectorAll("[data-release]").forEach((button) => {
    button.addEventListener("click", () => act(() => supabase.rpc("release_seat", { seat: button.getAttribute("data-release") })))
  })
}

async function pay(code) {
  note = ""
  busy = true
  render()
  const { data: sessionData } = await supabase.auth.getSession()
  const token = sessionData.session?.access_token
  if (!token) {
    renderSignIn()
    return
  }
  let response
  try {
    response = await fetch(`${projectURL}/functions/v1/billing-checkout`, {
      method: "POST",
      headers: {
        apikey: publishableKey,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ plan_code: code }),
    })
  } catch {
    busy = false
    note = "Virtuosity could not reach the payment service. Check the connection and try again."
    render()
    return
  }
  const body = await response.json().catch(() => ({}))
  busy = false
  if (!response.ok || body.error) {
    note = body.error || "The payment page did not open."
    render()
    return
  }
  if (body.starts === "next_bill") {
    note = "The extra $40 is on your next monthly bill. Those 12 seats are open."
    await load()
    return
  }
  if (body.url) {
    markPaying()
    location.href = body.url
  }
}

async function openPortal() {
  const result = await billingPortal("{}")
  if (result.signedOut) {
    renderSignIn()
    return
  }
  if (!result.ok) {
    note = result.offline
      ? "Virtuosity could not reach the payment service. Check the connection and try again."
      : (result.body.error || "The payment page did not open.")
    render()
    return
  }
  if (!result.body.url) {
    note = "The payment page did not open."
    render()
    return
  }
  markPaying()
  location.href = result.body.url
}

async function refreshCancelState() {
  const result = await billingPortal(JSON.stringify({ action: "lookup" }))
  if (!result.ok) return
  const body = result.body
  if (body.cancel_at_period_end) {
    scheduledEnd = body.ends_at || ""
    nextBillAt = ""
  } else {
    scheduledEnd = ""
    nextBillAt = body.ends_at || ""
  }
  if (body.status) {
    if (subscriptionLive(individualSub)) individualSub = { ...individualSub, status: body.status }
    else if (subscriptionLive(teacherSub)) teacherSub = { ...teacherSub, status: body.status }
  }
}

async function cancelSubscription() {
  note = ""
  busy = true
  render()
  const result = await billingPortal(JSON.stringify({ action: "cancel" }))
  busy = false
  if (result.signedOut) {
    renderSignIn()
    return
  }
  if (!result.ok) {
    note = result.offline
      ? "Virtuosity could not reach the payment service. Check the connection and try again."
      : (result.body.error || "The subscription could not be canceled.")
    confirmingCancel = false
    render()
    return
  }
  if (result.body.url && !result.body.canceled) {
    markPaying()
    location.href = result.body.url
    return
  }
  confirmingCancel = false
  scheduledEnd = result.body.ends_at || scheduledEnd
  nextBillAt = ""
  if (!scheduledEnd) note = "Canceled. This subscription will not renew."
  render()
}

async function billingPortal(payload) {
  const { data: sessionData } = await supabase.auth.getSession()
  const token = sessionData.session?.access_token
  if (!token) return { ok: false, signedOut: true, offline: false, body: {} }
  let response
  try {
    response = await fetch(`${projectURL}/functions/v1/billing-portal`, {
      method: "POST",
      headers: {
        apikey: publishableKey,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: payload,
    })
  } catch {
    return { ok: false, signedOut: false, offline: true, body: {} }
  }
  const body = await response.json().catch(() => ({}))
  if (!response.ok || body.error) return { ok: false, signedOut: false, offline: false, body }
  return { ok: true, signedOut: false, offline: false, body }
}

const payingKey = "virtuosity-paying"
let poll = 0
let pollTries = 0
let refreshQueued = false

function markPaying() {
  sessionStorage.setItem(payingKey, "1")
}

function cameFromPayment() {
  const paid = new URLSearchParams(location.search).get("paid") === "1"
  const marked = sessionStorage.getItem(payingKey) === "1"
  if (marked) sessionStorage.removeItem(payingKey)
  return paid || marked
}

function isCovered(record) {
  return Boolean(
    record
    && (record.individual_paid || record.teacher_paid || record.in_classroom || (record.allowed && !record.trial_open))
  )
}

function clearPaidQuery() {
  const url = new URL(location.href)
  if (!url.searchParams.has("paid")) return
  url.searchParams.delete("paid")
  history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`)
}

async function refreshShown(untilPaid) {
  const { data } = await supabase.auth.getSession()
  if (!data.session || busy) return
  await load()
  if (!untilPaid) return
  if (isCovered(account)) {
    clearPaidQuery()
    return
  }
  if (poll) return
  pollTries = 0
  poll = setInterval(async () => {
    pollTries += 1
    if (!busy) await load()
    if (isCovered(account) || pollTries >= 8) {
      clearInterval(poll)
      poll = 0
      clearPaidQuery()
    }
  }, 1500)
}

function requestRefresh(untilPaid) {
  if (refreshQueued) return
  refreshQueued = true
  setTimeout(() => {
    refreshQueued = false
    refreshShown(untilPaid)
  }, 50)
}

function watchReturn() {
  window.addEventListener("pageshow", (event) => {
    const untilPaid = cameFromPayment()
    if (event.persisted || untilPaid) requestRefresh(untilPaid)
  })
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return
    requestRefresh(cameFromPayment())
  })
}

async function sendDocuments() {
  const input = app.querySelector("#documents")
  const files = [...(input?.files || [])]
  if (files.length === 0) {
    note = "Choose a document first."
    render()
    return
  }
  note = ""
  const { data: userData } = await supabase.auth.getUser()
  const user = userData.user
  if (!user) return
  for (const file of files) {
    const clean = file.name.replace(/[^\w.\-]+/g, "-") || "document"
    const path = `${user.id}/${crypto.randomUUID()}-${clean}`
    const { error } = await supabase.storage.from("teacher-documents").upload(path, file)
    if (error) {
      note = error.message
      render()
      return
    }
  }
  await act(() => supabase.rpc("submit_teacher_documents"))
}

async function loadSeats() {
  const { data } = await supabase
    .from("seats")
    .select("id,invited_email,status")
    .eq("teacher_id", account.user_id)
    .in("status", ["invited", "active"])
    .order("created_at", { ascending: true })
  seats = data || []
}

async function act(call) {
  note = ""
  const { error } = await call()
  if (error) note = error.message
  await load()
}

async function signOut() {
  await supabase.auth.signOut()
  account = null
  individualSub = null
  teacherSub = null
  scheduledEnd = ""
  nextBillAt = ""
  confirmingCancel = false
  note = ""
  view = "home"
  renderSignIn()
}

function setBusy(form, value) {
  form.querySelector("button").disabled = value
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
}
