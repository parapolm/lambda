# create_account

An admin creates a company account. The function saves it, generates a reference code,
creates the customer's onboarding login and emails them the code.

- **Source:** `create_account/index.mjs`, `create_account/email.mjs`
- **Deployed as:** `hsh-create-account`
- **Called by:** admin console, `POST /admin/accounts`, behind the API Gateway JWT authorizer (pool `hsh-admin`)
- **Uses:** DynamoDB `hsh-onboarding-accounts`, Lambda `hsh-code-generator`, Cognito pool `hsh-onboarding`, SES

## Who may call it

The caller's `cognito:groups` must include one of `ALLOWED_GROUPS` (default `super-admin`, `onboarding-officer`).
No token → 401; wrong group → 403. The caller's `sub` is saved as `createdBy` / `updatedBy`.

## How it works

1. Validates the four required fields. Every problem is returned together.
2. Writes the account (status `PENDING`) and an email lock item in one `TransactWriteItems`.
   If the email already has an account, the whole write fails → 409.
3. Invokes `hsh-code-generator` with `{ accountId, email }` and saves `referenceCode` +
   `referenceCodeExpiresAt` on the account.
4. Creates the Cognito user in `hsh-onboarding` (username = email, `email_verified=true`,
   `custom:accountId`, no invite email). If the user already exists with the same accountId, that's fine.
5. Emails the reference code (shown as `HSH-XXXX-XXXX`) through SES.

If step 3, 4 or 5 fails, the account already exists: the response is 502 with the step name
and the account, so an admin can fix it and retry that step.

## Request

```json
{
  "companyName": "Acme Ltd",
  "customerName": "Jane Doe",
  "email": "jane@acme.com",
  "accountType": "CORPORATE_PRIVATE_LIMITED"
}
```

| field | required | rules |
|---|---|---|
| `companyName` | yes | trimmed, 1–200 chars |
| `customerName` | yes | trimmed, 1–200 chars |
| `email` | yes | trimmed, **lower-cased**, basic format check, ≤ 254 chars |
| `accountType` | yes | must **exactly** match a code below |

## Account types

Store the **code** in `accountType`; show the **label** on the website. The list is
`ACCOUNT_TYPES` in `index.mjs`. **Don't rename an existing code.**

| # | Code (stored) | Label (display) |
|---|---|---|
| 1 | `CORPORATE` | Corporate Customer |
| 2 | `INDIVIDUAL` | Individual Customer (not a company: `companyName` is optional) |
| 3 | `BANK` | Bank |
| 4 | `REFINERY` | Refinery |
| 5 | `WAREHOUSE` | Warehouse |


## Responses

| status | body | when |
|---|---|---|
| 201 | `{ ok: true, account }` | everything succeeded |
| 400 | `{ ok: false, errors: [...] }` | validation failed |
| 400 | `Invalid JSON body` | |
| 401 / 403 | `Sign in required` / `You don't have permission…` | auth |
| 409 | `An account with this email already exists` | duplicate email |
| 500 | `Could not create account` | DynamoDB error on step 2 |
| 502 | `{ ok: false, error: "Account was created but this step failed: <step>", account }` | steps 3–5 |

201 `account`:
```json
{
  "accountId": "3f6c1b2e-…", "companyName": "Acme Ltd", "customerName": "Jane Doe",
  "email": "jane@acme.com", "accountType": "CORPORATE_PRIVATE_LIMITED",
  "accountTypeLabel": "Corporate - Private limited", "status": "PENDING",
  "referenceCode": "K7PX49QM", "referenceCodeDisplay": "HSH-K7PX-49QM", "referenceCodeExpiresAt": 1761000000,
  "createdAt": "…", "updatedAt": "…", "createdBy": "<admin sub>", "updatedBy": "<admin sub>"
}
```
`accountTypeLabel` is in the response only; it isn't saved.

## Data: table `hsh-onboarding-accounts`

Schema and indexes: `manager/docs/table-hsh-onboarding-accounts.md`.

Email lock item (not a real account; skip ids starting with `email#` when scanning):

| attribute | meaning |
|---|---|
| `accountId` | `email#<email>` |
| `ownerAccountId` | the account that owns this email |
| `createdAt` | ISO timestamp |

## Configuration

| env var | default | meaning |
|---|---|---|
| `TABLE_NAME` | `hsh-onboarding-accounts` | DynamoDB table |
| `CODE_GENERATOR_FUNCTION` | `hsh-code-generator` | Lambda to invoke |
| `ONBOARDING_USER_POOL_ID` | (required) | `ap-southeast-1_RdJuWmJ2S` (dev) |
| `ALLOWED_GROUPS` | `super-admin,onboarding-officer` | comma-separated |
| `FROM_ADDRESS` | (required) | `hsh.technology.org@gmail.com` (dev) |
| `FROM_NAME` | `HSH Onboarding` | |
| `ONBOARDING_BASE_URL` | (optional) | link shown in the email |

## Permissions

Role `hsh-lambda-create-account` (`manager/iam/hsh-lambda-create-account.json`) plus `AWSLambdaBasicExecutionRole`.

## Deploy

    ./build.sh create_account
