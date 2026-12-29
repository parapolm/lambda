import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  BatchGetCommand, DynamoDBDocumentClient, ScanCommand, UpdateCommand, GetCommand,
} from "@aws-sdk/lib-dynamodb";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import {
  CognitoIdentityProviderClient, ListUsersCommand, AdminListGroupsForUserCommand, AdminCreateUserCommand,
  AdminAddUserToGroupCommand, AdminRemoveUserFromGroupCommand, AdminDisableUserCommand, AdminEnableUserCommand,
  AdminUserGlobalSignOutCommand, AdminDeleteUserCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { randomUUID } from "node:crypto";
import { sendReferenceCodeEmail } from "./email.mjs";
import {
  addressLine, ACCOUNT_TYPES, accountTypeLabel, completion, documentGroups, FILE_TYPES, fullName, isIndividual,
  isValidSlot, MAX_FILE_BYTES, MULTI_SLOTS, requirementsFor } from "./model.mjs";
import { emailAccessReleased, emailApproved, emailInfoRequest, emailRejected, emailRenewalRequest } from "./customer-email.mjs";

/** Configuration that identifies this environment's own resources. */
function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set on this function — see aws/manager/cloudformation/30-api.yaml`);
  return value;
}

// Table names are the same in every account, so these are defaults rather than settings.
const ACCOUNTS_TABLE = process.env.ACCOUNTS_TABLE || "hsh-onboarding-accounts";
const APPLICATIONS_TABLE = process.env.APPLICATIONS_TABLE || "hsh-onboarding-applications";
const CODES_TABLE = process.env.CODES_TABLE || "hsh-onboarding-reference-codes";
const CODE_GENERATOR_FUNCTION = process.env.CODE_GENERATOR_FUNCTION || "hsh-code-generator";
// Account-specific, so there is no default: a wrong bucket or user pool is a function
// reading another environment's data, which fails in ways that are hard to read. Missing
// is better — it stops here, with the name of what was not set.
const BUCKET = required("BUCKET");
const URL_TTL_SECONDS = 300;
// The stack sets ADMIN_USER_POOL_ID, as it does for every other function; the older name is
// still read so an environment deployed before this is not broken by the rename. The dev
// pool is the last resort, for the dev account where nothing sets either.
const ADMIN_POOL_ID = required("ADMIN_USER_POOL_ID");
const RENEWAL_WINDOW_DAYS = 60;
/**
 * Account setup happens outside this system for now: when Risk confirms, the details are emailed here
 * (comma-separated). IT is hidden from the console meanwhile.
 */



/**
 * Team permissions (design: registration/hsh-admin-site/index.html, PERMS).
 * Groups in the hsh-admin pool: compliance, risk, it, sales, super-admin (all areas), team-lead (flag).
 */
const CAN = {
  viewCodes: ["super-admin", "compliance", "sales"],
  manageCodes: ["super-admin", "sales"],
  viewApplications: ["super-admin", "compliance", "risk", "sales"],
  viewDocuments: ["super-admin", "compliance", "risk", "sales"],
  complianceReview: ["super-admin", "compliance"],
  riskConfig: ["super-admin", "risk"],
  salesDecision: ["super-admin", "sales"],
  comment: ["super-admin", "compliance", "risk", "sales"],
  resolveComment: ["super-admin", "compliance"],
  respondComment: ["super-admin", "sales"],
  manageRenewals: ["super-admin", "sales"],
  manageUsers: ["super-admin"],
  deleteUser: ["super-admin"],
  uploadForCustomer: ["super-admin", "sales"],
  setProducts: ["super-admin", "sales"],
};

/** Account configuration set by Risk (design: CFG, RATECOLS, products). Numbers are stored as strings as typed. */
export const CONFIG_FIELDS = {
  collateral: { label: "Collateral type", options: ["Cash", "Gold"] },
  nopGold: { label: "NOP — Gold (USD)" },
  nopSilver: { label: "NOP — Silver (USD)" },
  margin: { label: "Initial margin (%)" },
  call: { label: "Margin call (%)" },
  close: { label: "Close-out (%)" },
  advance: { label: "Advance payment (%)" },
  r_usdP: { label: "Interest +USD (HSH Pay, % p.a.)" },
  r_usdN: { label: "Interest −USD (HSH Charge, % p.a.)" },
  r_xauP: { label: "Interest +XAU (HSH Charge, % p.a.)" },
  r_xauN: { label: "Interest −XAU (HSH Pay, % p.a.)" },
  r_xagP: { label: "Interest +XAG (HSH Charge, % p.a.)" },
  r_xagN: { label: "Interest −XAG (HSH Pay, % p.a.)" },
};
export const PRODUCTS = ["Gold", "Silver"];
export const COMPANY_ACCOUNT_TYPES = Object.values(ACCOUNT_TYPES);
export const REJECT_REASONS = [
  "Required documents were not provided.",
  "The documents provided were incomplete.",
  "The documents provided could not be verified.",
  "The information provided could not be verified.",
  "Additional information required for verification was not provided.",
  "The information provided does not meet our account opening requirements.",
  "We are unable to proceed with your application at this time.",
];

function cleanConfig(input) {
  const out = {};
  for (const [k, def] of Object.entries(CONFIG_FIELDS)) {
    const v = String(input?.[k] ?? "").trim().slice(0, 40);
    if (def.options && v && !def.options.includes(v)) throw Object.assign(new Error(`${def.label} is not valid`), { status: 400 });
    if (!def.options && v && !/^-?[\d,]*\.?\d*$/.test(v)) throw Object.assign(new Error(`${def.label} must be a number`), { status: 400 });
    out[k] = v;
  }
  out.products = PRODUCTS.filter((p) => input?.products?.[p] === true);
  return out;
}

function configDiff(before, after) {
  const changes = [];
  for (const [k, def] of Object.entries(CONFIG_FIELDS)) {
    if ((before?.[k] ?? "") !== (after[k] ?? "")) changes.push({ f: def.label, from: before?.[k] ?? "", to: after[k] ?? "" });
  }
  for (const p of PRODUCTS) {
    const was = (before?.products ?? []).includes(p);
    const now = after.products.includes(p);
    if (was !== now) changes.push({ f: `Product · ${p}`, from: was ? "Allowed" : "Not allowed", to: now ? "Allowed" : "Not allowed" });
  }
  return changes;
}

/** Hand-off chain (design: STAGES). Stage 6 = complete. */
export const STAGES = [
  { n: 1, short: "Submitted", team: "Applicant" },
  { n: 2, short: "Compliance", team: "Compliance" },
  { n: 3, short: "Risk", team: "Risk" },
  // Stage 4 (account setup) happens outside this system; the number is kept so stored
  // applications are unaffected.
  { n: 5, short: "Complete", team: "Sales" },
];

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const lambda = new LambdaClient({});
const s3 = new S3Client({});
const cognito = new CognitoIdentityProviderClient({});

function response(statusCode, body) {
  return { statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(body) };
}

/** Caller from the hsh-admin JWT authorizer (ID token). `cognito:groups` arrives as "[a b]". */
function caller(event) {
  const claims = event?.requestContext?.authorizer?.jwt?.claims;
  if (!claims?.sub) return null;
  const raw = claims["cognito:groups"] ?? "";
  const groups = Array.isArray(raw) ? raw : String(raw).replace(/^\[|\]$/g, "").split(/[\s,]+/).filter(Boolean);
  return { sub: claims.sub, email: claims.email, groups };
}
const allowed = (who, perm) => who.groups.some((g) => CAN[perm].includes(g));

const displayCode = (code) => (code ? `HSH-${code.slice(0, 4)}-${code.slice(4)}` : "");

/** Reference code lifecycle as shown in the console. */
function codeStatus(account, application, now) {
  // A submitted application has no further use for its code, so expiry says nothing there.
  if (application?.status === "SUBMITTED") return "Completed";
  // Everywhere else expiry outranks activation. The code is what the customer signs in
  // with, and the codes table drops the row the moment it lapses — so an activated code
  // that has expired no longer works, and listing it as Activated reads as if it did.
  if (account.referenceCodeExpiresAt && account.referenceCodeExpiresAt <= now) return "Expired";
  if (application && application.version > 0) return "Activated";
  return "Pending activation";
}

async function scanAccounts() {
  const items = [];
  let ExclusiveStartKey;
  do {
    const out = await ddb.send(new ScanCommand({ TableName: ACCOUNTS_TABLE, ExclusiveStartKey }));
    items.push(...(out.Items ?? []).filter((i) => !String(i.accountId).startsWith("email#")));
    ExclusiveStartKey = out.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

async function applicationsFor(ids, projection = "codes") {
  const found = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    let keys = ids.slice(i, i + 100).map((accountId) => ({ accountId }));
    while (keys?.length) {
      const out = await ddb.send(new BatchGetCommand({
        RequestItems: { [APPLICATIONS_TABLE]: projection === "full"
          ? { Keys: keys, ProjectionExpression: "accountId, #s, version, submittedAt, updatedAt, applicationRef, review, #d.company.uen", ExpressionAttributeNames: { "#s": "status", "#d": "data" } }
          : { Keys: keys, ProjectionExpression: "accountId, #s, version, submittedAt, updatedAt", ExpressionAttributeNames: { "#s": "status" } } },
      }));
      (out.Responses?.[APPLICATIONS_TABLE] ?? []).forEach((a) => found.set(a.accountId, a));
      keys = out.UnprocessedKeys?.[APPLICATIONS_TABLE]?.Keys;
    }
  }
  return found;
}

function codeRow(account, application, now) {
  return {
    accountId: account.accountId,
    companyName: account.companyName ?? "",
    customerName: account.customerName ?? "",
    email: account.email ?? "",
    accountType: account.accountType,
    accountTypeLabel: accountTypeLabel(account.accountType),
    referenceCode: displayCode(account.referenceCode),
    issuedAt: account.referenceCodeIssuedAt ?? account.createdAt,
    expiresAt: account.referenceCodeExpiresAt ? new Date(account.referenceCodeExpiresAt * 1000).toISOString() : null,
    createdByEmail: account.createdByEmail ?? "",
    status: codeStatus(account, application, now),
  };
}

// GET /admin/codes
async function listCodes() {
  const now = Math.floor(Date.now() / 1000);
  const accounts = (await scanAccounts()).filter((a) => a.referenceCode);
  const apps = await applicationsFor(accounts.map((a) => a.accountId));
  const rows = accounts
    .map((a) => codeRow(a, apps.get(a.accountId), now))
    .sort((x, y) => String(y.issuedAt).localeCompare(String(x.issuedAt)));
  return response(200, { ok: true, codes: rows });
}

async function loadAccount(accountId) {
  if (!accountId || String(accountId).startsWith("email#")) return null;
  const { Item } = await ddb.send(new GetCommand({ TableName: ACCOUNTS_TABLE, Key: { accountId } }));
  return Item ?? null;
}

// ---------------------------------------------------------------------------
// Applications
// ---------------------------------------------------------------------------

/**
 * Review state kept on the application item (never part of the customer's `data`):
 * { stage, appStatus, stages: { "<n>": { at, by } }, requests: [{ id, doc, text, byEmail, byTeam, at, sent }], history: [...] }
 * appStatus is what the customer is told: Under review | Info requested | Approved | Rejected.
 */
/** Statuses: Not submitted (no application) · Under review · Info requested · Approved · Rejected. */
const APP_STATUS = { OLD_NEW: "New", OLD_REJECTED: "Unable to proceed" };

function reviewOf(app) {
  if (app?.status !== "SUBMITTED") return null;
  const stored = app.review ?? {};
  const appStatus = stored.appStatus === APP_STATUS.OLD_NEW ? "Under review"
    : stored.appStatus === APP_STATUS.OLD_REJECTED ? "Rejected"
    : stored.appStatus;
  return {
    stage: 2,
    appStatus: "Under review",
    stages: { 1: { at: app.submittedAt, by: "Applicant" } },
    requests: [],
    history: [],
    config: null,          // Risk: account configuration
    configRevisions: [],   // [{ what, at, byEmail, byTeam, changes?: [{ f, from, to }] }]
    companyAccount: null,  // IT: { name, type, at, byEmail }
    logins: [],            // IT: [{ id, name, email, role, username, status: "Created" | "Sent", createdAt, sentAt }]
    decision: null,        // Sales: { status, reason?, note?, at, byEmail }
    active: null,          // Compliance: { active, reason, at, byEmail } — absent means active
    comments: [],          // internal: [{ id, target: "general" | <document id>, text, at, byEmail, byTeam, open, resolvedAt?, resolvedBy? }]
    amlChecks: {},         // Compliance: { <check id>: { at, by } }
    riskRating: null,      // Compliance: { level: "Low" | "Medium" | "High", at, byEmail }
    products: null,        // Sales: ["Gold", "Silver"] — what the account may trade
    ...stored,
    ...(appStatus ? { appStatus } : {}),
  };
}

const teamOf = (who) =>
  who.groups.includes("super-admin") ? "Super admin"
  // Someone on more than one team is shown as "Compliance & Sales".
  : ["compliance", "risk", "sales"].filter((g) => who.groups.includes(g))
      .map((g) => g[0].toUpperCase() + g.slice(1)).join(" & ") || "Staff";

function queueRow(account, app) {
  const review = reviewOf(app);
  const stage = review ? STAGES.find((s) => s.n === review.stage) : null;
  return {
    accountId: account.accountId,
    companyName: account.companyName ?? "",
    customerName: account.customerName ?? "",
    email: account.email ?? "",
    accountType: account.accountType,
    accountTypeLabel: accountTypeLabel(account.accountType),
    referenceCode: displayCode(account.referenceCode),
    applicationRef: app?.applicationRef ?? "",
    submittedAt: app?.submittedAt ?? null,
    updatedAt: app?.updatedAt ?? null,
    status: review ? review.appStatus : "Not submitted",
    stage: review?.stage ?? null,
    stageTeam: review ? (review.stage > 5 ? "Complete" : stage?.team ?? "") : "",
    // Waiting for Sales to send: handed over by Compliance and not yet sent out.
    openRequests: (review?.requests ?? []).filter((r) => r.toSales !== null && !r.sent).length,
    // Comments Compliance handed over, for Sales' task list.
    // The internal note is a record the teams keep, not work waiting on Sales.
    openHandoverComments: (review?.comments ?? []).filter((c) => c.toSales !== null && c.open && c.target !== "general").length,
    // Answered by Sales and still open: Compliance's work, to read and resolve.
    answeredComments: (review?.comments ?? []).filter((c) => c.response && c.open && c.target !== "general").length,
    // Compliance has decided not to proceed and Sales has not told the applicant yet.
    complianceRejected: Boolean(review?.complianceRejection) && review?.appStatus !== "Rejected",
    // A reply the customer has sent that Compliance (stage 2) hasn't signed off yet.
    repliedRequests: review?.stage === 2 ? (review.requests ?? []).filter((r) => r.respondedAt).length : 0,
    repliedFiles: review?.stage === 2
      ? (review.requests ?? []).filter((r) => r.respondedAt).reduce((n, r) => n + (r.files ?? []).length, 0) : 0,
    // Filed by Sales on the customer's behalf. It arrived the same way a customer's own upload
    // does and is Compliance's to read, so it belongs in their task list while the application
    // is still theirs to decide; moving it on clears it, as a customer's reply does.
    staffFiles: review?.stage === 2
      ? Object.values(app?.data?.files ?? {}).filter((f) => f?.uploadedByStaff).length
        + (review.requests ?? []).reduce((n, r) =>
          n + (r.files ?? []).filter((f) => f?.uploadedByStaff).length, 0) : 0,
    repliedAt: review?.stage === 2 ? review.repliedAt ?? null : null,
    openComments: (review?.comments ?? []).filter((c) => c.open).length,
    approvedAt: review?.decision?.status === "Approved" ? review.decision.at : null,
    approvedBy: review?.decision?.status === "Approved" ? review.decision.byEmail : null,
    completedAt: review?.stages?.["5"]?.at ?? null,
    risk: review?.riskRating?.level ?? "",
    config: review?.stage > 3 ? review.config : null,
    companyAccount: review?.companyAccount?.name ?? "",
    logins: review?.logins?.length ?? 0,
    // Out of the application's own contents, so it waits for the customer to submit.
    uen: app?.status === "SUBMITTED" ? app?.data?.company?.uen ?? "" : "",
  };
}

// GET /admin/applications
async function listApplications() {
  const accounts = await scanAccounts();
  const apps = await applicationsFor(accounts.map((a) => a.accountId), "full");
  const rows = accounts
    .map((a) => queueRow(a, apps.get(a.accountId)))
    .sort((x, y) => String(y.submittedAt ?? y.updatedAt ?? "").localeCompare(String(x.submittedAt ?? x.updatedAt ?? "")));
  return response(200, { ok: true, applications: rows });
}

async function loadApplication(accountId) {
  if (!accountId || String(accountId).startsWith("email#")) return {};
  const [{ Item: account }, { Item: app }] = await Promise.all([
    ddb.send(new GetCommand({ TableName: ACCOUNTS_TABLE, Key: { accountId } })),
    ddb.send(new GetCommand({ TableName: APPLICATIONS_TABLE, Key: { accountId } })),
  ]);
  return { account, app };
}

// GET /admin/applications/{accountId}
async function getApplication(who, accountId) {
  const { account, app } = await loadApplication(accountId);
  if (!account) return response(404, { ok: false, error: "Application not found" });
  const showDocs = allowed(who, "viewDocuments");
  // Until the customer presses Submit the application is theirs, not ours: staff see
  // that one exists and when it was last touched, and nothing that is in it. Everything
  // derived from `data` — the answers, the documents, the people, the progress — waits.
  const submitted = app?.status === "SUBMITTED";
  return response(200, {
    ok: true,
    account: queueRow(account, app),
    application: app ? {
      status: app.status,
      data: submitted ? app.data : null,
      submittedAt: app.submittedAt ?? null,
      updatedAt: app.updatedAt,
      applicationRef: submitted ? app.applicationRef : "",
      progress: submitted ? completion(app.data, account.accountType) : null,
    } : null,
    requirements: requirementsFor(account.accountType),
    loginPeople: submitted ? loginPeople(app, account.accountType) : [],
    options: { configFields: CONFIG_FIELDS, products: PRODUCTS, companyAccountTypes: COMPANY_ACCOUNT_TYPES, rejectReasons: REJECT_REASONS },
    review: reviewOf(app),
    documents: showDocs && submitted ? documentGroups(app.data, account.accountType) : null,
  });
}

// GET /admin/applications/{accountId}/file?key=&download=1   (documents and files sent in reply to requests)
async function fileUrl(who, accountId, event) {
  const key = String(event?.queryStringParameters?.key ?? "");
  if (!accountId || !key.startsWith(`accounts/${accountId}/`)) return response(404, { ok: false, error: "File not found" });
  // A file uploaded into a draft is part of an application nobody has submitted yet.
  const { app } = await loadApplication(accountId);
  if (app?.status !== "SUBMITTED") return response(404, { ok: false, error: "File not found" });
  const download = event?.queryStringParameters?.download === "1";
  const url = await getSignedUrl(s3, new GetObjectCommand({
    Bucket: BUCKET,
    Key: key,
    ...(download ? { ResponseContentDisposition: `attachment; filename="${key.split("/").pop()}"` } : {}),
  }), { expiresIn: URL_TTL_SECONDS });
  // Audit trail: every document access by staff is logged.
  console.log(JSON.stringify({ msg: "document access", accountId, key, download, by: who.sub, email: who.email, groups: who.groups }));
  return response(200, { ok: true, url });
}

/**
 * POST /admin/applications/{accountId}/upload  { slot, contentType, size }
 * Sales uploads a document the customer sent by other means (email, in person). The browser
 * posts straight to S3 with these fields; nothing is recorded until /files confirms the key.
 */
async function createStaffUpload(who, accountId, input) {
  // A multi-file document ("bank-statement") is stored as "bank-statement-<id>" per file, so
  // each upload gets its own slot rather than overwriting the last one.
  const asked = String(input?.slot ?? "");
  const slot = MULTI_SLOTS.includes(asked) ? `${asked}-${randomUUID()}` : asked;
  const contentType = String(input?.contentType ?? "");
  const size = Number(input?.size);
  if (!isValidSlot(slot)) return response(400, { ok: false, error: "Unknown document" });
  if (!FILE_TYPES[contentType]) return response(400, { ok: false, error: "Upload a PDF, JPG or PNG file" });
  if (!(size > 0 && size <= MAX_FILE_BYTES)) {
    return response(400, { ok: false, error: `Files must be smaller than ${MAX_FILE_BYTES / 1_000_000} MB` });
  }
  const { account, app } = await loadApplication(accountId);
  if (!account || app?.status !== "SUBMITTED") return response(409, { ok: false, error: "This application hasn't been submitted yet" });

  const key = `accounts/${accountId}/${slot}/${randomUUID()}.${FILE_TYPES[contentType]}`;
  const { url, fields } = await createPresignedPost(s3, {
    Bucket: BUCKET,
    Key: key,
    Conditions: [["content-length-range", 1, MAX_FILE_BYTES], ["eq", "$Content-Type", contentType]],
    Fields: { "Content-Type": contentType },
    Expires: URL_TTL_SECONDS,
  });
  console.log(JSON.stringify({ msg: "staff upload url", accountId, slot, size, by: who.email }));
  // The slot comes back resolved, so the confirm step files it where the key actually is.
  return response(200, { ok: true, upload: { url, fields, key, slot } });
}

/**
 * POST /admin/applications/{accountId}/files  { slot, file: { key, name, size } }
 * Files the uploaded object against the document, exactly where the customer's own upload
 * would have landed, and records who did it on the customer's behalf.
 */
/**
 * Sales files a document against a request the customer was asked to answer — sent in by
 * email, or handed over in person. It joins the request's own files, marked with who filed
 * it so the record never implies the customer sent it themselves.
 */
async function fileAgainstRequest(who, accountId, app, slot, file, key) {
  const q = (app.review?.requests ?? []).find((x) => x.sent && slot.startsWith(`req-${x.id}-`));
  if (!q) return response(409, { ok: false, error: "That request is not open" });
  const r = await updateReview(accountId, (review) => {
    const target = review.requests.find((x) => x.id === q.id);
    target.files = [...(target.files ?? []).filter((f) => f.key !== key), {
      key,
      name: String(file.name ?? "file").slice(0, 200),
      size: Number(file.size) || 0,
      uploadedAt: new Date().toISOString(),
      uploadedByStaff: who.email,
    }];
    review.history.push({ ...stamp(who), what: `Filed a reply to "${q.doc}" on the customer's behalf` });
    return review;
  });
  if (r.error) return r.error;
  return await getApplication(who, accountId);
}

async function fileOnBehalf(who, accountId, input) {
  const slot = String(input?.slot ?? "");
  const file = input?.file ?? {};
  const key = String(file.key ?? "");
  if (!isValidSlot(slot)) return response(400, { ok: false, error: "Unknown document" });
  if (!key.startsWith(`accounts/${accountId}/${slot}/`)) return response(400, { ok: false, error: "That file does not belong to this document" });

  const { account, app } = await loadApplication(accountId);
  if (!account || app?.status !== "SUBMITTED") return response(409, { ok: false, error: "This application hasn't been submitted yet" });

  // A reply to a document request lives on the request, as the customer's own replies do,
  // so it shows against what was asked for rather than as a document of its own.
  if (slot.startsWith("req-")) return await fileAgainstRequest(who, accountId, app, slot, file, key);

  const data = structuredClone(app.data ?? {});
  data.files = { ...(data.files ?? {}) };
  // Replacing a document keeps the one it replaced, so the console can show what came before.
  const previous = data.files[slot];
  if (previous) {
    data.fileHistory = { ...(data.fileHistory ?? {}) };
    data.fileHistory[slot] = [...(data.fileHistory[slot] ?? []), { ...previous, replacedAt: new Date().toISOString(), replacedBy: who.email }].slice(-10);
  }
  data.files[slot] = {
    key,
    name: String(file.name ?? "file").slice(0, 200),
    size: Number(file.size) || 0,
    uploadedAt: new Date().toISOString(),
    // Who filed it, so the record never implies the customer uploaded it themselves.
    uploadedByStaff: who.email,
  };
  try {
    await ddb.send(new UpdateCommand({
      TableName: APPLICATIONS_TABLE,
      Key: { accountId },
      UpdateExpression: "SET #d = :data, version = :next, updatedAt = :now",
      ConditionExpression: "version = :v",
      ExpressionAttributeNames: { "#d": "data" },
      ExpressionAttributeValues: {
        ":data": data, ":v": app.version, ":next": (app.version ?? 0) + 1, ":now": new Date().toISOString(),
      },
    }));
  } catch (err) {
    if (err.name !== "ConditionalCheckFailedException") throw err;
    return response(409, { ok: false, error: "This application was just updated. Reload and try again." });
  }
  await updateReview(accountId, (review) => {
    review.history.push({ ...stamp(who), what: `${previous ? "Replaced" : "Uploaded"} on the customer's behalf: ${slot}` });
    // The document we are waiting on may be one we asked the customer for. Filing it here
    // answers that request as surely as their own upload would: without this the request
    // stays outstanding against a document that has arrived, and the applicant is left unable
    // to send their reply — the one thing still owed is the file already sitting above it.
    const asked = (review.requests ?? []).filter((q) => q.sent && !q.respondedAt && q.slot === slot);
    const answering = asked[asked.length - 1];
    if (answering) {
      answering.files = [...(answering.files ?? []).filter((f) => f.key !== key), {
        key, name: String(file.name ?? "file").slice(0, 200), size: Number(file.size) || 0,
        uploadedAt: new Date().toISOString(), uploadedByStaff: who.email,
      }];
      review.history.push({ ...stamp(who), what: `Filed against the request for "${answering.doc || slot}" on the customer's behalf` });
    }
    return review;
  });
  console.log(JSON.stringify({ msg: "staff upload filed", accountId, slot, key, by: who.email }));
  return await getApplication(who, accountId);
}

/** Applies a change to the review state with optimistic locking on the stored review. */
async function updateReview(accountId, change) {
  const { account, app } = await loadApplication(accountId);
  if (!account || app?.status !== "SUBMITTED") return { error: response(409, { ok: false, error: "This application hasn't been submitted yet" }) };
  const before = reviewOf(app);
  const next = change(structuredClone(before));
  if (next?.error) return next;
  next.rev = (before.rev ?? 0) + 1;
  try {
    await ddb.send(new UpdateCommand({
      TableName: APPLICATIONS_TABLE,
      Key: { accountId },
      UpdateExpression: "SET review = :next",
      // Two people acting at once: only the first change wins; the other reloads.
      ConditionExpression: app.review ? "review.rev = :rev" : "attribute_not_exists(review)",
      ExpressionAttributeValues: { ":next": next, ...(app.review ? { ":rev": before.rev ?? 0 } : {}) },
    }));
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") {
      return { error: response(409, { ok: false, error: "Someone else updated this application. Reload and try again." }) };
    }
    throw err;
  }
  return { review: next };
}

const stamp = (who) => ({ at: new Date().toISOString(), byEmail: who.email, byTeam: teamOf(who) });

/**
 * POST /admin/users/{username}/delete
 * Removes a staff login for good — for an invitation sent to the wrong address, which is the
 * only case where there is nothing to keep. A colleague who has left is suspended instead:
 * that keeps them in the list, where it is plain that they once had access.
 *
 * The record is unharmed either way. History, comments and decisions store the email address
 * as text, not a reference to the login, so deleting the login cannot blank a name.
 */
async function deleteUser(who, username) {
  const user = await findUser(username);
  if (!user) return response(404, { ok: false, error: "User not found" });
  if (user.username === who.sub) return response(409, { ok: false, error: "You can't delete yourself" });
  await cognito.send(new AdminDeleteUserCommand({ UserPoolId: ADMIN_POOL_ID, Username: user.username }));
  console.log(JSON.stringify({ msg: "staff user deleted", user: user.email, by: who.email }));
  return response(200, { ok: true });
}

// POST /admin/applications/{accountId}/compliance-approve
/**
 * The AML/CFT checks Compliance works through before approving the documents. Ids are stored in
 * the review, so renaming a label here keeps older ticks.
 */
const AML_CHECKS = [
  { id: "signatory", label: "Identity of authorised signatory verified" },
  { id: "ubo", label: "Beneficial owners (at least 25%) identified" },
  { id: "screening", label: "Sanctions and PEP screening" },
  { id: "funds", label: "Source of funds / business activity consistent" },
];

/**
 * POST /admin/applications/{accountId}/products  { products: ["Gold", …] }
 * Sales decides what the account may trade. Kept on the review rather than inside Risk's
 * configuration, so neither team's save can overwrite the other's work.
 */
async function setProducts(who, accountId, input) {
  const chosen = Array.isArray(input?.products) ? input.products.map(String) : [];
  const products = PRODUCTS.filter((p) => chosen.includes(p));
  const r = await updateReview(accountId, (review) => {
    const before = (review.products ?? []).join(", ");
    const after = products.join(", ");
    if (before === after) return review;
    review.products = products;
    review.history.push({ ...stamp(who), what: `Type of product set to ${after || "none"}` });
    return review;
  });
  if (r.error) return r.error;
  return response(200, { ok: true, review: r.review });
}

/**
 * POST /admin/applications/{accountId}/risk-rating  { level }
 * Compliance's own risk rating for the applicant. Separate from the Risk team's account
 * risk status, which is part of the account configuration.
 */
const RISK_LEVELS = ["Low", "Medium", "High"];
async function setRiskRating(who, accountId, input) {
  const level = String(input?.level ?? "");
  if (!RISK_LEVELS.includes(level)) return response(400, { ok: false, error: "Choose Low, Medium or High" });
  const r = await updateReview(accountId, (review) => {
    const s = stamp(who);
    if (review.riskRating?.level === level) return review;
    review.riskRating = { level, at: s.at, byEmail: s.byEmail };
    review.history.push({ ...s, what: `Risk assessment set to ${level}` });
    return review;
  });
  if (r.error) return r.error;
  return response(200, { ok: true, review: r.review });
}

// POST /admin/applications/{accountId}/aml-check  { id, done }
async function setAmlCheck(who, accountId, input) {
  const check = AML_CHECKS.find((c) => c.id === String(input?.id ?? ""));
  if (!check) return response(400, { ok: false, error: "Unknown check" });
  const done = Boolean(input?.done);
  const r = await updateReview(accountId, (review) => {
    const s = stamp(who);
    review.amlChecks = review.amlChecks ?? {};
    if (done) review.amlChecks[check.id] = { at: s.at, by: `${s.byEmail} · ${s.byTeam}` };
    else delete review.amlChecks[check.id];
    return review;
  });
  if (r.error) return r.error;
  return response(200, { ok: true, review: r.review });
}

async function complianceApprove(who, accountId) {
  const r = await updateReview(accountId, (review) => {
    if (review.appStatus === "Rejected") return { error: response(409, { ok: false, error: "This application has been rejected" }) };
    if (review.complianceRejection) return { error: response(409, { ok: false, error: "Compliance has rejected this application" }) };
    if (review.stage !== 2) return { error: response(409, { ok: false, error: "Compliance has already approved this application" }) };
    const s = stamp(who);
    review.stages["2"] = { at: s.at, by: `${s.byEmail} · ${s.byTeam}` };
    review.stage = 3;
    review.history.push({ ...s, what: "Documents approved by Compliance — passed to Risk" });
    return review;
  });
  if (r.error) return r.error;
  console.log(JSON.stringify({ msg: "compliance approved", accountId, by: who.sub }));
  return response(200, { ok: true, review: r.review });
}

/**
 * POST /admin/applications/{accountId}/document-requests  { reject: { reason, note } }
 * Compliance's decision not to proceed. It is internal: the applicant is told nothing and
 * their status page does not change, because every word that reaches a customer goes out
 * through Sales. Sales sees the recommendation and makes the customer-facing rejection.
 */
async function complianceReject(who, accountId, input) {
  const reason = String(input?.reason ?? "");
  if (!REJECT_REASONS.includes(reason)) return response(400, { ok: false, error: "Choose a reason from the list" });
  const note = String(input?.note ?? "").trim().slice(0, 2000);
  const r = await updateReview(accountId, (review) => {
    if (review.appStatus === "Rejected") return { error: response(409, { ok: false, error: "This application has been rejected" }) };
    if (review.complianceRejection) return { error: response(409, { ok: false, error: "Compliance has already rejected this application" }) };
    const s = stamp(who);
    review.complianceRejection = { reason, note, at: s.at, byEmail: s.byEmail };
    review.history.push({ ...s, what: `Compliance rejected the application: ${reason}${note ? ` (internal note: ${note})` : ""} — waiting for Sales to tell the applicant` });
    return review;
  });
  if (r.error) return r.error;
  return response(200, { ok: true, review: r.review });
}

/**
 * POST /admin/applications/{accountId}/document-requests  { submit: true }
 * Compliance's hand-over. Document requests and internal comments are Compliance's
 * working notes until this runs: it stamps everything unstamped with `toSales`, which
 * is what makes it visible to Sales and puts the application in their task list.
 * Anything already stamped is left alone, so nothing is handed over twice.
 */
async function submitToSales(who, accountId) {
  const r = await updateReview(accountId, (review) => {
    // A rejected application is finished: nothing more is handed over.
    if (review.appStatus === "Rejected") return { error: response(409, { ok: false, error: "This application has been rejected" }) };
    const s = stamp(who);
    const requests = (review.requests ?? []).filter((q) => q.toSales === null);
    const comments = (review.comments ?? []).filter((c) => c.toSales === null && c.target !== "general");
    if (!requests.length && !comments.length) {
      return { error: response(409, { ok: false, error: "Everything has already been submitted to Sales" }) };
    }
    [...requests, ...comments].forEach((x) => { x.toSales = s.at; x.toSalesBy = s.byEmail; });
    const parts = [
      requests.length ? `${requests.length} document request${requests.length > 1 ? "s" : ""}` : "",
      comments.length ? `${comments.length} comment${comments.length > 1 ? "s" : ""}` : "",
    ].filter(Boolean);
    review.history.push({ ...s, what: `Submitted ${parts.join(" and ")} to Sales` });
    return review;
  });
  if (r.error) return r.error;
  return response(200, { ok: true, review: r.review });
}

/**
 * POST /admin/applications/{accountId}/document-requests
 *   { docs: [{ name, slot?, note? } | "Board resolution", …] }
 * `note` is Compliance's explanation for Sales and stays internal; what the applicant reads
 * beside the document's name is whatever Sales writes, and nothing when it writes nothing.
 * `slot` names the checklist document being asked for, so the file the customer sends back fills
 * that document instead of arriving as an unrelated extra row. Free-text requests have no slot.
 */
async function addDocumentRequests(who, accountId, input) {
  // Same route, two jobs: `{ submit: true }` hands over what Compliance has written
  // instead of adding to it. Both are Compliance's own work, under one permission.
  if (input?.submit === true) return submitToSales(who, accountId);
  if (input?.reject) return complianceReject(who, accountId, input.reject);
  const raw = (Array.isArray(input?.docs) ? input.docs : [])
    .map((d) => (typeof d === "string" ? { name: d, slot: "", note: "" } : { name: String(d?.name ?? ""), slot: String(d?.slot ?? ""), note: String(d?.note ?? "") }))
    .map((d) => ({ name: d.name.trim(), slot: isValidSlot(d.slot) ? d.slot : "", note: d.note.trim().slice(0, 1000) }))
    .filter((d) => d.name);
  const docs = [...new Map(raw.map((d) => [d.name.toLowerCase(), d])).values()].slice(0, 20);
  if (!docs.length) return response(400, { ok: false, error: "Name at least one document" });
  if (docs.some((d) => d.name.length > 200)) return response(400, { ok: false, error: "Document names must be under 200 characters" });
  const r = await updateReview(accountId, (review) => {
    const existing = new Set(review.requests.filter((q) => !q.sent).map((q) => q.doc.toLowerCase()));
    const s = stamp(who);
    const added = docs.filter((d) => !existing.has(d.name.toLowerCase()));
    if (!added.length) return { error: response(409, { ok: false, error: "Those documents are already waiting to be sent" }) };
    review.comments = review.comments ?? [];
    added.forEach(({ name, slot, note }) => {
      const id = randomUUID();
      review.requests.push({
        // What the applicant is told is never what Compliance wrote, and it is not a line this
        // code invents either. The note is Compliance's reasoning for Sales and lives on the
        // request and in the document's comments, both internal; what reaches the applicant
        // beside the document's name is whatever Sales writes, and nothing when it writes
        // nothing.
        id, doc: name, slot, text: "", note, ...s, sent: false, toSales: null });
      // What Compliance wrote when asking for the document opens that document's thread: it is
      // the first thing said about it, so it is there to read behind the comment icon rather
      // than only on the row. A request against a checklist document joins that document's
      // thread; one for a document the list does not have starts its own.
      if (note) {
        review.comments.push({ id: randomUUID(), target: slot || `req-${id}`, text: note, ...s, open: true, toSales: null });
      }
    });
    review.history.push({ ...s, what: `Requested ${added.length} document${added.length > 1 ? "s" : ""} (waiting for Sales to send)` });
    return review;
  });
  if (r.error) return r.error;
  return response(200, { ok: true, review: r.review });
}

/**
 * POST /admin/applications/{accountId}/active  { active, reason }
 * Compliance suspends or restores the customer account. A reason is required either way so the
 * audit history says why, and the whole change is recorded.
 */
async function setAccountActive(who, accountId, input) {
  const active = Boolean(input?.active);
  const reason = String(input?.reason ?? "").trim().slice(0, 500);
  if (!reason) return response(400, { ok: false, error: "Give a reason for the change" });
  const r = await updateReview(accountId, (review) => {
    if (review.appStatus === "Rejected") return { error: response(409, { ok: false, error: "This application has been rejected" }) };
    const wasActive = review.active ? review.active.active : true;
    if (wasActive === active) {
      return { error: response(409, { ok: false, error: `This account is already ${active ? "active" : "inactive"}` }) };
    }
    const s = stamp(who);
    review.active = { active, reason, at: s.at, byEmail: s.byEmail };
    review.history.push({ ...s, what: `Account marked ${active ? "active" : "inactive"} — ${reason}` });
    return review;
  });
  return r.error ?? response(200, { ok: true, review: r.review });
}

// POST /admin/applications/{accountId}/document-requests/remove  { id }
async function removeDocumentRequest(who, accountId, input) {
  const r = await updateReview(accountId, (review) => {
    const q = review.requests.find((x) => x.id === input?.id);
    if (!q) return { error: response(404, { ok: false, error: "Request not found" }) };
    // Whoever raised it can withdraw it right up until the customer replies — after that the
    // file is on the record and removing the row would orphan it.
    if (q.respondedAt) return { error: response(409, { ok: false, error: "The customer has already provided this document" }) };
    if (q.byEmail !== who.email && !who.groups.includes("super-admin")) {
      return { error: response(403, { ok: false, error: "Only the person who raised this request can remove it" }) };
    }
    review.requests = review.requests.filter((x) => x.id !== q.id);
    review.history.push({ ...stamp(who), what: `Removed document request${q.sent ? " (already sent)" : ""}: ${q.doc}` });
    return review;
  });
  if (r.error) return r.error;
  return response(200, { ok: true, review: r.review });
}

// Sales readies the message that answers one of Compliance's requests, or clears it with an
// empty `text` so it can write another. Only the message is touched — the request Compliance
// raised is not Sales' to remove. Reached through the messages route rather than a path of
// its own: the routes are CloudFormation's, and this is the same work for the same team.
async function setRequestMessage(who, accountId, input) {
  const text = String(input?.text ?? "").trim().slice(0, 1000);
  const r = await updateReview(accountId, (review) => {
    const q = (review.requests ?? []).find((x) => x.id === input?.forRequest);
    if (!q) return { error: response(404, { ok: false, error: "Request not found" }) };
    if (q.sent) return { error: response(409, { ok: false, error: "This request has already been sent" }) };
    if (text) { q.msg = text; q.msgAt = stamp(who).at; q.msgBy = stamp(who).byEmail; }
    else { delete q.msg; delete q.msgAt; delete q.msgBy; }
    return review;
  });
  if (r.error) return r.error;
  return response(200, { ok: true, review: r.review });
}

// ---------------------------------------------------------------------------
// Risk: configuration
// ---------------------------------------------------------------------------

// PUT /admin/applications/{accountId}/config  { config }
async function saveConfig(who, accountId, input) {
  let config;
  try { config = cleanConfig(input?.config); } catch (err) { return response(err.status ?? 400, { ok: false, error: err.message }); }
  const r = await updateReview(accountId, (review) => {
    if (review.stage < 3) return { error: response(409, { ok: false, error: "Waiting for Compliance to approve the documents" }) };
    const s = stamp(who);
    if (review.stage > 3) {
      // Account already configured: every saved change is recorded.
      const changes = configDiff(review.config, config);
      review.configRevisions.push({ ...s, what: changes.length ? "Configuration revised" : "Saved with no changes", changes, note: String(input?.note ?? "").slice(0, 500) });
      if (changes.length) review.history.push({ ...s, what: `Risk revised the configuration (${changes.length} change${changes.length > 1 ? "s" : ""})` });
    }
    review.config = config;
    return review;
  });
  if (r.error) return r.error;
  return response(200, { ok: true, review: r.review });
}

// POST /admin/applications/{accountId}/config/confirm
// Account setup is done outside this system for now: Risk's confirmation emails the details to IT and the
// application moves straight on to Sales (stage 5), with stage 4 recorded as "emailed".
async function confirmConfig(who, accountId) {
  const r = await updateReview(accountId, (review) => {
    if (review.stage !== 3) return { error: response(409, { ok: false, error: "The configuration can only be confirmed while the application is with Risk" }) };
    if (!review.config) return { error: response(400, { ok: false, error: "Save the configuration first" }) };
    const s = stamp(who);
    review.configRevisions.push({ ...s, what: "Initial configuration set", changes: configDiff({}, review.config).map(({ f, to }) => ({ f, from: "", to })) });
    review.stages["3"] = { at: s.at, by: `${s.byEmail} · ${s.byTeam}` };
    review.stages["4"] = { at: s.at, by: "Handled outside the system" };
    review.stage = 5;
    review.setupByEmail = true;
    review.history.push({ ...s, what: "Configuration confirmed by Risk — passed to Sales" });
    return review;
  });
  if (r.error) return r.error;
  return response(200, { ok: true, review: r.review });
}

/**
 * Who would need a platform login. A company account has two kinds: the Customer Self
 * Administrators named on the CSA form, who administer the account, and the authorised
 * traders who trade on it. An individual account has one login: the applicant.
 */
function loginPeople(app, accountType) {
  const d = app?.data ?? {};
  if (isIndividual(accountType)) {
    const p = d.person ?? {};
    return fullName(p) ? [{ id: "applicant", name: fullName(p), email: p.email ?? "", role: "Applicant", kind: "applicant" }] : [];
  }
  const admins = (d.csas ?? []).filter((a) => fullName(a)).map((a) => ({
    id: `csa-${a.id}`, name: fullName(a), email: a.email ?? "", role: "Customer Self Administrator", kind: "admin",
  }));
  const traders = (d.traders ?? []).filter((t) => fullName(t)).map((t) => ({
    id: t.id, name: fullName(t), email: t.email ?? "", role: t.role ?? "", kind: "trader",
  }));
  return [...admins, ...traders];
}

// ---------------------------------------------------------------------------
// Sales: customer communication and decisions
// ---------------------------------------------------------------------------

// POST /admin/applications/{accountId}/send-requests  { texts: { [requestId]: text } }
/**
 * What the applicant is being asked for, under the heading each item sits under on their own
 * Submission page. A request against a document belongs to that document's section and is
 * named by it; one Compliance raised on its own is a document the portal does not list yet.
 */
const SIGNED_AGREEMENTS_HEADING = "Signed Agreements and Forms";
const EXTRA_DOCS_HEADING = "Request additional documents";

function requestGroups(app, accountType, pending) {
  const groups = documentGroups(app?.data, accountType);
  const place = (slot) => {
    for (const g of groups) {
      for (const doc of g.docs) {
        if (doc.id === slot || String(slot).startsWith(`${doc.id}-`)) {
          return { heading: g.group, name: doc.band ? `${doc.band} — ${doc.name}` : doc.name };
        }
      }
    }
    return null;
  };
  const out = [];
  const add = (heading, line) => {
    const g = out.find((x) => x.heading === heading) ?? (out.push({ heading, lines: [] }), out[out.length - 1]);
    g.lines.push(line);
  };
  for (const q of pending) {
    const at = q.slot ? place(q.slot) : null;
    if (at) add(at.heading, `${at.name} — ${q.text}`);
    else add(EXTRA_DOCS_HEADING, q.doc && q.doc !== q.text ? `${q.doc} — ${q.text}` : q.text);
  }
  // The applicant reads this top to bottom as the order of work: the agreements they must
  // sign again first, then the documents we are asking for, then anything else we remarked on.
  const rank = (h) => (h === SIGNED_AGREEMENTS_HEADING ? 0 : h === EXTRA_DOCS_HEADING ? 1 : 2);
  return out.sort((a, b) => rank(a.heading) - rank(b.heading));
}

async function sendRequests(who, accountId, input) {
  const { account, app } = await loadApplication(accountId);
  let sentItems = [];
  const r = await updateReview(accountId, (review) => {
    // Approved or rejected, the review is over: nothing more is asked of the applicant, and
    // the status the decision left behind is the last word on the application.
    if (review.decision) {
      return { error: response(409, { ok: false, error: `This application has already been ${review.decision.status === "Approved" ? "approved" : "rejected"}` }) };
    }
    // Only what Compliance has handed over: a request it is still drafting is not Sales' to send.
    const pending = review.requests.filter((q) => q.toSales !== null && !q.sent);
    if (!pending.length) return { error: response(409, { ok: false, error: "There are no requests waiting to be sent" }) };
    const s = stamp(who);
    // A message written about a document we are asking for in the same breath is what to say
    // about that ask, not a second thing for the applicant to read. Its wording becomes the
    // ask's wording and the message itself never travels — otherwise the document is listed
    // twice, once in Compliance's words and once in the stock line.
    const about = (q, ask) => q.slot && (q.slot === ask.slot || q.slot === `req-${ask.id}`);
    const asks = pending.filter((q) => q.kind !== "message");
    const folded = new Set();
    for (const q of pending) {
      if (q.kind !== "message") continue;
      const ask = asks.find((a) => about(q, a));
      if (!ask) continue;
      const said = String(q.msg ?? input?.texts?.[q.id] ?? q.text ?? "").trim();
      if (said) ask.msg = said;
      folded.add(q);
    }
    for (const q of pending) {
      if (folded.has(q)) continue;
      // The message Sales readied for this request, if it added one; otherwise whatever is
      // in the box right now, and failing both, the wording Compliance drafted.
      const edited = String(q.msg ?? input?.texts?.[q.id] ?? "").trim();
      if (edited && edited !== q.text) { q.orig = q.text; q.text = edited.slice(0, 1000); }
      // A request raised before the rule above still carries Compliance's wording as its text,
      // or a stock line this code once wrote. Sales has not replaced it, so it does not go out:
      // the document's name is the whole of the ask.
      else if (!edited && q.text && (q.text === q.note || q.text === `Please provide: ${q.doc}`)) {
        q.orig = q.text; q.text = "";
      }
      delete q.msg;
      Object.assign(q, { sent: true, sentAt: s.at, sentBy: s.byEmail });
    }
    // Nothing of a folded message is left behind: it was never sent, and what it said is now
    // the wording of the ask it was about.
    if (folded.size) review.requests = review.requests.filter((q) => !folded.has(q));
    // One open ask per document: a new request for the same document replaces the last one
    // rather than standing beside it, so the applicant is not asked twice for one file.
    // An earlier ask they have already answered is left alone — that is a record.
    for (const q of pending) {
      if (!q.slot) continue;
      review.requests = review.requests.filter((x) =>
        x === q || x.slot !== q.slot || !x.sent || x.respondedAt || (x.files ?? []).length);
    }
    // A comment Compliance raised on a document is acted on by going to the applicant about
    // it, so it stops reading as new to Sales. That is all this records: what Sales wrote to
    // the applicant is between Sales and the applicant, and the other teams are shown none of
    // it. An answer to Compliance is Sales' own Response, written deliberately. The comment
    // stays open until Compliance is satisfied either way.
    for (const q of pending) {
      if (!q.slot) continue;
      for (const c of review.comments ?? []) {
        if (c.target !== q.slot || !c.open || c.toSales === null || c.response || c.acted) continue;
        c.acted = { at: s.at, byEmail: s.byEmail, what: q.kind === "message" ? "message" : "request" };
      }
    }
    sentItems = requestGroups(app, account?.accountType, pending.filter((q) => !folded.has(q)));
    review.appStatus = "Info requested";
    review.history.push({ ...s, what: `Sent ${pending.length} request${pending.length > 1 ? "s" : ""} to the applicant` });
    return review;
  });
  if (r.error) return r.error;
  await emailInfoRequest(account, sentItems).catch((err) => console.error(JSON.stringify({ msg: "info request email failed", accountId, error: err.message })));
  return response(200, { ok: true, review: r.review });
}

// POST /admin/applications/{accountId}/approve
async function salesApprove(who, accountId) {
  const { account } = await loadApplication(accountId);
  const r = await updateReview(accountId, (review) => {
    if (review.appStatus === "Approved") return { error: response(409, { ok: false, error: "Already approved" }) };
    if (review.stage < 3) return { error: response(409, { ok: false, error: "Compliance hasn't approved the documents yet" }) };
    const s = stamp(who);
    review.appStatus = "Approved";
    // Sales has the final say on the status, so approving undoes a rejection, including
    // the account it closed.
    if (review.active && review.active.active === false && String(review.active.reason ?? "").startsWith("Application rejected")) {
      review.active = { active: true, reason: "Application approved", at: s.at, byEmail: s.byEmail };
    }
    review.decision = { status: "Approved", at: s.at, byEmail: s.byEmail };
    review.history.push({ ...s, what: "Sales approved the application — applicant notified" });
    return review;
  });
  if (r.error) return r.error;
  await emailApproved(account).catch((err) => console.error(JSON.stringify({ msg: "approval email failed", accountId, error: err.message })));
  return response(200, { ok: true, review: r.review });
}

// POST /admin/applications/{accountId}/reject  { reason, note }
async function salesReject(who, accountId, input) {
  const reason = String(input?.reason ?? "");
  if (!REJECT_REASONS.includes(reason)) return response(400, { ok: false, error: "Choose a reason from the list" });
  const note = String(input?.note ?? "").trim().slice(0, 2000);
  const { account } = await loadApplication(accountId);
  const r = await updateReview(accountId, (review) => {
    if (review.stage > 5) return { error: response(409, { ok: false, error: "This application is already complete" }) };
    const s = stamp(who);
    review.appStatus = "Rejected";
    review.decision = { status: "Rejected", reason, note, at: s.at, byEmail: s.byEmail };
    // A rejected application has no account to keep open, so it goes inactive with it.
    review.active = { active: false, reason: `Application rejected: ${reason}`, at: s.at, byEmail: s.byEmail };
    review.history.push({ ...s, what: `Sales rejected the application: ${reason}${note ? ` (internal note: ${note})` : ""}` });
    return review;
  });
  if (r.error) return r.error;
  await emailRejected(account, reason).catch((err) => console.error(JSON.stringify({ msg: "rejection email failed", accountId, error: err.message })));
  return response(200, { ok: true, review: r.review });
}

/**
 * POST /admin/applications/{accountId}/release-access — Sales completes the onboarding.
 * This is the point the customer is told they're approved, so it sets the status as well.
 */
async function releaseAccess(who, accountId) {
  const { account } = await loadApplication(accountId);
  let logins = [];
  let approvedNow = false;
  const r = await updateReview(accountId, (review) => {
    if (review.stage !== 5) return { error: response(409, { ok: false, error: "Account setup isn't finished yet" }) };
    if (review.appStatus === "Rejected") return { error: response(409, { ok: false, error: "This application has been rejected" }) };
    const s = stamp(who);
    if (review.appStatus !== "Approved") {
      review.appStatus = "Approved";
      review.decision = { status: "Approved", at: s.at, byEmail: s.byEmail };
      approvedNow = true;
    }
    if (review.setupByEmail) {
      review.stages["5"] = { at: s.at, by: `${s.byEmail} · ${s.byTeam}` };
      review.stage = 6;
      review.history.push({ ...s, what: "Sales completed the onboarding — applicant notified" });
      return review;
    }
    review.logins.forEach((l) => { if (l.status !== "Sent") Object.assign(l, { status: "Sent", sentAt: s.at, sentBy: s.byEmail }); });
    logins = review.logins.map((l) => ({ name: l.name, username: l.username }));
    review.stages["5"] = { at: s.at, by: `${s.byEmail} · ${s.byTeam}` };
    review.stage = 6;
    review.history.push({ ...s, what: "Sales released platform access — application complete" });
    return review;
  });
  if (r.error) return r.error;
  if (approvedNow) await emailApproved(account).catch((err) => console.error(JSON.stringify({ msg: "approval email failed", accountId, error: err.message })));
  if (logins.length) await emailAccessReleased(account, logins).catch((err) => console.error(JSON.stringify({ msg: "access email failed", accountId, error: err.message })));
  return response(200, { ok: true, review: r.review });
}

// ---------------------------------------------------------------------------
// Comments (internal) and messages to the customer
// ---------------------------------------------------------------------------

// POST /admin/applications/{accountId}/comments  { target, text }
async function addComment(who, accountId, input) {
  // Same route: `{ remove: <id> }` deletes a comment that has not been submitted yet.
  if (input?.remove) return removeComment(who, accountId, String(input.remove));
  const text = String(input?.text ?? "").trim().slice(0, 2000);
  const target = String(input?.target ?? "general").slice(0, 120);
  if (!text) return response(400, { ok: false, error: "Write a comment first" });
  const r = await updateReview(accountId, (review) => {
    review.comments = review.comments ?? [];
    // null, not absent: absent means a comment from before the hand-over existed, which
    // every team could already see and which must stay visible.
    //
    // The hand-over is Compliance's alone — it is what lets Compliance think out loud
    // before Sales acts. Nobody else has a Submit comments to Sales button, so a note
    // left unstamped for Risk or Sales would be invisible to every team but Compliance,
    // its own author included. Theirs counts as said the moment it is written.
    //
    // The internal note is outside all of that: one thread the three teams keep together,
    // never submitted, never a task for Sales. It is marked as handed over on the spot so
    // that nothing filters it out of anybody's view.
    const s = stamp(who);
    // A super admin has no team of their own: they work as one, chosen in the console, and
    // the console says which in `team`. It can only narrow — a team the caller does not
    // belong to grants nothing — so it decides the draft question and nothing else.
    const asCompliance = who.groups.includes("compliance")
      || (who.groups.includes("super-admin") && String(input?.team ?? "").toLowerCase() === "compliance");
    const draft = target !== "general" && asCompliance;
    review.comments.push({ id: randomUUID(), target, text, ...s, open: true,
      toSales: draft ? null : s.at });
    return review;
  });
  if (r.error) return r.error;
  return response(200, { ok: true, review: r.review });
}

/**
 * POST /admin/applications/{accountId}/comments  { remove: <id> }
 * A comment can be deleted only while it is still the author's draft: once it has been
 * submitted to Sales it is part of the hand-over and stays on the record. A comment from
 * before the hand-over existed has no `toSales` field and so cannot be deleted either.
 */
async function removeComment(who, accountId, id) {
  const r = await updateReview(accountId, (review) => {
    const c = (review.comments ?? []).find((x) => x.id === id);
    if (!c) return { error: response(404, { ok: false, error: "Comment not found" }) };
    if (c.toSales !== null) return { error: response(409, { ok: false, error: "This comment has already been submitted to Sales" }) };
    if (c.byEmail !== who.email && !who.groups.includes("super-admin")) {
      return { error: response(403, { ok: false, error: "Only the person who wrote this comment can delete it" }) };
    }
    review.comments = review.comments.filter((x) => x.id !== id);
    review.history.push({ ...stamp(who), what: `Deleted an unsubmitted comment` });
    return review;
  });
  if (r.error) return r.error;
  return response(200, { ok: true, review: r.review });
}

/**
 * POST /admin/applications/{accountId}/comments/respond  { id, text }
 * Sales answers a comment Compliance raised. The answer lives on the comment and is
 * rewritten in place, so a comment carries Sales' current answer rather than a thread;
 * the comment stays open until Compliance is satisfied and resolves it.
 */
async function respondComment(who, accountId, input) {
  const text = String(input?.text ?? "").trim().slice(0, 2000);
  if (!text) return response(400, { ok: false, error: "Write the response first" });
  const r = await updateReview(accountId, (review) => {
    const c = (review.comments ?? []).find((x) => x.id === input?.id);
    if (!c) return { error: response(404, { ok: false, error: "Comment not found" }) };
    if (c.toSales === null) return { error: response(409, { ok: false, error: "This comment has not been submitted to Sales yet" }) };
    if (!c.open) return { error: response(409, { ok: false, error: "This comment has been resolved" }) };
    const s = stamp(who);
    c.response = { text, at: s.at, byEmail: s.byEmail };
    review.history.push({ ...s, what: "Answered a comment from Compliance" });
    return review;
  });
  if (r.error) return r.error;
  return response(200, { ok: true, review: r.review });
}

// POST /admin/applications/{accountId}/comments/resolve  { id, open }
async function resolveComment(who, accountId, input) {
  const r = await updateReview(accountId, (review) => {
    const c = (review.comments ?? []).find((x) => x.id === input?.id);
    if (!c) return { error: response(404, { ok: false, error: "Comment not found" }) };
    const s = stamp(who);
    c.open = input?.open === true;
    Object.assign(c, c.open ? { resolvedAt: null, resolvedBy: null } : { resolvedAt: s.at, resolvedBy: s.byEmail });
    return review;
  });
  if (r.error) return r.error;
  return response(200, { ok: true, review: r.review });
}

// POST /admin/applications/{accountId}/messages  { text, slot, about }  — Sales queues a
// message for the customer
async function addMessage(who, accountId, input) {
  // A message readied against one of Compliance's requests is stored on that request, so it
  // is the wording that goes out for it rather than a second thing to send.
  if (input?.forRequest) return await setRequestMessage(who, accountId, input);
  const text = String(input?.text ?? "").trim().slice(0, 1000);
  if (!text) return response(400, { ok: false, error: "Write the message first" });
  // Which document the message is about, so it shows beside that document rather than
  // against the application as a whole. Free-standing messages have no slot.
  const slot = isValidSlot(String(input?.slot ?? "")) ? String(input.slot) : "";
  // Which comment this answers, for a message written about something no document holds:
  // the comment is the subject, so its wording and the reply read as one exchange.
  const about = /^[a-z0-9-]{6,36}$/.test(String(input?.about ?? "")) ? String(input.about) : "";
  const r = await updateReview(accountId, (review) => {
    // Deliberately allowed on a rejected application: Sales still needs somewhere to put
    // what it wants to say to the applicant. Sending is what stays closed.
    const s = stamp(who);
    // A message is Sales' own words to the customer, not part of Compliance's hand-over:
    // it is ready to send the moment it is written.
    review.requests.push({ id: randomUUID(), doc: text.length > 60 ? `${text.slice(0, 57)}…` : text, text, slot, about, ...s, sent: false, kind: "message", toSales: s.at });
    return review;
  });
  if (r.error) return r.error;
  return response(200, { ok: true, review: r.review });
}

// ---------------------------------------------------------------------------
// Document renewals (expiry dates captured in applications)
// ---------------------------------------------------------------------------

async function scanApplications() {
  const items = [];
  let ExclusiveStartKey;
  do {
    const out = await ddb.send(new ScanCommand({ TableName: APPLICATIONS_TABLE, ExclusiveStartKey }));
    items.push(...(out.Items ?? []));
    ExclusiveStartKey = out.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

/** Every dated document on a submitted application: { id, doc, holder, expiry (YYYY-MM-DD) }. */
function datedDocuments(app, accountType) {
  const d = app.data ?? {};
  const out = [];
  const add = (id, doc, holder, expiry) => { if (/^\d{4}-\d{2}-\d{2}$/.test(expiry ?? "")) out.push({ id, doc, holder, expiry }); };
  if (isIndividual(accountType)) add("person-passport", "Passport", fullName(d.person), d.person?.passportExpiry);
  (d.shareholders ?? []).forEach((x) => add(`shareholder-${x.id}-passport`, "Passport", `${fullName(x)} (Shareholder)`, x.passportExpiry));
  (d.csas ?? []).forEach((x) => add(`csa-${x.id}-passport`, "Passport", `${fullName(x)} (CSA)`, x.passportExpiry));
  (d.kycGroups?.lic ?? []).forEach((x) => add(`lic-${x.id}`, `Licence — ${x.name || "unnamed"}`, "", x.expiry));
  add("import-licence", "Import licence", "", d.kyc?.importLicenceExpiry);
  add("export-licence", "Export licence", "", d.kyc?.exportLicenceExpiry);
  return out;
}

// GET /admin/renewals
async function listRenewals() {
  const [accounts, apps] = await Promise.all([scanAccounts(), scanApplications()]);
  const byId = new Map(accounts.map((a) => [a.accountId, a]));
  const today = new Date(new Date().toISOString().slice(0, 10));
  const rows = [];
  for (const app of apps) {
    const account = byId.get(app.accountId);
    if (!account || app.status !== "SUBMITTED" || reviewOf(app)?.appStatus === "Rejected") continue;
    const renewals = app.review?.renewals ?? {};
    for (const doc of datedDocuments(app, account.accountType)) {
      const r = renewals[doc.id] ?? {};
      const expiry = r.expiry ?? doc.expiry;
      const days = Math.round((new Date(expiry) - today) / 864e5);
      const status = r.requestedAt ? "Pending renewal" : days < 0 ? "Expired" : days <= RENEWAL_WINDOW_DAYS ? "Expiring soon" : "Up to date";
      rows.push({
        accountId: app.accountId, docId: doc.id, doc: doc.doc, holder: doc.holder,
        company: account.companyName || account.customerName, contact: `${account.customerName ?? ""} · ${account.email ?? ""}`,
        accountName: app.review?.companyAccount?.name ?? "", expiry, days, status,
        requestedAt: r.requestedAt ?? null, requestedBy: r.requestedBy ?? null, history: r.history ?? [],
      });
    }
  }
  const order = { Expired: 0, "Expiring soon": 1, "Pending renewal": 2, "Up to date": 3 };
  rows.sort((a, b) => order[a.status] - order[b.status] || a.days - b.days);
  return response(200, { ok: true, renewals: rows, windowDays: RENEWAL_WINDOW_DAYS });
}

async function updateRenewal(who, input, change) {
  const accountId = String(input?.accountId ?? "");
  const docId = String(input?.docId ?? "");
  const { account, app } = await loadApplication(accountId);
  if (!account || !app) return { error: response(404, { ok: false, error: "Application not found" }) };
  const doc = datedDocuments(app, account.accountType).find((x) => x.id === docId);
  if (!doc) return { error: response(404, { ok: false, error: "Document not found" }) };
  const r = await updateReview(accountId, (review) => {
    review.renewals = review.renewals ?? {};
    const entry = review.renewals[docId] ?? { history: [] };
    const res = change(entry, doc, stamp(who));
    if (res?.error) return res;
    review.renewals[docId] = entry;
    return review;
  });
  return { ...r, account, doc };
}

// POST /admin/renewals/request  { accountId, docId }
async function requestRenewal(who, input) {
  const r = await updateRenewal(who, input, (entry, doc, s) => {
    entry.requestedAt = s.at;
    entry.requestedBy = s.byEmail;
    entry.history.push({ what: "Renewal requested from the customer", at: s.at, byEmail: s.byEmail });
  });
  if (r.error) return r.error;
  await emailRenewalRequest(r.account, `${r.doc.doc}${r.doc.holder ? ` — ${r.doc.holder}` : ""}`)
    .catch((err) => console.error(JSON.stringify({ msg: "renewal email failed", error: err.message })));
  return response(200, { ok: true });
}

// POST /admin/renewals/renewed  { accountId, docId, expiry: "YYYY-MM-DD", note }
async function markRenewed(who, input) {
  const expiry = String(input?.expiry ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry)) return response(400, { ok: false, error: "Enter the new expiry date" });
  if (new Date(expiry) <= new Date()) return response(400, { ok: false, error: "The new expiry date must be in the future" });
  const note = String(input?.note ?? "").trim().slice(0, 500);
  const r = await updateRenewal(who, input, (entry, doc, s) => {
    entry.history.push({ what: `Replacement received — expiry ${entry.expiry ?? doc.expiry} → ${expiry}${note ? ` (${note})` : ""}`, at: s.at, byEmail: s.byEmail });
    entry.expiry = expiry;
    entry.requestedAt = null;
    entry.requestedBy = null;
  });
  if (r.error) return r.error;
  return response(200, { ok: true });
}

// ---------------------------------------------------------------------------
// Settings: staff users (hsh-admin pool)
// ---------------------------------------------------------------------------

const TEAM_GROUPS = ["compliance", "risk", "sales"];

async function staffUser(u) {
  const attr = (n) => u.Attributes?.find((a) => a.Name === n)?.Value ?? "";
  const groups = (await cognito.send(new AdminListGroupsForUserCommand({ UserPoolId: ADMIN_POOL_ID, Username: u.Username }))).Groups?.map((g) => g.GroupName) ?? [];
  return {
    username: u.Username, email: attr("email"), name: attr("name"),
    // Staff can belong to more than one team; `team` is kept for older clients.
    teams: TEAM_GROUPS.filter((g) => groups.includes(g)),
    team: TEAM_GROUPS.find((g) => groups.includes(g)) ?? "",
    teamLead: groups.includes("team-lead"), superAdmin: groups.includes("super-admin"),
    enabled: u.Enabled !== false, status: u.UserStatus, createdAt: u.UserCreateDate, updatedAt: u.UserLastModifiedDate,
  };
}

// GET /admin/users
async function listUsers() {
  const users = [];
  let PaginationToken;
  do {
    const out = await cognito.send(new ListUsersCommand({ UserPoolId: ADMIN_POOL_ID, PaginationToken }));
    users.push(...(out.Users ?? []));
    PaginationToken = out.PaginationToken;
  } while (PaginationToken);
  const rows = await Promise.all(users.map(staffUser));
  rows.sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email));
  return response(200, { ok: true, users: rows });
}

async function setGroups(username, { teams, teamLead, superAdmin }, current) {
  const want = new Set([...teams, teamLead ? "team-lead" : null, superAdmin ? "super-admin" : null].filter(Boolean));
  const have = new Set([...(current.teams ?? []), current.teamLead ? "team-lead" : null, current.superAdmin ? "super-admin" : null].filter(Boolean));
  for (const g of want) if (!have.has(g)) await cognito.send(new AdminAddUserToGroupCommand({ UserPoolId: ADMIN_POOL_ID, Username: username, GroupName: g }));
  for (const g of have) if (!want.has(g)) await cognito.send(new AdminRemoveUserFromGroupCommand({ UserPoolId: ADMIN_POOL_ID, Username: username, GroupName: g }));
}

const isSuper = (who) => who.groups.includes("super-admin");

async function findUser(username) {
  const out = await cognito.send(new ListUsersCommand({ UserPoolId: ADMIN_POOL_ID, Filter: `username = "${String(username).replace(/"/g, "")}"`, Limit: 1 }));
  return out.Users?.[0] ? staffUser(out.Users[0]) : null;
}

/** Teams from the request: a list, or the single `team` older clients send. */
const teamsFrom = (input) => {
  const list = Array.isArray(input?.teams) ? input.teams : [input?.team];
  return [...new Set(list.map((t) => String(t ?? "")).filter((t) => TEAM_GROUPS.includes(t)))];
};

// POST /admin/users  { name, email, teams: [...], teamLead, superAdmin }
async function inviteUser(who, input) {
  const email = String(input?.email ?? "").trim().toLowerCase();
  const name = String(input?.name ?? "").trim().slice(0, 100);
  const teams = teamsFrom(input);
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return response(400, { ok: false, error: "Enter the full name and a valid work email" });
  if (!teams.length) return response(400, { ok: false, error: "Choose at least one team" });
  if (input?.superAdmin && !isSuper(who)) return response(403, { ok: false, error: "Only a super admin can create a super admin" });
  try {
    const out = await cognito.send(new AdminCreateUserCommand({
      UserPoolId: ADMIN_POOL_ID, Username: email, MessageAction: "SUPPRESS",
      UserAttributes: [{ Name: "email", Value: email }, { Name: "email_verified", Value: "true" }, { Name: "name", Value: name }],
    }));
    await setGroups(out.User.Username, { teams, teamLead: Boolean(input?.teamLead), superAdmin: Boolean(input?.superAdmin) }, {});
  } catch (err) {
    if (err.name === "UsernameExistsException") return response(409, { ok: false, error: "A user with this email already exists" });
    throw err;
  }
  console.log(JSON.stringify({ msg: "staff user invited", email, teams, by: who.email }));
  return response(201, { ok: true });
}

// POST /admin/users/{username}/access  { teams: [...], teamLead, superAdmin }
async function changeAccess(who, username, input) {
  const user = await findUser(username);
  if (!user) return response(404, { ok: false, error: "User not found" });
  const teams = teamsFrom(input);
  if (!teams.length) return response(400, { ok: false, error: "Choose at least one team" });
  const superAdmin = Boolean(input?.superAdmin);
  if (superAdmin !== user.superAdmin && !isSuper(who)) return response(403, { ok: false, error: "Only a super admin can change super admin access" });
  if (user.superAdmin && !isSuper(who)) return response(403, { ok: false, error: "Only a super admin can change another super admin" });
  if (user.username === who.sub && user.superAdmin && !superAdmin) return response(409, { ok: false, error: "You can't remove your own super admin access" });
  await setGroups(user.username, { teams, teamLead: Boolean(input?.teamLead), superAdmin }, user);
  // Groups are read from the token: sign them out so the change applies at once.
  await cognito.send(new AdminUserGlobalSignOutCommand({ UserPoolId: ADMIN_POOL_ID, Username: user.username }));
  console.log(JSON.stringify({ msg: "staff access changed", user: user.email, teams, superAdmin, by: who.email }));
  return response(200, { ok: true });
}

// POST /admin/users/{username}/status  { enabled }
async function changeStatus(who, username, input) {
  const user = await findUser(username);
  if (!user) return response(404, { ok: false, error: "User not found" });
  if (user.username === who.sub) return response(409, { ok: false, error: "You can't suspend yourself" });
  if (user.superAdmin && !isSuper(who)) return response(403, { ok: false, error: "Only a super admin can suspend a super admin" });
  if (input?.enabled) {
    await cognito.send(new AdminEnableUserCommand({ UserPoolId: ADMIN_POOL_ID, Username: user.username }));
  } else {
    await cognito.send(new AdminDisableUserCommand({ UserPoolId: ADMIN_POOL_ID, Username: user.username }));
    await cognito.send(new AdminUserGlobalSignOutCommand({ UserPoolId: ADMIN_POOL_ID, Username: user.username }));
  }
  console.log(JSON.stringify({ msg: input?.enabled ? "staff user reactivated" : "staff user suspended", user: user.email, by: who.email }));
  return response(200, { ok: true });
}

// POST /admin/codes/resend  { accountId }
async function resendCode(who, input) {
  const account = await loadAccount(input?.accountId);
  if (!account?.referenceCode) return response(404, { ok: false, error: "Account not found" });
  const now = Math.floor(Date.now() / 1000);
  if (account.referenceCodeExpiresAt <= now) {
    return response(409, { ok: false, error: "This code has expired. Reissue it instead." });
  }
  await sendReferenceCodeEmail({
    to: account.email,
    customerName: account.customerName,
    companyName: account.companyName,
    code: displayCode(account.referenceCode),
    expiresAtIso: new Date(account.referenceCodeExpiresAt * 1000).toISOString(),
  });
  console.log(JSON.stringify({ msg: "code resent", accountId: account.accountId, by: who.sub }));
  return response(200, { ok: true });
}

// POST /admin/codes/reissue  { accountId }
async function reissueCode(who, input) {
  const account = await loadAccount(input?.accountId);
  if (!account) return response(404, { ok: false, error: "Account not found" });

  const out = await lambda.send(new InvokeCommand({
    FunctionName: CODE_GENERATOR_FUNCTION,
    Payload: Buffer.from(JSON.stringify({ body: JSON.stringify({ accountId: account.accountId, email: account.email }) })),
  }));
  const result = JSON.parse(Buffer.from(out.Payload).toString("utf8"));
  if (out.FunctionError || result.statusCode !== 200) throw new Error(`code generator failed: ${out.FunctionError || result.body}`);
  const { code, expiresAt, expiresAtIso } = JSON.parse(result.body);
  const nowIso = new Date().toISOString();

  // The old code stops working immediately.
  if (account.referenceCode) {
    await ddb.send(new UpdateCommand({
      TableName: CODES_TABLE,
      Key: { code: account.referenceCode },
      UpdateExpression: "SET #s = :replaced, replacedAt = :now, replacedBy = :code",
      ConditionExpression: "attribute_exists(code)",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: { ":replaced": "replaced", ":now": nowIso, ":code": code },
    })).catch((err) => console.error(JSON.stringify({ msg: "old code not marked", error: err.message })));
  }
  await ddb.send(new UpdateCommand({
    TableName: ACCOUNTS_TABLE,
    Key: { accountId: account.accountId },
    UpdateExpression: "SET referenceCode = :code, referenceCodeExpiresAt = :exp, referenceCodeIssuedAt = :now, updatedAt = :now, updatedBy = :sub",
    ExpressionAttributeValues: { ":code": code, ":exp": expiresAt, ":now": nowIso, ":sub": who.sub },
  }));
  await sendReferenceCodeEmail({
    to: account.email,
    customerName: account.customerName,
    companyName: account.companyName,
    code: displayCode(code),
    expiresAtIso,
  });
  console.log(JSON.stringify({ msg: "code reissued", accountId: account.accountId, by: who.sub }));
  const updated = { ...account, referenceCode: code, referenceCodeExpiresAt: expiresAt, referenceCodeIssuedAt: nowIso };
  return response(200, { ok: true, code: codeRow(updated, null, Math.floor(Date.now() / 1000)) });
}

export const handler = async (event) => {
  const who = caller(event);
  if (!who) return response(401, { ok: false, error: "Sign in required" });

  let input = {};
  try {
    if (event?.body) input = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body);
  } catch {
    return response(400, { ok: false, error: "Invalid JSON body" });
  }

  const route = event?.routeKey ?? "";
  const accountId = event?.pathParameters?.accountId;
  const deny = () => response(403, { ok: false, error: "Your team doesn't have access to this" });
  try {
    switch (route) {
      case "GET /admin/codes":
        return allowed(who, "viewCodes") ? await listCodes() : deny();
      case "POST /admin/codes/resend":
        return allowed(who, "manageCodes") ? await resendCode(who, input) : deny();
      case "POST /admin/codes/reissue":
        return allowed(who, "manageCodes") ? await reissueCode(who, input) : deny();
      case "GET /admin/applications":
        return allowed(who, "viewApplications") ? await listApplications() : deny();
      case "GET /admin/applications/{accountId}":
        return allowed(who, "viewApplications") ? await getApplication(who, accountId) : deny();
      case "GET /admin/applications/{accountId}/file":
        return allowed(who, "viewDocuments") ? await fileUrl(who, accountId, event) : deny();
      case "POST /admin/applications/{accountId}/compliance-approve":
        return allowed(who, "complianceReview") ? await complianceApprove(who, accountId) : deny();
      case "POST /admin/applications/{accountId}/aml-check":
        return allowed(who, "complianceReview") ? await setAmlCheck(who, accountId, input) : deny();
      case "POST /admin/applications/{accountId}/document-requests":
        return allowed(who, "complianceReview") ? await addDocumentRequests(who, accountId, input) : deny();
      case "POST /admin/applications/{accountId}/document-requests/remove":
        // Sales removes the messages it wrote to the applicant, which are requests too. The
        // handler allows only the person who raised one to remove it, so this grants no more.
        return allowed(who, "complianceReview") || allowed(who, "salesDecision")
          ? await removeDocumentRequest(who, accountId, input) : deny();
      case "PUT /admin/applications/{accountId}/config":
        return allowed(who, "riskConfig") ? await saveConfig(who, accountId, input) : deny();
      case "POST /admin/applications/{accountId}/config/confirm":
        return allowed(who, "riskConfig") ? await confirmConfig(who, accountId) : deny();
      case "POST /admin/applications/{accountId}/send-requests":
        return allowed(who, "salesDecision") ? await sendRequests(who, accountId, input) : deny();
      case "POST /admin/applications/{accountId}/approve":
        return allowed(who, "salesDecision") ? await salesApprove(who, accountId) : deny();
      case "POST /admin/applications/{accountId}/reject":
        return allowed(who, "salesDecision") ? await salesReject(who, accountId, input) : deny();
      case "POST /admin/applications/{accountId}/release-access":
        return allowed(who, "salesDecision") ? await releaseAccess(who, accountId) : deny();
      case "POST /admin/applications/{accountId}/upload":
        return allowed(who, "uploadForCustomer") ? await createStaffUpload(who, accountId, input) : deny();
      case "POST /admin/applications/{accountId}/files":
        return allowed(who, "uploadForCustomer") ? await fileOnBehalf(who, accountId, input) : deny();
      case "POST /admin/applications/{accountId}/products":
        return allowed(who, "setProducts") ? await setProducts(who, accountId, input) : deny();
      case "POST /admin/applications/{accountId}/risk-rating":
        return allowed(who, "complianceReview") ? await setRiskRating(who, accountId, input) : deny();
      case "POST /admin/applications/{accountId}/active":
        return allowed(who, "complianceReview") ? await setAccountActive(who, accountId, input) : deny();
      case "POST /admin/applications/{accountId}/comments":
        return allowed(who, "comment") ? await addComment(who, accountId, input) : deny();
      case "POST /admin/applications/{accountId}/comments/resolve":
        return allowed(who, "resolveComment") ? await resolveComment(who, accountId, input) : deny();
      case "POST /admin/applications/{accountId}/comments/respond":
        return allowed(who, "respondComment") ? await respondComment(who, accountId, input) : deny();
      case "GET /admin/renewals":
        return allowed(who, "viewApplications") ? await listRenewals() : deny();
      case "POST /admin/renewals/request":
        return allowed(who, "manageRenewals") ? await requestRenewal(who, input) : deny();
      case "POST /admin/renewals/renewed":
        return allowed(who, "manageRenewals") ? await markRenewed(who, input) : deny();
      case "GET /admin/users":
        return allowed(who, "manageUsers") ? await listUsers() : deny();
      case "POST /admin/users":
        return allowed(who, "manageUsers") ? await inviteUser(who, input) : deny();
      case "POST /admin/users/{username}/access":
        return allowed(who, "manageUsers") ? await changeAccess(who, event.pathParameters?.username, input) : deny();
      case "POST /admin/users/{username}/status":
        return allowed(who, "manageUsers") ? await changeStatus(who, event.pathParameters?.username, input) : deny();
      case "POST /admin/users/{username}/delete":
        return allowed(who, "deleteUser") ? await deleteUser(who, event.pathParameters?.username) : deny();
      case "POST /admin/applications/{accountId}/messages":
        return allowed(who, "salesDecision") ? await addMessage(who, accountId, input) : deny();
      default:
        return response(404, { ok: false, error: "Not found" });
    }
  } catch (err) {
    console.error(JSON.stringify({ msg: "admin api failed", route, error: err.message }));
    return response(500, { ok: false, error: "Something went wrong. Please try again." });
  }
};
