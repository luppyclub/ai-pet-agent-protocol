import type { FeedRequestRow } from "./db.js";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export const CONFIRM_PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
} as const;

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 34rem; margin: 2.5rem auto; padding: 0 1rem; color: #111; line-height: 1.45; }
    .card { border: 1px solid #d4d4d8; border-radius: 10px; padding: 1.25rem; }
    h1 { font-size: 1.25rem; margin: 0 0 1rem; }
    dl { display: grid; grid-template-columns: auto 1fr; gap: 0.4rem 1rem; margin: 0 0 1rem; }
    dt { color: #52525b; font-size: 0.9rem; }
    dd { margin: 0; font-family: ui-monospace, monospace; font-size: 0.9rem; word-break: break-all; }
    label { display: block; font-size: 0.9rem; margin: 0.75rem 0 0.25rem; font-weight: 500; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 0.5rem 0.6rem; border: 1px solid #a1a1aa; border-radius: 6px; font-size: 0.95rem; }
    .hint { font-size: 0.82rem; color: #52525b; margin: 0.25rem 0 0; }
    .meta { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; margin-bottom: 1rem; padding-bottom: 0.75rem; border-bottom: 1px solid #e4e4e7; font-size: 0.85rem; color: #52525b; }
    .meta a { color: #166534; text-decoration: none; font-weight: 500; }
    .meta a:hover { text-decoration: underline; }
    .inline-form { display: inline; margin: 0; }
    button.link { background: none; border: none; padding: 0; font-size: 0.85rem; color: #52525b; font-weight: 500; text-decoration: underline; cursor: pointer; }
    .checkbox { display: flex; align-items: center; gap: 0.5rem; margin-top: 0.75rem; font-size: 0.88rem; font-weight: 400; color: #27272a; }
    .actions { display: flex; gap: 0.75rem; margin-top: 1.25rem; }
    button { padding: 0.55rem 1rem; border-radius: 6px; border: 1px solid transparent; font-size: 0.95rem; cursor: pointer; font-weight: 600; }
    button.confirm { background: #166534; color: #fff; }
    button.deny { background: #fff; color: #991b1b; border-color: #dc2626; }
    .notice { padding: 0.75rem; border-radius: 6px; margin-bottom: 1rem; font-size: 0.92rem; }
    .ok { background: #dcfce7; color: #14532d; }
    .warn { background: #fef3c7; color: #78350f; }
    .err { background: #fee2e2; color: #7f1d1d; }
    ul.req-list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 0.75rem; }
    ul.req-list li { border: 1px solid #e4e4e7; border-radius: 8px; padding: 0.85rem; display: flex; justify-content: space-between; align-items: center; gap: 0.75rem; }
    ul.req-list .req-info { font-size: 0.9rem; }
    ul.req-list .req-sub { font-size: 0.8rem; color: #52525b; font-family: ui-monospace, monospace; }
    a.btn { display: inline-block; padding: 0.45rem 0.8rem; border-radius: 6px; background: #166534; color: #fff; text-decoration: none; font-size: 0.88rem; font-weight: 600; white-space: nowrap; }
  </style>
</head>
<body>
  <div class="card">
    ${body}
  </div>
</body>
</html>`;
}

export interface ConfirmPageSession {
  role: "owner" | "helper";
  principalId: string;
  csrfToken: string;
}

function renderSessionBar(session: ConfirmPageSession, showInboxLink: boolean): string {
  const left = showInboxLink
    ? `<a href="/confirm">&larr; Pending requests</a>`
    : `<span>Signed in as <strong>${escapeHtml(session.role)}</strong> (${escapeHtml(session.principalId)})</span>`;
  return `<div class="meta">
    ${left}
    <form class="inline-form" method="post" action="/confirm/logout">
      <input type="hidden" name="csrf_token" value="${escapeHtml(session.csrfToken)}">
      <button class="link" type="submit">Sign out</button>
    </form>
  </div>`;
}

export function renderConfirmPage(params: {
  request: FeedRequestRow;
  deviceName: string;
  effectiveStatus: string;
  notice?: { kind: "ok" | "warn" | "err"; text: string };
  session?: ConfirmPageSession | null;
}): string {
  const { request, deviceName, effectiveStatus, notice, session } = params;
  const sessionBar = session ? renderSessionBar(session, true) : "";
  const noticeHtml = notice
    ? `<div class="notice ${notice.kind}">${escapeHtml(notice.text)}</div>`
    : "";
  const reasonRow = request.reason
    ? `<dt>Note</dt><dd>${escapeHtml(request.reason)}</dd>`
    : "";
  const commandRow = request.command_id
    ? `<dt>Command ID</dt><dd>${escapeHtml(request.command_id)}</dd>`
    : "";

  const formHtml =
    effectiveStatus === "pending"
      ? session
        ? `<form method="post" action="/confirm/${escapeHtml(encodeURIComponent(request.request_id))}">
            <input type="hidden" name="csrf_token" value="${escapeHtml(session.csrfToken)}">
            <p class="hint">Signed in as <strong>${escapeHtml(session.role)}</strong> (${escapeHtml(session.principalId)}). Confirmation runs once and sends a single command to the device.</p>
            <div class="actions">
              <button class="confirm" type="submit" name="action" value="confirm">Confirm feed (${escapeHtml(String(request.amount_g))} g)</button>
              <button class="deny" type="submit" name="action" value="deny">Deny</button>
            </div>
          </form>`
        : `<form method="post" action="/confirm/${escapeHtml(encodeURIComponent(request.request_id))}">
            <label for="token">Owner or helper bearer token</label>
            <input id="token" name="token" type="password" autocomplete="off" placeholder="Optional if using one-time code">
            <label class="checkbox">
              <input type="checkbox" name="remember" value="1" checked>
              Keep this browser signed in (12 hours, bearer token only)
            </label>
            <label for="code">One-time confirmation code</label>
            <input id="code" name="code" type="password" autocomplete="off" placeholder="From gateway log (optional if using token)">
            <p class="hint">Enter your bearer token once to sign in this browser, or use the one-time code from the gateway log. Confirmation runs once and sends a single command to the device.</p>
            <div class="actions">
              <button class="confirm" type="submit" name="action" value="confirm">Confirm feed (${escapeHtml(String(request.amount_g))} g)</button>
              <button class="deny" type="submit" name="action" value="deny">Deny</button>
            </div>
          </form>`
      : `<p class="hint">This request is <strong>${escapeHtml(effectiveStatus)}</strong> and cannot be confirmed again.</p>`;

  return layout(
    `Confirm feed request ${request.request_id}`,
    `${sessionBar}
     <h1>Assistant feed request</h1>
     ${noticeHtml}
     <dl>
       <dt>Request ID</dt><dd>${escapeHtml(request.request_id)}</dd>
       <dt>Device</dt><dd>${escapeHtml(deviceName)} (${escapeHtml(request.device_id)})</dd>
       <dt>Amount</dt><dd>${escapeHtml(String(request.amount_g))} g</dd>
       <dt>Assistant</dt><dd>${escapeHtml(request.assistant_id)}</dd>
       <dt>Status</dt><dd>${escapeHtml(effectiveStatus)}</dd>
       <dt>Expires at</dt><dd>${escapeHtml(request.expires_at)}</dd>
       ${reasonRow}
       ${commandRow}
     </dl>
     ${formHtml}`,
  );
}

export function renderConfirmInboxPage(params: {
  session: ConfirmPageSession | null;
  requests?: Array<{ request: FeedRequestRow; deviceName: string }>;
  notice?: { kind: "ok" | "warn" | "err"; text: string };
}): string {
  const { session, requests = [], notice } = params;
  const noticeHtml = notice
    ? `<div class="notice ${notice.kind}">${escapeHtml(notice.text)}</div>`
    : "";

  if (!session) {
    return layout(
      "Sign in — AIPAP feed confirmations",
      `<h1>Sign in to confirm feed requests</h1>
       ${noticeHtml}
       <form method="post" action="/confirm/login">
         <label for="token">Owner or helper bearer token</label>
         <input id="token" name="token" type="password" autocomplete="off" required placeholder="Paste once to sign in this browser">
         <p class="hint">Stores a revocable HttpOnly session cookie for 12 hours on this browser. Assistant tokens are rejected. You can also open a single-use sign-in link from <code>POST /v1/confirm-sessions</code>.</p>
         <div class="actions">
           <button class="confirm" type="submit">Sign in</button>
         </div>
       </form>`,
    );
  }

  const listHtml =
    requests.length === 0
      ? `<p class="hint">No pending feed requests.</p>`
      : `<ul class="req-list">${requests
          .map(
            ({ request, deviceName }) => `<li>
              <div class="req-info">
                <div><strong>${escapeHtml(String(request.amount_g))} g</strong> &middot; ${escapeHtml(deviceName)}</div>
                <div class="req-sub">${escapeHtml(request.request_id)} &middot; expires ${escapeHtml(request.expires_at)}</div>
              </div>
              <a class="btn" href="/confirm/${escapeHtml(encodeURIComponent(request.request_id))}">Review</a>
            </li>`,
          )
          .join("")}</ul>`;

  return layout(
    "Pending feed requests",
    `${renderSessionBar(session, false)}
     <h1>Pending feed requests</h1>
     ${noticeHtml}
     ${listHtml}`,
  );
}

export function renderConfirmErrorPage(title: string, message: string): string {
  return layout(
    title,
    `<h1>${escapeHtml(title)}</h1><div class="notice err">${escapeHtml(message)}</div>`,
  );
}
