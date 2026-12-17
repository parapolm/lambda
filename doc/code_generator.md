# code_generator

Creates a unique 8-character onboarding reference code (letters + digits), shown as `HSH-K7PX-49QM`.

- **Source:** `code_generator/index.mjs`
- **Deployed as:** `hsh-code-generator`
- **Called by:** `hsh-create-account` (Lambda invoke). Not exposed through API Gateway.
- **Uses:** DynamoDB `hsh-onboarding-reference-codes`

## How it works

1. Picks 8 random characters (`crypto.randomInt`) from `ABCDEFGHJKMNPQRSTUVWXYZ23456789`. Look-alikes 0/O and 1/I/L are left out, and every code has at least one letter and one digit, so it can't be confused with Cognito's **8-digit** sign-in code. That's about 850 billion combinations.
2. Writes it with `ConditionExpression: attribute_not_exists(code)`. On a collision it tries
   again, up to `MAX_ATTEMPTS`.
3. Sets `expiresAt` = now + `CODE_TTL_DAYS`. DynamoDB TTL deletes the item some time after that
   (not instantly, so `code_validator` checks `expiresAt` itself).

## Request

The event uses the API Gateway shape (`{ "body": "<json string>" }`):

```json
{ "accountId": "b2efe5ca-…", "email": "jane@acme.com" }
```

Both are optional for the generator itself, but `code_validator` rejects codes without `email`.

## Response

200:
```json
{ "code": "K7PX49QM", "displayCode": "HSH-K7PX-49QM", "expiresAt": 1761000000, "expiresAtIso": "2026-10-17T05:00:00.000Z" }
```
400 `Invalid JSON body` · 500 `Could not generate reference code`

## Data: table `hsh-onboarding-reference-codes`

- Partition key: `code` (S). TTL attribute: `expiresAt`.

| attribute | type | meaning |
|---|---|---|
| `code` | S | 8 characters, stored without the dash (`K7PX49QM`) |
| `status` | S | `active` |
| `createdAt` | S | ISO timestamp |
| `expiresAt` | N | epoch seconds (TTL) |
| `accountId` | S | account in `hsh-onboarding-accounts` |
| `email` | S | lower-cased customer email |

## Configuration

| env var | default | meaning |
|---|---|---|
| `TABLE_NAME` | `hsh-onboarding-reference-codes` | DynamoDB table |
| `CODE_TTL_DAYS` | `30` | how long a code stays valid |
| `MAX_ATTEMPTS` | `10` | collision retries |

## Permissions

Role `hsh-lambda-code-generator` (`manager/iam/hsh-lambda-code-generator.json`) plus `AWSLambdaBasicExecutionRole`:
`dynamodb:PutItem` on the table.

## Deploy

    ./build.sh code_generator
