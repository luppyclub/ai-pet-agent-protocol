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
    .actions { display: flex; gap: 0.75rem; margin-top: 1.25rem; }
    button { padding: 0.55rem 1rem; border-radius: 6px; border: 1px solid transparent; font-size: 0.95rem; cursor: pointer; font-weight: 600; }
    button.confirm { background: #166534; color: #fff; }
    button.deny { background: #fff; color: #991b1b; border-color: #dc2626; }
    .notice { padding: 0.75rem; border-radius: 6px; margin-bottom: 1rem; font-size: 0.92rem; }
    .ok { background: #dcfce7; color: #14532d; }
    .warn { background: #fef3c7; color: #78350f; }
    .err { background: #fee2e2; color: #7f1d1d; }
  </style>
</head>
<body>
  <div class="card">
    ${body}
  </div>
</body>
</html>`;
}

export function renderConfirmPage(params: {
  request: FeedRequestRow;
  deviceName: string;
  effectiveStatus: string;
  notice?: { kind: "ok" | "warn" | "err"; text: string };
}): string {
  const { request, deviceName, effectiveStatus, notice } = params;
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
      ? `<form method="post" action="/confirm/${escapeHtml(encodeURIComponent(request.request_id))}">
          <label for="token">Owner or helper bearer token</label>
          <input id="token" name="token" type="password" autocomplete="off" placeholder="Optional if using one-time code">
          <label for="code">One-time confirmation code</label>
          <input id="code" name="code" type="password" autocomplete="off" placeholder="From gateway log (optional if using token)">
          <p class="hint">Provide either your bearer token or the one-time code. Confirmation runs once and sends a single command to the device.</p>
          <div class="actions">
            <button class="confirm" type="submit" name="action" value="confirm">Confirm feed (${escapeHtml(String(request.amount_g))} g)</button>
            <button class="deny" type="submit" name="action" value="deny">Deny</button>
          </div>
        </form>`
      : `<p class="hint">This request is <strong>${escapeHtml(effectiveStatus)}</strong> and cannot be confirmed again.</p>`;

  return layout(
    `Confirm feed request ${request.request_id}`,
    `<h1>Assistant feed request</h1>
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

export function renderConfirmErrorPage(title: string, message: string): string {
  return layout(
    title,
    `<h1>${escapeHtml(title)}</h1><div class="notice err">${escapeHtml(message)}</div>`,
  );
}
