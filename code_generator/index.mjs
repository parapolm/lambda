import { randomInt } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";

const TABLE_NAME = process.env.TABLE_NAME || "hsh-onboarding-reference-codes";
const CODE_TTL_DAYS = Number(process.env.CODE_TTL_DAYS || 30);
const MAX_ATTEMPTS = Number(process.env.MAX_ATTEMPTS || 10);

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

// 8 characters from letters and digits, without look-alikes (0/O, 1/I/L), so it can't be
// mistaken for Cognito's 8-digit sign-in code. Stored as "K7PX49QM", shown as "HSH-K7PX-49QM".
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;

function randomCode() {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  // Always mix letters and digits, so it never looks like a number-only code.
  return /\d/.test(code) && /[A-Z]/.test(code) ? code : randomCode();
}

const formatCode = (code) => `HSH-${code.slice(0, 4)}-${code.slice(4)}`;

async function createUniqueCode(meta) {
  const now = new Date();
  const expiresAt = Math.floor(now.getTime() / 1000) + CODE_TTL_DAYS * 86400;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const code = randomCode();
    try {
      await ddb.send(
        new PutCommand({
          TableName: TABLE_NAME,
          Item: {
            code,
            status: "active",
            createdAt: now.toISOString(),
            expiresAt,
            ...meta,
          },
          ConditionExpression: "attribute_not_exists(code)",
        })
      );
      return { code, expiresAt, attempts: attempt };
    } catch (err) {
      if (err.name !== "ConditionalCheckFailedException") throw err;
      // collision — try another code
    }
  }
  throw new Error(`Could not generate a unique code after ${MAX_ATTEMPTS} attempts`);
}

function response(statusCode, body) {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export const handler = async (event) => {
  let input = {};
  try {
    if (event?.body) {
      input = JSON.parse(event.isBase64Encoded
        ? Buffer.from(event.body, "base64").toString("utf8")
        : event.body);
    }
  } catch {
    return response(400, { error: "Invalid JSON body" });
  }

  const meta = {};
  if (input.accountId) meta.accountId = String(input.accountId);
  if (input.email) meta.email = String(input.email).trim().toLowerCase();

  try {
    const { code, expiresAt, attempts } = await createUniqueCode(meta);
    console.log(JSON.stringify({ msg: "code generated", code, attempts }));
    return response(200, {
      code,
      displayCode: formatCode(code),
      expiresAt,
      expiresAtIso: new Date(expiresAt * 1000).toISOString(),
    });
  } catch (err) {
    console.error(JSON.stringify({ msg: "code generation failed", error: err.message }));
    return response(500, { error: "Could not generate reference code" });
  }
};
