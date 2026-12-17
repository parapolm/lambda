# Lambda functions

One document per function: what it does, its request/response, the data it touches,
configuration, permissions, and how to deploy it.

AWS infrastructure (accounts, IAM, tables, Cognito pools, logs) is managed from
`../manager/`. Start with `manager/HANDOVER.md`. Auth design: `manager/docs/auth-design.md`.

| Function | Deployed name | Called by | Purpose |
|---|---|---|---|
| [create_account](create_account.md) | `hsh-create-account` | Admin console (signed-in admin) | Creates a company account, its reference code and onboarding login, and emails the code |
| [code_generator](code_generator.md) | `hsh-code-generator` | `hsh-create-account` (Lambda invoke) | Creates a unique 8-character reference code (letters + digits) |
| [code_validator](code_validator.md) | `hsh-code-validator` | Onboarding site (public) | Reference code → email one-time code → Cognito tokens |
| [admin_api](admin_api.md) | `hsh-admin-api` | Admin console (signed-in staff) | Reference codes; applications queue, review detail, document access, Compliance approve and document requests |
| [application](application.md) | `hsh-application` | Onboarding site (signed-in customer) | Load/autosave the application, document uploads, submit |

## Onboarding flow

1. An admin (group `super-admin` or `onboarding-officer`) calls **create_account**:
   - saves the account in `hsh-onboarding-accounts` (status `PENDING`)
   - invokes **code_generator**, which saves the code in `hsh-onboarding-reference-codes` with `accountId` + `email`
   - creates the customer login in Cognito pool `hsh-onboarding` with `custom:accountId`
   - emails the reference code to the customer
2. The customer enters the code on the onboarding site → **code_validator** `/start` → Cognito emails a one-time code.
3. The customer enters the one-time code → **code_validator** `/verify` → Cognito tokens.
   The ID token's `custom:accountId` says which account they may edit.
4. The customer fills in the application → **application** (autosave, uploads to S3, submit → `SUBMITTED`).

## Conventions (all functions)

- Runtime **Node.js 22.x**, ES modules (`index.mjs`), handler `index.handler`, region `ap-southeast-1`.
- Names in AWS start with `hsh-`; each function has its own execution role `hsh-lambda-<name>`.
- Invoked through API Gateway HTTP API: JSON body in, `{ statusCode, headers, body }` out.
  Base64-encoded bodies are handled.
- AWS SDK v3 comes with the runtime, so it is a dev dependency only and is not bundled.
- Logs are single-line JSON (`{"msg": ...}`) for CloudWatch Logs Insights.
- Admin endpoints read the caller from the JWT authorizer claims (`sub`, `cognito:groups`) and store `createdBy` / `updatedBy`.

## Building and deploying

From this `lambda/` folder:

    ./build.sh <function_folder>     # -> dist/<function_folder>.zip

Deploy from `manager/`, which builds, uploads, waits for the update and prints the new
code sha — all logged:

    scripts/deploy-lambda.sh <function_folder>      # or several, or: all
    DRY_RUN=1 scripts/deploy-lambda.sh all          # build and show what would change

The deployed name is `hsh-` + the folder with underscores turned into hyphens
(`admin_api` → `hsh-admin-api`). Each environment is its own AWS account, so the names are the
same everywhere; `manager/.env` decides which account is reached and the run aborts if the
profile resolves to a different one.

## Shared files
A function can reuse another's file by listing it in its `.shared` file (`<source relative to lambda/> <destination>`); `build.sh` copies it in before zipping. Example: `admin_api/.shared` pulls in `application/model.mjs` and `create_account/email.mjs`.

## Adding a new function

1. Create `<name>/` with `index.mjs` and `package.json` (copy an existing one).
2. Add `doc/<name>.md` with the same sections as the other docs, and a row to the table above.
3. Put its IAM policy in `manager/iam/hsh-lambda-<name>.json`; an admin creates the role.
