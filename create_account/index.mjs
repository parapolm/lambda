import { randomUUID } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import {
  CognitoIdentityProviderClient,
  AdminCreateUserCommand,
  AdminGetUserCommand,
  AdminUpdateUserAttributesCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { sendReferenceCodeEmail } from "./email.mjs";

const TABLE_NAME = process.env.TABLE_NAME || "hsh-onboarding-accounts";
const CODE_GENERATOR_FUNCTION = process.env.CODE_GENERATOR_FUNCTION || "hsh-code-generator";
const ONBOARDING_USER_POOL_ID = process.env.ONBOARDING_USER_POOL_ID;
/** Admin groups (hsh-admin user pool) allowed to create accounts. */
const ALLOWED_GROUPS = (process.env.ALLOWED_GROUPS || "super-admin,sales")
  .split(",").map((g) => g.trim()).filter(Boolean);

/** Stored code -> display label. The code is what goes in `accountType`. */
export const ACCOUNT_TYPES = Object.freeze({
  CORPORATE: "Corporate Customer",
  INDIVIDUAL: "Individual Customer",
  BANK: "Bank",
  REFINERY: "Refinery",
  WAREHOUSE: "Warehouse",
});

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const lambda = new LambdaClient({});
const cognito = new CognitoIdentityProviderClient({});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_NAME_LENGTH = 200;

function response(statusCode, body) {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

/**
 * Reads the caller from the API Gateway HTTP API JWT authorizer (hsh-admin pool).
 * `cognito:groups` arrives as a string like "[super-admin onboarding-officer]".
 */
function caller(event) {
  const claims = event?.requestContext?.authorizer?.jwt?.claims;
  if (!claims?.sub) return null;
  const raw = claims["cognito:groups"] ?? "";
  const groups = Array.isArray(raw)
    ? raw
    : String(raw).replace(/^\[|\]$/g, "").split(/[\s,]+/).filter(Boolean);
  return { sub: claims.sub, email: claims.email, groups };
}

/** Returns { value } on success or { errors } listing every problem with the input. */
function validate(input) {
  const companyName = String(input.companyName ?? "").trim();
  const customerName = String(input.customerName ?? "").trim();
  const email = String(input.email ?? "").trim().toLowerCase();
  const accountType = String(input.accountType ?? "").trim();

  const errors = [];
  // Individuals have no company; the name on the account is the customer's.
  if (!companyName && accountType !== "INDIVIDUAL") errors.push("companyName is required");
  else if (companyName.length > MAX_NAME_LENGTH) errors.push("companyName is too long");
  if (!customerName) errors.push("customerName is required");
  else if (customerName.length > MAX_NAME_LENGTH) errors.push("customerName is too long");
  if (!email) errors.push("email is required");
  else if (!EMAIL_RE.test(email) || email.length > 254) errors.push("email is not valid");
  if (!accountType) errors.push("accountType is required");
  else if (!Object.hasOwn(ACCOUNT_TYPES, accountType)) {
    errors.push(`accountType must be one of: ${Object.keys(ACCOUNT_TYPES).join(", ")}`);
  }

  return errors.length
    ? { errors }
    : { value: { companyName, customerName, email, accountType } };
}

/** Calls hsh-code-generator so there is only one place that creates codes. */
async function generateCode({ accountId, email }) {
  const out = await lambda.send(
    new InvokeCommand({
      FunctionName: CODE_GENERATOR_FUNCTION,
      Payload: Buffer.from(JSON.stringify({ body: JSON.stringify({ accountId, email }) })),
    })
  );
  const result = JSON.parse(Buffer.from(out.Payload).toString("utf8"));
  if (out.FunctionError || result.statusCode !== 200) {
    throw new Error(`code generator failed: ${out.FunctionError || result.body}`);
  }
  return JSON.parse(result.body); // { code, expiresAt, expiresAtIso }
}

/** Creates the customer's login in the hsh-onboarding pool (passwordless, no invite email). */
async function createOnboardingUser({ accountId, email, customerName }) {
  try {
    await cognito.send(
      new AdminCreateUserCommand({
        UserPoolId: ONBOARDING_USER_POOL_ID,
        Username: email,
        UserAttributes: [
          { Name: "email", Value: email },
          { Name: "email_verified", Value: "true" },
          { Name: "name", Value: customerName },
          { Name: "custom:accountId", Value: accountId },
        ],
        MessageAction: "SUPPRESS",
      })
    );
  } catch (err) {
    if (err.name !== "UsernameExistsException") throw err;
    // A login already exists for this email. Fine if it is this account's own.
    const user = await cognito.send(
      new AdminGetUserCommand({ UserPoolId: ONBOARDING_USER_POOL_ID, Username: email })
    );
    const existing = user.UserAttributes?.find((a) => a.Name === "custom:accountId")?.Value;
    if (existing === accountId) return;
    // It names another account: only safe to take over if that account is gone (deleted test
    // data leaves the login behind, and the email would otherwise be unusable for good).
    if (existing && (await accountExists(existing))) {
      throw new Error(`onboarding login for this email belongs to another account (${existing})`);
    }
    console.log(JSON.stringify({ msg: "adopting orphaned onboarding login", email, wasAccountId: existing ?? null, accountId }));
    await cognito.send(
      new AdminUpdateUserAttributesCommand({
        UserPoolId: ONBOARDING_USER_POOL_ID,
        Username: email,
        UserAttributes: [
          { Name: "custom:accountId", Value: accountId },
          { Name: "name", Value: customerName },
        ],
      })
    );
  }
}

/** Whether an account row still exists (an orphaned login points at one that doesn't). */
async function accountExists(accountId) {
  const out = await ddb.send(new GetCommand({
    TableName: TABLE_NAME,
    Key: { accountId },
    ProjectionExpression: "accountId",
  }));
  return Boolean(out.Item);
}

export const handler = async (event) => {
  if (!ONBOARDING_USER_POOL_ID) {
    console.error("Missing ONBOARDING_USER_POOL_ID");
    return response(500, { ok: false, error: "Service is not configured" });
  }

  const who = caller(event);
  if (!who) return response(401, { ok: false, error: "Sign in required" });
  if (!who.groups.some((g) => ALLOWED_GROUPS.includes(g))) {
    return response(403, { ok: false, error: "You don't have permission to create accounts" });
  }

  let input = {};
  try {
    if (event?.body) {
      input = JSON.parse(
        event.isBase64Encoded
          ? Buffer.from(event.body, "base64").toString("utf8")
          : event.body
      );
    }
  } catch {
    return response(400, { ok: false, error: "Invalid JSON body" });
  }

  const { value, errors } = validate(input ?? {});
  if (errors) return response(400, { ok: false, errors });

  const accountId = randomUUID();
  const now = new Date().toISOString();
  const account = {
    accountId,
    ...value,
    status: "PENDING",
    createdAt: now,
    updatedAt: now,
    createdBy: who.sub,
    createdByEmail: who.email,
    updatedBy: who.sub,
  };

  // 1. Account + email lock in one transaction: one account per email, even under concurrency.
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: TABLE_NAME,
              Item: account,
              ConditionExpression: "attribute_not_exists(accountId)",
            },
          },
          {
            Put: {
              TableName: TABLE_NAME,
              Item: { accountId: `email#${value.email}`, ownerAccountId: accountId, createdAt: now },
              ConditionExpression: "attribute_not_exists(accountId)",
            },
          },
        ],
      })
    );
  } catch (err) {
    if (err.name === "TransactionCanceledException") {
      console.log(JSON.stringify({ msg: "duplicate account email" }));
      return response(409, { ok: false, error: "An account with this email already exists" });
    }
    console.error(JSON.stringify({ msg: "account creation failed", error: err.message }));
    return response(500, { ok: false, error: "Could not create account" });
  }

  // 2-4. Code, login, email. The account already exists, so report which step failed.
  let step = "generate reference code";
  try {
    const { code, displayCode, expiresAt, expiresAtIso } = await generateCode({ accountId, email: value.email });

    step = "save reference code on account";
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { accountId },
        UpdateExpression: "SET referenceCode = :code, referenceCodeExpiresAt = :exp, referenceCodeIssuedAt = :now, updatedAt = :now",
        ExpressionAttributeValues: { ":code": code, ":exp": expiresAt, ":now": new Date().toISOString() },
      })
    );
    account.referenceCode = code;
    account.referenceCodeDisplay = displayCode;
    account.referenceCodeExpiresAt = expiresAt;

    step = "create onboarding login";
    await createOnboardingUser({ accountId, email: value.email, customerName: value.customerName });

    step = "send reference code email";
    await sendReferenceCodeEmail({
      to: value.email,
      customerName: value.customerName,
      companyName: value.companyName,
      code: displayCode,
      expiresAtIso,
    });
  } catch (err) {
    console.error(JSON.stringify({ msg: "account follow-up failed", accountId, step, error: err.message }));
    return response(502, {
      ok: false,
      error: `Account was created but this step failed: ${step}`,
      account: { ...account, accountTypeLabel: ACCOUNT_TYPES[account.accountType] },
    });
  }

  console.log(JSON.stringify({ msg: "account created", accountId, accountType: value.accountType, by: who.sub }));
  return response(201, {
    ok: true,
    account: { ...account, accountTypeLabel: ACCOUNT_TYPES[account.accountType] },
  });
};
