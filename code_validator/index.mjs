import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import {
  CognitoIdentityProviderClient,
  InitiateAuthCommand,
  RespondToAuthChallengeCommand,
} from "@aws-sdk/client-cognito-identity-provider";

const TABLE_NAME = process.env.TABLE_NAME || "hsh-onboarding-reference-codes";
const ONBOARDING_CLIENT_ID = process.env.ONBOARDING_CLIENT_ID;

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const cognito = new CognitoIdentityProviderClient({});

function response(statusCode, body) {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

/** Deliberately vague: never reveal whether a code exists or has expired. */
const INVALID = response(400, {
  ok: false,
  error: "That reference code is not valid. Please check it and try again.",
});

/** Only ever show a masked hint of the destination address. */
function maskEmail(email) {
  const [user, domain] = email.split("@");
  const head = user.slice(0, 2);
  return `${head}${"*".repeat(Math.max(user.length - 2, 1))}@${domain}`;
}

/** Accepts "HSH-K7PX-49QM", "k7px-49qm", "K7PX 49QM", etc. and returns the stored form "K7PX49QM". */
const normalizeCode = (value) => {
  const code = String(value ?? "").toUpperCase().replace(/[\s-]/g, "");
  return code.length === 11 && code.startsWith("HSH") ? code.slice(3) : code;
};
const CODE_RE = /^[A-HJKMNP-Z2-9]{8}$/;

/** Returns the email linked to a live code, or null. */
async function emailForCode(code) {
  if (!CODE_RE.test(code)) return null;
  const { Item: record } = await ddb.send(new GetCommand({ TableName: TABLE_NAME, Key: { code } }));
  const now = Math.floor(Date.now() / 1000);
  // TTL deletion is delayed, so expiry must be checked here.
  if (!record || record.status !== "active" || !record.expiresAt || record.expiresAt <= now) {
    console.log(JSON.stringify({ msg: "validation rejected", code, found: Boolean(record) }));
    return null;
  }
  if (!record.email) {
    console.error(JSON.stringify({ msg: "code has no email attached", code }));
    return null;
  }
  return record.email;
}

/** Step 1: reference code -> Cognito emails a one-time sign-in code. */
async function start(input) {
  const code = normalizeCode(input.code);
  const email = await emailForCode(code);
  if (!email) return INVALID;

  const out = await cognito.send(
    new InitiateAuthCommand({
      ClientId: ONBOARDING_CLIENT_ID,
      AuthFlow: "USER_AUTH",
      AuthParameters: { USERNAME: email, PREFERRED_CHALLENGE: "EMAIL_OTP" },
    })
  );
  if (out.ChallengeName !== "EMAIL_OTP") {
    console.error(JSON.stringify({ msg: "unexpected challenge", code, challenge: out.ChallengeName }));
    return response(502, { ok: false, error: "Sign-in is not available right now. Please try again." });
  }

  console.log(JSON.stringify({ msg: "otp sent", code }));
  return response(200, { ok: true, session: out.Session, emailSentTo: maskEmail(email) });
}

/** Step 2: one-time code -> Cognito tokens (the ID token carries custom:accountId). */
async function verify(input) {
  const code = normalizeCode(input.code);
  const session = String(input.session ?? "");
  const otp = String(input.otp ?? "").trim();
  if (!session || !/^\d{6,8}$/.test(otp)) {
    return response(400, { ok: false, error: "session and otp are required" });
  }

  const email = await emailForCode(code);
  if (!email) return INVALID;

  try {
    const out = await cognito.send(
      new RespondToAuthChallengeCommand({
        ClientId: ONBOARDING_CLIENT_ID,
        ChallengeName: "EMAIL_OTP",
        Session: session,
        ChallengeResponses: { USERNAME: email, EMAIL_OTP_CODE: otp },
      })
    );
    if (!out.AuthenticationResult) {
      return response(400, { ok: false, error: "That code is not correct.", session: out.Session });
    }
    const { IdToken, AccessToken, RefreshToken, ExpiresIn } = out.AuthenticationResult;
    console.log(JSON.stringify({ msg: "onboarding sign-in", code }));
    return response(200, {
      ok: true,
      tokens: { idToken: IdToken, accessToken: AccessToken, refreshToken: RefreshToken, expiresIn: ExpiresIn },
    });
  } catch (err) {
    if (["CodeMismatchException", "NotAuthorizedException", "ExpiredCodeException"].includes(err.name)) {
      console.log(JSON.stringify({ msg: "otp rejected", code, reason: err.name }));
      return response(400, { ok: false, error: "That code is not correct or has expired. Request a new one." });
    }
    throw err;
  }
}

export const handler = async (event) => {
  if (!ONBOARDING_CLIENT_ID) {
    console.error("Missing ONBOARDING_CLIENT_ID");
    return response(500, { ok: false, error: "Service is not configured" });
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

  // POST .../start  { code }                 -> { session, emailSentTo }
  // POST .../verify { code, session, otp }   -> { tokens }
  const path = event?.rawPath ?? event?.path ?? "";
  try {
    if (path.endsWith("/start")) return await start(input ?? {});
    if (path.endsWith("/verify")) return await verify(input ?? {});
    return response(404, { ok: false, error: "Not found" });
  } catch (err) {
    console.error(JSON.stringify({ msg: "code validator failed", path, error: err.message }));
    return response(500, { ok: false, error: "Something went wrong. Please try again." });
  }
};
