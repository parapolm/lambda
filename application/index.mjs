import { randomInt, randomUUID } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, GetObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { emailSubmitted } from "./submitted-email.mjs";
import { ACCOUNT_TYPES, AGREEMENTS, FILE_TYPES, MAX_FILE_BYTES, MULTI_SLOTS, completion, emptyData, filesFor, isValidSlot, requiredSlots, requirementsFor } from "./model.mjs";

const TABLE_NAME = process.env.TABLE_NAME || "hsh-onboarding-applications";
const ACCOUNTS_TABLE = process.env.ACCOUNTS_TABLE || "hsh-onboarding-accounts";
const BUCKET = process.env.BUCKET;
const MAX_DATA_BYTES = 100_000;
const URL_TTL_SECONDS = 300;

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const s3 = new S3Client({});

function response(statusCode, body) {
  return {
    statusCode,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
    body: JSON.stringify(body),
  };
}

/** The signed-in customer, from the hsh-onboarding JWT authorizer (ID token). */
function caller(event) {
  const claims = event?.requestContext?.authorizer?.jwt?.claims;
  const accountId = claims?.["custom:accountId"];
  if (!claims?.sub || !accountId) return null;
  return { sub: claims.sub, accountId, email: claims.email };
}

/** The application plus the account it belongs to (account type decides what's required). */
async function load(accountId) {
  const [{ Item }, { Item: account }] = await Promise.all([
    ddb.send(new GetCommand({ TableName: TABLE_NAME, Key: { accountId } })),
    ddb.send(new GetCommand({
      TableName: ACCOUNTS_TABLE,
      Key: { accountId },
      ProjectionExpression: "accountType, companyName, customerName, email, referenceCode",
    })),
  ]);
  const app = Item ?? { accountId, status: "DRAFT", data: emptyData(), version: 0 };
  // No account row: this login points at an account that no longer exists (deleted test data, or a
  // login stamped with the wrong account). Without this guard requirementsFor(undefined) falls back
  // to "require everything", which shows an individual customer the corporate flow.
  if (!account?.accountType) {
    console.error(JSON.stringify({ msg: "no account for this login", accountId, found: Boolean(account) }));
    throw new MissingAccountError(accountId);
  }
  return { app, account };
}

/** Raised by load() when the signed-in login has no account; answered as 409, never as a blank form. */
class MissingAccountError extends Error {
  constructor(accountId) {
    super(`no account row for ${accountId}`);
    this.name = "MissingAccountError";
  }
}

/** Stored "K7PX49QM" -> "HSH-K7PX-49QM", the form the customer types in. */
const displayCode = (code) => {
  const c = String(code ?? "").toUpperCase();
  return c.length === 8 ? `HSH-${c.slice(0, 4)}-${c.slice(4)}` : c;
};

/** What the website receives: the application, its account, requirements and progress. */
const view = ({ app, account }) => ({
  ok: true,
  account: {
    accountType: account.accountType,
    accountTypeLabel: ACCOUNT_TYPES[account.accountType],
    companyName: account.companyName,
    customerName: account.customerName,
    email: account.email,
    // Shown in the account menu, in the form the customer was emailed.
    referenceCode: displayCode(account.referenceCode),
  },
  requirements: requirementsFor(account.accountType),
  application: {
    status: app.status,
    data: app.data,
    version: app.version,
    updatedAt: app.updatedAt,
    submittedAt: app.submittedAt,
    applicationRef: app.applicationRef,
    progress: completion(app.data, account.accountType),
  },
  status: customerStatus(app),
});

/**
 * What the customer may see of the review: status, requests sent to them (with their replies) and a rejection reason.
 * Internal comments, configuration and team activity are never included.
 */
function customerStatus(app) {
  const r = app.review;
  if (app.status !== "SUBMITTED") return null;
  return {
    appStatus: r?.appStatus === "New" ? "Under review" : r?.appStatus === "Unable to proceed" ? "Rejected" : r?.appStatus ?? "Under review",
    requests: (r?.requests ?? []).filter((q) => q.sent).map((q) => ({
      // `doc` is the document name to show; `text` is the covering message. `slot` lets the
      // status page avoid listing a document both as missing and as requested.
      id: q.id, doc: q.kind === "message" ? "" : q.doc ?? "", text: q.text, slot: q.slot ?? "",
      sentAt: q.sentAt, files: q.files ?? [], respondedAt: q.respondedAt ?? null,
    })),
    reason: r?.decision?.reason ?? "",
    complete: (r?.stage ?? 2) > 5,
  };
}

/**
 * Keeps only file references that belong to this account and match their slot.
 *
 * A file sent in reply to a request is the exception: it is uploaded under the request
 * (`req-<id>-<fileId>/`) and then filed under the document it answers, so its key never
 * matches the slot it ends up in. Such a file is still trusted, because it is the one the
 * server itself stored — `current` is what is on the record, so a key that matches it was
 * not chosen by the caller.
 */
function checkFiles(accountId, files, current) {
  const errors = [];
  const stored = current?.files ?? {};
  for (const [slot, ref] of Object.entries(files ?? {})) {
    if (!isValidSlot(slot)) errors.push(`unknown file slot: ${slot}`);
    else if (ref?.key === stored[slot]?.key) continue;
    else if (!ref?.key?.startsWith(`accounts/${accountId}/${slot}/`)) errors.push(`invalid file for ${slot}`);
  }
  return errors;
}

// GET /onboarding/application
async function getApplication(who) {
  return response(200, view(await load(who.accountId)));
}

/**
 * DynamoDB refuses a map whose key is "" ("Empty attribute name"), and the whole save fails with
 * it — so a single stray key silently stops the customer saving anything at all. A key with no
 * name addresses no field in the form, so there is nothing to keep: drop it and say where it was,
 * rather than let the customer lose everything they type from then on.
 */
function dropEmptyKeys(value, path = "", found = []) {
  if (Array.isArray(value)) {
    value.forEach((v, i) => dropEmptyKeys(v, `${path}[${i}]`, found));
    return found;
  }
  if (value && typeof value === "object") {
    for (const k of Object.keys(value)) {
      if (k === "") { delete value[k]; found.push(path || "(root)"); continue; }
      dropEmptyKeys(value[k], path ? `${path}.${k}` : k, found);
    }
  }
  return found;
}

/**
 * Whether the customer may still change their answers. A submitted application is read-only,
 * but while we are waiting on something from them the form reopens: the agreements they sign
 * are printed from these answers, so a wrong detail has to be correctable before the re-upload.
 */
function editsOpen(app) {
  if (app?.status !== "SUBMITTED" || app.review?.appStatus !== "Info requested") return false;
  return (app.review.requests ?? []).some((q) => q.sent && !q.respondedAt);
}

/** How many changed fields we name to the reviewer before saying "and N more". */
const MAX_EDITS_LISTED = 40;

/** Section names, so the reviewer reads "Business Profile" rather than `company.legalName`. */
const SECTION_NAMES = {
  company: "Business Profile",
  person: "Applicant Details",
  kyc: "KYC Questionnaire",
  kycGroups: "KYC Questionnaire",
  signers: "Signatories & Signing Conditions",
  signingConditions: "Signatories & Signing Conditions",
  signingRemark: "Signatories & Signing Conditions",
  agreementConditions: "Agreement Signing Conditions",
  csas: "Customer Self Administrator (CSA)",
  traders: "Authorised Traders",
  ssi: "Standard Settlement Instructions",
  shareholders: "Shareholders",
  extraDocs: "Supporting Documents",
  files: "Documents",
};

/** "company.legalName" -> "Business Profile — company.legalName". */
const editLabel = (path) => {
  const section = SECTION_NAMES[path.split(/[.[]/)[0]];
  return section ? `${section} — ${path}` : path;
};

/**
 * The leaf paths whose value differs between two versions of the application data. Objects and
 * arrays are walked so a changed name inside one signatory is reported as that signatory, not as
 * the whole list; a value that is only reshaped (an empty string where there was nothing) is not
 * a change the reviewer needs to see.
 */
function changedFields(before, after, path = "", found = []) {
  if (found.length > MAX_EDITS_LISTED) return found;
  const blank = (v) => v === undefined || v === null || v === "";
  if (blank(before) && blank(after)) return found;
  const bothObjects = before && after && typeof before === "object" && typeof after === "object"
    && Array.isArray(before) === Array.isArray(after);
  if (!bothObjects) {
    if (JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)) found.push(path || "(root)");
    return found;
  }
  if (Array.isArray(before)) {
    const n = Math.max(before.length, after.length);
    for (let i = 0; i < n; i += 1) changedFields(before[i], after[i], `${path}[${i + 1}]`, found);
    return found;
  }
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    changedFields(before[k], after[k], path ? `${path}.${k}` : k, found);
  }
  return found;
}

/** Autosave runs on every pause in typing, so each save adds to the list rather than replacing it. */
function mergeEdits(previous, paths, at) {
  const fields = [...new Set([...(previous?.fields ?? []), ...paths])].slice(0, MAX_EDITS_LISTED + 1);
  return { fields, at };
}

// PUT /onboarding/application  { data, version }
async function saveApplication(who, input) {
  const data = input?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return response(400, { ok: false, error: "data is required" });
  }
  const emptyKeys = dropEmptyKeys(data);
  if (emptyKeys.length) {
    console.warn(JSON.stringify({ msg: "dropped empty keys", accountId: who.accountId, at: emptyKeys }));
  }
  if (Buffer.byteLength(JSON.stringify(data)) > MAX_DATA_BYTES) {
    return response(413, { ok: false, error: "Application data is too large" });
  }
  const loaded = await load(who.accountId);
  const current = loaded.app;
  const errors = checkFiles(who.accountId, data.files, current.data);
  if (errors.length) return response(400, { ok: false, errors });

  // A submitted application is frozen — except while we have asked the customer for something.
  // A document we ask them to sign again is printed from these answers, so if the detail on it
  // was wrong, correcting it here is the only way the new copy can be right.
  const reopened = current.status !== "DRAFT" && editsOpen(current);
  if (current.status !== "DRAFT" && !reopened) {
    return response(409, { ok: false, error: "This application has already been submitted" });
  }
  // Optimistic locking: two open tabs can't silently overwrite each other.
  if (Number(input.version) !== current.version) {
    return response(409, { ok: false, error: "This application was changed elsewhere. Reload to continue.", ...view(loaded) });
  }

  const now = new Date().toISOString();
  const next = {
    ...current, data, version: current.version + 1, updatedAt: now, updatedBy: who.sub,
    accountType: loaded.account.accountType, // snapshot of the type the application was filled for
  };
  // Edited after submitting: remember what moved, so the reviewer who asked for the document
  // is told which answers changed under them rather than having to re-read the whole form.
  if (reopened) {
    next.customerEdits = mergeEdits(current.customerEdits, changedFields(current.data, data), now);
  }
  next.createdAt ??= now;
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: next,
        ConditionExpression: "attribute_not_exists(accountId) OR version = :v",
        ExpressionAttributeValues: { ":v": current.version },
      })
    );
  } catch (err) {
    if (err.name !== "ConditionalCheckFailedException") throw err;
    return response(409, { ok: false, error: "This application was changed elsewhere. Reload to continue.", ...view(await load(who.accountId)) });
  }
  return response(200, view({ app: next, account: loaded.account }));
}

// POST /onboarding/application/upload  { slot, fileName, contentType, size }
async function createUpload(who, input) {
  const slot = String(input?.slot ?? "");
  const contentType = String(input?.contentType ?? "");
  const size = Number(input?.size);
  const fileName = String(input?.fileName ?? "file").slice(0, 200);

  if (!isValidSlot(slot)) return response(400, { ok: false, error: "Unknown document" });
  if (slot.startsWith("req-")) {
    const { app } = await load(who.accountId);
    const request = openRequest(app, slot);
    if (!request) return response(409, { ok: false, error: "This request is no longer open" });
  }
  if (!FILE_TYPES[contentType]) return response(400, { ok: false, error: "Upload a PDF, JPG or PNG file" });
  if (!(size > 0 && size <= MAX_FILE_BYTES)) {
    return response(400, { ok: false, error: `Files must be smaller than ${MAX_FILE_BYTES / 1_000_000} MB` });
  }

  const key = `accounts/${who.accountId}/${slot}/${randomUUID()}.${FILE_TYPES[contentType]}`;
  const { url, fields } = await createPresignedPost(s3, {
    Bucket: BUCKET,
    Key: key,
    Conditions: [
      ["content-length-range", 1, MAX_FILE_BYTES],
      ["eq", "$Content-Type", contentType],
    ],
    Fields: { "Content-Type": contentType },
    Expires: URL_TTL_SECONDS,
  });
  console.log(JSON.stringify({ msg: "upload url", accountId: who.accountId, slot, size }));
  return response(200, { ok: true, upload: { url, fields, key, fileName } });
}

// GET /onboarding/application/file?key=...   (own documents or agreement templates)
async function fileUrl(who, event) {
  const key = String(event?.queryStringParameters?.key ?? "");
  const own = key.startsWith(`accounts/${who.accountId}/`);
  const template = AGREEMENTS.some((a) => `templates/${a.template}` === key);
  if (!own && !template) return response(404, { ok: false, error: "File not found" });

  const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: BUCKET, Key: key }), {
    expiresIn: URL_TTL_SECONDS,
  });
  return response(200, { ok: true, url });
}

/** The sent, still-open request a `req-<requestId>-<fileId>` slot belongs to. */
function openRequest(app, slot) {
  const r = app?.review;
  if (app?.status !== "SUBMITTED" || r?.appStatus !== "Info requested") return null;
  // An ask answered once still takes a file while the application is open for answers: the
  // customer may have sent the wrong copy, or we may have asked for the document again.
  // Sending the new file is what closes it, so the ask reopens when one is attached.
  return (r.requests ?? []).find((q) => q.sent && slot.startsWith(`req-${q.id}-`)) ?? null;
}

/** Updates the review state with the same optimistic lock the admin console uses (`review.rev`). */
async function updateReview(accountId, app, change) {
  const next = change(structuredClone(app.review));
  if (next?.error) return next;
  next.rev = (app.review.rev ?? 0) + 1;
  try {
    await ddb.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { accountId },
      UpdateExpression: "SET review = :next, updatedAt = :now",
      ConditionExpression: "review.rev = :rev",
      ExpressionAttributeValues: { ":next": next, ":rev": app.review.rev ?? 0, ":now": new Date().toISOString() },
    }));
  } catch (err) {
    if (err.name !== "ConditionalCheckFailedException") throw err;
    return { error: response(409, { ok: false, error: "Your application was just updated. Reload and try again." }) };
  }
  return { review: next };
}

// POST /onboarding/application/requests/file  { requestId, file: { key, name, size, contentType }, remove? }
async function requestFile(who, input) {
  const loaded = await load(who.accountId);
  const { app } = loaded;
  const requestId = String(input?.requestId ?? "");
  const key = String(input?.file?.key ?? "");
  const slot = key.split("/")[2] ?? "";
  if (!key.startsWith(`accounts/${who.accountId}/req-${requestId}-`)) {
    console.log(JSON.stringify({ msg: "request file rejected", why: "key", accountId: who.accountId, requestId, key }));
    return response(400, { ok: false, error: "Invalid file" });
  }
  if (!openRequest(app, slot)) {
    // Which of the three it was — the application, its status, or the request — decides
    // whether this is a stale page or a request that has already been answered.
    console.log(JSON.stringify({ msg: "request file rejected", why: "closed", accountId: who.accountId, requestId,
      appStatus: app?.status, reviewStatus: app?.review?.appStatus,
      request: (app?.review?.requests ?? []).filter((q) => q.id === requestId)
        .map((q) => ({ sent: q.sent, respondedAt: q.respondedAt ?? null })) }));
    return response(409, { ok: false, error: "This request is no longer open" });
  }
  if (!input.remove) {
    try { await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })); }
    catch { return response(400, { ok: false, error: "The upload didn't finish. Please try again." }); }
  }
  const r = await updateReview(who.accountId, app, (review) => {
    const q = review.requests.find((x) => x.id === requestId);
    q.files = (q.files ?? []).filter((f) => f.key !== key);
    if (!input.remove) {
      q.files.push({
        key, name: String(input.file.name ?? "file").slice(0, 200), size: Number(input.file.size) || 0,
        contentType: String(input.file.contentType ?? ""), uploadedAt: new Date().toISOString(),
      });
      // A new file against an ask already answered makes it something to send again, so it
      // goes back to being outstanding and travels with the next response.
      q.respondedAt = null;
    }
    return review;
  });
  if (r.error) return r.error;
  return response(200, view({ ...loaded, app: { ...app, review: r.review } }));
}

/**
 * Files the customer sent for a request that names a document slot, as `{ slot, file }` pairs:
 * these fill the document itself, so a re-sent document stops showing as missing instead of
 * appearing as a separate row. Slots that take several files get one entry per file.
 */
function answeredSlots(requests) {
  const out = [];
  for (const q of requests) {
    if (!q.slot || !isValidSlot(q.slot)) continue;
    for (const file of q.files ?? []) {
      const multi = MULTI_SLOTS.includes(q.slot);
      out.push({ slot: multi ? `${q.slot}-${randomUUID()}` : q.slot, file });
    }
  }
  return out;
}

/** Writes the answered files into `data.files` (one update; the review lock has already passed). */
async function attachAnsweredFiles(accountId, pairs) {
  if (!pairs.length) return;
  const names = {};
  const values = {};
  const sets = pairs.map(({ slot, file }, i) => {
    names[`#s${i}`] = slot;
    values[`:f${i}`] = {
      key: file.key, name: file.name, size: file.size,
      contentType: file.contentType ?? "", uploadedAt: file.uploadedAt,
    };
    return `#data.#files.#s${i} = :f${i}`;
  });
  await ddb.send(new UpdateCommand({
    TableName: TABLE_NAME,
    Key: { accountId },
    UpdateExpression: `SET ${sets.join(", ")}`,
    ExpressionAttributeNames: { "#data": "data", "#files": "files", ...names },
    ExpressionAttributeValues: values,
  }));
}

/** The edit list has been reported to the reviewer; the next round of asks starts a new one. */
async function clearCustomerEdits(accountId) {
  await ddb.send(new UpdateCommand({
    TableName: TABLE_NAME,
    Key: { accountId },
    UpdateExpression: "REMOVE customerEdits",
  })).catch((err) => console.error(JSON.stringify({ msg: "clearing customer edits failed", accountId, error: err.message })));
}

// POST /onboarding/application/respond  — the customer has answered every request
async function respond(who) {
  const loaded = await load(who.accountId);
  const { app } = loaded;
  if (app.status !== "SUBMITTED" || app.review?.appStatus !== "Info requested") {
    return response(409, { ok: false, error: "There is nothing to respond to" });
  }
  let answered = [];
  const edited = app.customerEdits?.fields ?? [];
  const r = await updateReview(who.accountId, app, (review) => {
    const open = review.requests.filter((q) => q.sent && !q.respondedAt);
    // An older ask for a document the applicant has already answered is satisfied by that
    // answer: they were asked twice for one file, and sent it once.
    const answeredSlot = new Set(open.filter((q) => q.slot && (q.files ?? []).length).map((q) => q.slot));
    const missing = open.filter((q) => !(q.files ?? []).length && !(q.slot && answeredSlot.has(q.slot)));
    if (missing.length) return { error: response(400, { ok: false, error: "Upload a file for every request before sending." }) };
    const at = new Date().toISOString();
    open.forEach((q) => { q.respondedAt = at; });
    answered = answeredSlots(open);
    review.appStatus = "Under review";
    review.repliedAt = at;
    const by = { at, byEmail: who.email ?? "Customer", byTeam: "Customer" };
    review.history = [...(review.history ?? []), { what: `Customer sent ${open.length} requested item${open.length > 1 ? "s" : ""}`, ...by }];
    // Answers they corrected before re-submitting. The agreements are printed from these, so
    // the entry names the fields: a reviewer re-reading the re-uploaded document can see at a
    // glance which detail on it is meant to have changed.
    if (edited.length) {
      const shown = edited.slice(0, MAX_EDITS_LISTED).map(editLabel);
      const more = edited.length - shown.length;
      review.history.push({
        what: `Customer updated ${edited.length} answer${edited.length > 1 ? "s" : ""} before re-submitting: ${shown.join("; ")}${more > 0 ? ` and ${more} more` : ""}`,
        ...by,
      });
    }
    return review;
  });
  if (r.error) return r.error;
  if (edited.length) await clearCustomerEdits(who.accountId);
  await attachAnsweredFiles(who.accountId, answered);
  const data = { ...app.data, files: { ...app.data.files } };
  for (const { slot, file } of answered) data.files[slot] = file;
  console.log(JSON.stringify({ msg: "customer responded", accountId: who.accountId, attached: answered.length }));
  return response(200, view({ ...loaded, app: { ...app, data, review: r.review } }));
}

// POST /onboarding/application/submit
async function submitApplication(who) {
  const loaded = await load(who.accountId);
  const { app, account } = loaded;
  if (app.status !== "DRAFT") return response(409, { ok: false, error: "This application has already been submitted" });

  const progress = completion(app.data, account.accountType);
  if (!progress.complete) {
    return response(400, { ok: false, error: "Please complete every section before submitting.", missing: progress.missing });
  }
  // Every required file must really be in S3.
  for (const slot of requiredSlots(app.data, account.accountType)) {
    for (const actual of filesFor(app.data.files, slot)) {
      try {
        await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: app.data.files[actual].key }));
      } catch {
        return response(400, { ok: false, error: "A document is missing. Please upload it again.", missing: [slot] });
      }
    }
  }

  const now = new Date().toISOString();
  const applicationRef = `HSH-${now.slice(0, 4)}-${String(randomInt(0, 1_000_000)).padStart(6, "0")}`;
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { accountId: who.accountId },
        UpdateExpression: "SET #s = :submitted, submittedAt = :now, submittedBy = :sub, applicationRef = :ref, updatedAt = :now",
        ConditionExpression: "#s = :draft AND version = :v",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: {
          ":submitted": "SUBMITTED", ":draft": "DRAFT", ":now": now,
          ":sub": who.sub, ":ref": applicationRef, ":v": app.version,
        },
      })
    );
  } catch (err) {
    if (err.name !== "ConditionalCheckFailedException") throw err;
    return response(409, { ok: false, error: "This application was changed elsewhere. Reload to continue." });
  }

  await ddb
    .send(
      new UpdateCommand({
        TableName: ACCOUNTS_TABLE,
        Key: { accountId: who.accountId },
        UpdateExpression: "SET #s = :submitted, updatedAt = :now",
        ConditionExpression: "attribute_exists(accountId)",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":submitted": "SUBMITTED", ":now": now },
      })
    )
    .catch((err) => console.error(JSON.stringify({ msg: "account status update failed", accountId: who.accountId, error: err.message })));

  // A failed confirmation email must not fail the submission itself.
  await emailSubmitted(account).catch((err) =>
    console.error(JSON.stringify({ msg: "submitted email failed", accountId: who.accountId, error: err.message })));

  console.log(JSON.stringify({ msg: "application submitted", accountId: who.accountId, applicationRef }));
  return response(200, view({ app: { ...app, status: "SUBMITTED", submittedAt: now, applicationRef, updatedAt: now }, account }));
}

export const handler = async (event) => {
  if (!BUCKET) {
    console.error("Missing BUCKET");
    return response(500, { ok: false, error: "Service is not configured" });
  }
  const who = caller(event);
  if (!who) return response(401, { ok: false, error: "Sign in required" });

  let input = {};
  try {
    if (event?.body) {
      input = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body);
    }
  } catch {
    return response(400, { ok: false, error: "Invalid JSON body" });
  }

  const route = event?.routeKey ?? "";
  try {
    switch (route) {
      case "GET /onboarding/application": return await getApplication(who);
      case "PUT /onboarding/application": return await saveApplication(who, input);
      case "POST /onboarding/application/upload": return await createUpload(who, input);
      case "GET /onboarding/application/file": return await fileUrl(who, event);
      case "POST /onboarding/application/submit": return await submitApplication(who);
      case "POST /onboarding/application/requests/file": return await requestFile(who, input);
      case "POST /onboarding/application/respond": return await respond(who);
      default: return response(404, { ok: false, error: "Not found" });
    }
  } catch (err) {
    if (err.name === "MissingAccountError") {
      return response(409, {
        ok: false,
        error: "We couldn't find your onboarding account. Please contact Hua Seng Heng so we can re-issue your reference code.",
      });
    }
    console.error(JSON.stringify({ msg: "application failed", route, accountId: who.accountId, error: err.message }));
    return response(500, { ok: false, error: "Something went wrong. Please try again." });
  }
};
