# code_validator

Signs an onboarding customer in: reference code → Cognito email one-time code → tokens.

- **Source:** `code_validator/index.mjs`
- **Deployed as:** `hsh-code-validator`
- **Called by:** onboarding site, public routes (no sign-in required)
- **Uses:** DynamoDB `hsh-onboarding-reference-codes` (read), Cognito pool `hsh-onboarding` (client `hsh-onboarding-web`)

## How it works

### `POST /onboarding/login/start`
1. Normalizes the code (upper-case, removes spaces, dashes and the `HSH` prefix, so `HSH-K7PX-49QM`, `hsh-k7px-49qm` and `K7PX49QM` all work), checks it's 8 valid characters, exists, `status = active` and `expiresAt > now`.
2. Takes the `email` saved on the code item. The customer never types their email.
3. Calls Cognito `InitiateAuth` (`USER_AUTH`, `PREFERRED_CHALLENGE=EMAIL_OTP`). Cognito emails a one-time code.
4. Returns the Cognito `session` and a masked email.

```json
// request
{ "code": "HSH-K7PX-49QM" }
// 200
{ "ok": true, "session": "AYABe…", "emailSentTo": "ja**@acme.com" }
```

### `POST /onboarding/login/verify`
1. Checks the reference code again and looks up the email.
2. Calls Cognito `RespondToAuthChallenge` with the one-time code.
3. Returns the tokens. The ID token has `custom:accountId`, `email` and `sub`.

```json
// request
{ "code": "HSH-K7PX-49QM", "session": "AYABe…", "otp": "123456" }
// 200
{ "ok": true, "tokens": { "idToken": "…", "accessToken": "…", "refreshToken": "…", "expiresIn": 3600 } }
```

The one-time code is valid for 5 minutes (app client auth session). The reference code is
**not** used up on sign-in, so the customer can come back and sign in again until it expires.

## Errors

| status | body | when |
|---|---|---|
| 400 | `That reference code is not valid…` | code missing, wrong format, unknown, inactive or expired (deliberately the same message) |
| 400 | `session and otp are required` | verify without them |
| 400 | `That code is not correct or has expired…` | wrong or expired one-time code |
| 404 | `Not found` | path is not `/start` or `/verify` |
| 502 | `Sign-in is not available…` | Cognito returned an unexpected challenge |
| 500 | `Something went wrong…` | anything else (see logs) |

## Security notes

- Reference codes are letters + digits (~850 billion combinations); routes are also throttled.
- Cognito's email one-time code is **always 8 digits** (AWS doesn't allow changing it). That's why reference codes contain letters.
- Cognito hides whether a user exists (`PreventUserExistenceErrors`).
- In the SES sandbox, one-time codes only reach verified addresses.

## Configuration

| env var | default | meaning |
|---|---|---|
| `TABLE_NAME` | `hsh-onboarding-reference-codes` | DynamoDB table |
| `ONBOARDING_CLIENT_ID` | (required) | `7e0kr4m42st2e3g74onr97phlo` (dev) |

## Permissions

Role `hsh-lambda-code-validator` (`manager/iam/hsh-lambda-code-validator.json`) plus `AWSLambdaBasicExecutionRole`:
`dynamodb:GetItem` on the codes table. `InitiateAuth` and `RespondToAuthChallenge` are public Cognito APIs and need no IAM permission.

## Deploy

    ./build.sh code_validator
