# admin_api

API behind the admin console (`aws/admin`). Slice 1: reference codes. Slice 2: applications queue and review. Slice 3a: Risk configuration, IT account setup, Sales decisions. Slice 3b: comments, messages, customer replies. Slice 4: document renewals, staff users, approved/risk data.

- **Source:** `admin_api/index.mjs`. `model.mjs` and `email.mjs` are **generated at build time** from `application/model.mjs` and `create_account/email.mjs` (listed in `admin_api/.shared`); don't edit the copies.
- **Deployed as:** `hsh-admin-api`
- **Called by:** admin console with `Authorization: Bearer <ID token>` (JWT authorizer `hsh-admin-jwt`, pool `hsh-admin`)
- **Uses:** DynamoDB `hsh-onboarding-accounts` (scan/get/update), `hsh-onboarding-applications` (read), `hsh-onboarding-reference-codes` (mark replaced), Lambda `hsh-code-generator`, SES

## Teams and permissions

Cognito groups in `hsh-admin`: `compliance`, `risk`, `it`, `sales`, `super-admin` (all areas), `team-lead` (flag, no extra rights yet).
Rules follow the design's permission matrix (`registration/hsh-admin-site/index.html`, `PERMS`):

| Permission | Groups |
|---|---|
| View reference codes | super-admin, compliance, it, sales |
| Generate / resend / reissue codes | super-admin, sales |
| View applications (queue, overview) | super-admin, compliance, risk, it, sales |
| View / download documents | super-admin, compliance, risk, sales (not IT) |
| Compliance approve, document requests | super-admin, compliance |
| Account configuration | super-admin, risk |
| Company account, platform logins | super-admin, it |
| Send requests, complete onboarding, add messages (emails the customer) | super-admin, sales |
| Approve / reject routes | kept for later; no longer in the console (Compliance decides on documents; Sales completes) |
| Add internal comments | super-admin, compliance, risk, sales |
| Resolve / reopen comments | super-admin, sales |
| View document renewals | all teams |
| Request update / mark renewed | super-admin, sales |
| Manage staff users | super-admin (nobody suspends themselves) |
| Resend account setup email to IT | super-admin, risk, sales |

Generating a code is `POST /admin/accounts` (`hsh-create-account`, `ALLOWED_GROUPS` default `super-admin,sales`).

## Routes

| Route | Body | Returns |
|---|---|---|
| `GET /admin/codes` | | `{ codes: [ { accountId, companyName, customerName, email, accountType, accountTypeLabel, referenceCode (HSH-XXXX-XXXX), issuedAt, expiresAt, createdByEmail, status } ] }`, newest first |
| `POST /admin/codes/resend` | `{ accountId }` | `{ ok }`; emails the current code again (409 if expired) |
| `POST /admin/codes/reissue` | `{ accountId }` | `{ code }`; new code (30 days), old code marked `replaced` (stops working), email sent |

**Code status**
| Status | Rule |
|---|---|
| Completed | application `SUBMITTED` |
| In use | application saved at least once |
| Expired | `referenceCodeExpiresAt` passed |
| Not yet used | otherwise |

403 `Your team doesn't have access to this` when the caller's groups aren't allowed.

### Applications

| Route | Body / query | Returns |
|---|---|---|
| `GET /admin/applications` | | `{ applications: [ { accountId, companyName, customerName, email, accountType(Label), referenceCode, applicationRef, submittedAt, updatedAt, status, stage, stageTeam, openRequests } ] }` (every account; status `Not submitted` until submitted) |
| `GET /admin/applications/{accountId}` | | `{ account, application: { status, data, submittedAt, applicationRef, progress }, requirements, review, documents }` (`documents` only for teams allowed to see them) |
| `GET /admin/applications/{accountId}/file` | `?key=&download=1` | `{ url }`: signed S3 link, 5 min; key must belong to that account; **every access is logged** (`msg: "document access"`, who, key) |
| `POST /admin/applications/{accountId}/compliance-approve` | | `{ review }`: stage 2 → 3 (internal; customer not notified) |
| `POST /admin/applications/{accountId}/document-requests` | `{ docs: [names] }` | `{ review }`: Compliance's own draft (`toSales` unset) |
| `POST /admin/applications/{accountId}/document-requests` | `{ submit: true }` | `{ review }`: Compliance's hand-over — stamps `toSales` on every request and comment that has none. 409 when there is nothing new. Already-stamped items are untouched, so nothing is handed over twice |
| `POST /admin/applications/{accountId}/document-requests/remove` | `{ id }` | `{ review }`: only unsent requests |

| `PUT /admin/applications/{accountId}/config` | `{ config, note }` | `{ review }`: stage ≥ 3. Once confirmed, each save records a revision with the changed fields |
| `POST /admin/applications/{accountId}/config/confirm` | | `{ review, setupEmail }`: needs a risk status. **Account setup is currently outside the system:** emails the setup summary to `ACCOUNT_SETUP_EMAILS` and moves stage 3 → **5** (stage 4 recorded as "Emailed to IT", `review.setupByEmail = true`) |
| `POST /admin/applications/{accountId}/setup-email` | | Resends the setup summary (stage ≥ 4); logged in history |
| *(IT routes below are kept but unused while IT is hidden)* | | |
| `POST /admin/applications/{accountId}/company-account` | `{ name, type }` | `{ review }`: stage ≥ 4, once |
| `POST /admin/applications/{accountId}/logins` | `{ ids? }` (default all) | `{ review }`: usernames `<ACCOUNT>.<first>.<last3>`; when everyone has a login, stage 4 → 5 |
| `POST /admin/applications/{accountId}/send-requests` | `{ texts: { requestId: edited text } }` | `{ review }`: unsent requests sent, status **Info requested**, email to applicant |
| `POST /admin/applications/{accountId}/approve` | | `{ review }`: stage ≥ 3; status **Approved**, email |
| `POST /admin/applications/{accountId}/reject` | `{ reason (fixed list), note }` | `{ review }`: status **Rejected**, email with the reason (note stays internal) |
| `POST /admin/applications/{accountId}/release-access` | | **Sales completes the onboarding** (button "Complete onboarding"): stage 5 → 6, sets **Approved** if it isn't already, and emails the applicant. Not allowed once Rejected |

| `POST /admin/applications/{accountId}/comments` | `{ target: "general" (internal note), "other" (shared box) or document id, text }` | `{ review }`: internal comment (never shown to the customer). Visible to Compliance only until the hand-over stamps `toSales` |
| `POST /admin/applications/{accountId}/comments` | `{ remove: <id> }` | `{ review }`: deletes a comment while it is still the author's draft (`toSales: null`). 403 for anyone but the author (or super-admin), 409 once it has been submitted to Sales or if it predates the hand-over |
| `POST /admin/applications/{accountId}/comments/resolve` | `{ id, open }` | `{ review }` |
| `POST /admin/applications/{accountId}/messages` | `{ text }` | `{ review }`: free-text item queued with document requests (`kind: "message"`), sent by send-requests |

### Document renewals
| Route | Body | Returns |
|---|---|---|
| `GET /admin/renewals` | | `{ renewals: [ { accountId, docId, doc, holder, company, contact, accountName, expiry, days, status, requestedAt, history } ], windowDays: 60 }` |
| `POST /admin/renewals/request` | `{ accountId, docId }` | Marks "Renewal requested" and emails the customer |
| `POST /admin/renewals/renewed` | `{ accountId, docId, expiry, note }` | Records the new expiry (history kept) |

Dated documents on submitted, not rejected applications: individual passport, shareholder and CSA passports, KYC licences, import/export licence expiry. Status: Expired (past), Expiring soon (≤ 60 days), Renewal requested, Up to date. Stored as `review.renewals[docId] = { expiry, requestedAt, requestedBy, history }`.

### Staff users (Cognito `hsh-admin`)
| Route | Body | Effect |
|---|---|---|
| `GET /admin/users` | | `{ users: [ { username, email, name, team, teamLead, superAdmin, enabled, status, createdAt } ] }` |
| `POST /admin/users` | `{ name, email, team, teamLead, superAdmin }` | Creates the user (email verified, no invitation or password) and adds groups |
| `POST /admin/users/{username}/access` | `{ team, teamLead, superAdmin }` | Changes groups, then signs the user out so the new groups apply |
| `POST /admin/users/{username}/status` | `{ enabled }` | Suspend (disable and sign out everywhere) or reactivate |

`GET /admin/applications` rows also carry `approvedAt, approvedBy, completedAt, risk, config (after confirmation), companyAccount, logins, uen` for the Approved accounts and Risk control pages.

Customer replies: when the customer uploads files for sent requests and presses Send, each request gets `files` and `respondedAt`, and `appStatus` goes back to **Under review** (history "Customer sent N requested items"). Files open through `…/file` like other documents.

Configuration options, account types and reject reasons come back in the detail response under `options` (defined in `index.mjs`: `CONFIG_FIELDS`, `PRODUCTS`, `COMPANY_ACCOUNT_TYPES`, `REJECT_REASONS`).
**Passwords are never generated, shown or stored** (differs from the design): the trading platform issues sign-in instructions.
Customer emails: `admin_api/customer-email.mjs` (optional env `ONBOARDING_BASE_URL` adds a link).

**Review state** is stored on the application item as `review` (never inside the customer's `data`):
`{ stage (2 Compliance, 3 Risk, 4 Account setup, 5 Complete, 6 done), config, configRevisions, companyAccount, logins, decision, comments, appStatus (Under review | Info requested | Approved | Rejected; what the customer is told; "Not submitted" in lists means there is no application yet), stages: { "<n>": { at, by } }, requests: [ { id, doc, text, byEmail, byTeam, at, sent, toSales, toSalesBy } ], history: [ { what, at, byEmail, byTeam } ], rev }`.
Changes use optimistic locking on `rev`: if two staff act at once, the second gets 409 and reloads. A submitted application with no `review` yet is treated as stage 2 / Under review. The earlier values "New" and "Unable to proceed" are mapped on read.

## Configuration

| env var | default |
|---|---|
| `ACCOUNTS_TABLE` | `hsh-onboarding-accounts` |
| `APPLICATIONS_TABLE` | `hsh-onboarding-applications` |
| `CODES_TABLE` | `hsh-onboarding-reference-codes` |
| `CODE_GENERATOR_FUNCTION` | `hsh-code-generator` |
| `BUCKET` | `hsh-onboarding-documents-dev-240815058625` |
| `ADMIN_POOL_ID` | `ap-southeast-1_ok2bbIgN7` |
| `ACCOUNT_SETUP_EMAILS` | (none) comma-separated IT address(es) for the account setup summary. If empty, confirming still works but history notes the email was not sent |
| `FROM_ADDRESS` | (required) `hsh.technology.org@gmail.com` (dev) |
| `FROM_NAME` | `HSH Onboarding` |

## Permissions
Role `hsh-lambda-admin-api` (`manager/iam/hsh-lambda-admin-api.json`) plus `AWSLambdaBasicExecutionRole`.

## Build note
Bundles `@aws-sdk/s3-request-presigner` (`dependencies`), so `build.sh` runs `npm install`.

## Deploy

    ./build.sh admin_api
