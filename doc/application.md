# application

The customer's onboarding application after sign-in: load, autosave, document uploads, submit.

- **Source:** `application/index.mjs`, `application/model.mjs` (rules; copied in `kyc/src/app/model.ts`, so keep both in sync)
- **Deployed as:** `hsh-application`
- **Called by:** KYC site `application.html`, with `Authorization: Bearer <ID token>` (JWT authorizer `hsh-onboarding-jwt`, pool `hsh-onboarding`)
- **Uses:** DynamoDB `hsh-onboarding-applications` (+ status on `hsh-onboarding-accounts`), S3 `hsh-onboarding-documents-dev-240815058625`

The account comes **only** from the token's `custom:accountId`. A customer can't read or write another account.

## Routes

| Route | Body / query | Returns |
|---|---|---|
| `GET /onboarding/application` | | `{ application }` (an empty DRAFT if none saved yet) |
| `PUT /onboarding/application` | `{ data, version }` | `{ application }`; 409 + latest `application` if `version` is stale |
| `POST /onboarding/application/upload` | `{ slot, fileName, contentType, size }` | `{ upload: { url, fields, key } }`: a signed S3 POST form, valid 5 min |
| `GET /onboarding/application/file` | `?key=` | `{ url }`: signed download URL, 5 min (own files or agreement templates only) |
| `POST /onboarding/application/submit` | | `{ application }` with `status: SUBMITTED`, `applicationRef` |
| `POST /onboarding/application/requests/file` | `{ requestId, file: { key, name, size, contentType }, remove? }` | Attach (or remove) a file for a request Sales sent. Only while status is Info requested; key must be `accounts/<id>/req-<requestId>-<fileId>/…` and exist in S3 |
| `POST /onboarding/application/respond` | | Every open request has a file → marks them responded, status back to **Under review** |

`application` = `{ status, data, version, updatedAt, submittedAt, applicationRef, progress }`.
`status` (after submitting) = `{ appStatus (Under review | Info requested | Approved | Rejected), requests: [{ id, text, sentAt, respondedAt, files }], reason (only when rejected), complete }`. It's built from the admin review state, and internal comments, configuration and team activity are never included.
`progress` = `{ items: {c1..c4}, agreements: {d1..d5}, declarations, missing: [...], complete }`.

## Data (`data`)

Design: `registration/hsh-onboarding-site/design/prototype.html`.

```json
{
  "person": { "first", "middle", "last", "passportNo", "passportExpiry", "nationality", "residenceCountry",
              "maritalStatus": "Single|Married|Other", "dob", "homeAddress", "mailingSameAsHome": true, "mailingAddress",
              "mobileCc", "mobile", "email" },
  "signingMethod": "self|notary",
  "notary": { "first", "middle", "last" },
  "company": { "legalName", "uen", "incorporationDate", "registeredAddress",
               "contactFirst", "contactMiddle", "contactLast", "contactDesignation",
               "contactEmail", "contactMobileCc", "contactMobile" },
  "shareholders": [ { "id", "first", "middle", "last", "pct", "nationality", "passportNo", "passportExpiry", "mobileCc", "mobile", "email" } ],
  "signers": [ { "id", "first", "middle", "last", "role", "email", "telCc", "tel" } ],
  "signingConditions": [ { "id", "type": "Individual|Group", "members": ["<signer id>"] } ],
  "signingRemark": "",
  "csas": [ { "id", "first", "middle", "last", "nationality", "passportNo", "passportExpiry", "mobileCc", "mobile", "email" } ],
  "traders": [ { "id", "first", "middle", "last", "role", "email", "phoneCc", "phone", "mobileCc", "mobile" } ],
  "agreementConditions": { "d1": ["<condition id>"] },
  "kyc": {},
  "contactAdmins": ["email"],
  "extraDocs": [ { "id", "name" } ],
  "declarations": { "accurate": false, "signed": false, "terms": false },
  "files": { "<slot>": { "key", "name", "size", "contentType", "uploadedAt" } }
}
```

Page steps: **1 Company Information** (company, signers, signing conditions) · **2 KYC** (fill in and review only → `kyc`, `kycGroups`, `shareholders`; no downloads) · **3 Agreement and Related Documents** (every required document including the KYC Questionnaire d4: `agreementConditions` picker for company types, download, `traders` on d5) · **4 Submission** (files, `contactAdmins`, `extraDocs`, `declarations`).

`kyc` holds answers by question key, and `kycGroups` holds repeating rows `{ lic|ubo|dir|mgt|mkt: [{ id, … }] }`. The question list and keys live in `kyc/src/app/kyc.ts`.
Questionnaire uploads share Submission slots: conformity programme → `aml`, anti-bribery policy → `abc`, licence copies → `lic-<row id>`.

**File slots**

| Slot | Document |
|---|---|
| `agreement-d1` … `agreement-d6` | Signed agreements and forms (d6 = Standard Settlement Instructions, individuals) |
| `notary` | Notary Public supporting document (individuals signing through a notary) |
| `id-original`, `id-english` | National ID Card, original and English translation (individuals) |
| `house-original`, `house-english` | House Registration, original and English translation (individuals) |
| `proof-address` | Proof of Address (individuals) |
| `bank-statement-<id>` | Bank statement (last 3 months), one or more files; required slot `bank-statement` is met by any of them (`MULTI_SLOTS`) |
| `passport-<person key>` | Passport / NRIC per **unique person**: shareholders, signers and traders with the same full name (case-insensitive) share one; key = slug of the name |
| `cbr`, `shl` | Certificate of Business Registration, Shareholder List |
| `fs-latest`, `fs-previous` | Financial statements |
| `poa-<shareholder id>` | Proof of address per shareholder |
| `abc`, `aml`, `gsc` | Anti-bribery, AML-CTPF, gold supply chain policies |
| `extra-<id>` | Additional documents |
| `req-<request id>-<file id>` | Files sent in reply to a Sales request (after submitting) |
| `lic-<licence row id>` | Licence copies (KYC › Business activity) |

## Rules
- Saves only while `status = DRAFT`; max 100 KB of data; optimistic locking on `version`.
- File references must point to `accounts/<own accountId>/<slot>/`.
- Uploads: PDF, JPG or PNG, 1 byte–20 MB, enforced by the signed form itself (S3 rejects anything else).
- **Individual accounts (`INDIVIDUAL`):**
  - Step 1 is "General Information": Personal Information (`person`) and Signatories (`signingMethod` self/notary + `notary` name).
  - Agreements: d4 KYC, d1, d2, **d6 Standard Settlement Instructions** (no template yet). No mandate or traders list, no signing-condition pickers.
  - Complete when: c1 = first + last name + passport no.; c4 = self, or notary with first + last name.
  - Uploads (all required): agreements; supporting documents Passport (`passport-<name>`), National ID Card original + English (`id-original`, `id-english`), House Registration original + English (`house-original`, `house-english`), Proof of Address (`proof-address`), Bank statement last 3 months (`bank-statement-<id>`, **one or more files**); plus `notary` when signing through a notary.
- What's required depends on the account type: `REQUIREMENTS` in `model.mjs` (`items`, `agreements`, `supporting`). Currently every type needs everything.
- **Complete** when:
  - **c1 Business Profile:** legal entity name + UEN.
  - **c4 Signatories:** at least one authorised person, all named, and at least one signing condition with a member.
  - **c5 Customer Self Administrator (company types):** at least one CSA; each needs first + last name, passport no. and email. CSAs are also listed for a passport upload (merged by name with other roles).
  - **Uploads:** every required agreement, a passport for every unique named person, and `cbr`, `fs-latest`, `fs-previous`.
  - **Declarations:** all 3.
- Submit re-checks completeness and that every required file exists in S3, sets `SUBMITTED`, generates `applicationRef`
  (`HSH-<year>-<6 digits>`), and sets the account's status to `SUBMITTED`.

## Storage
- Table `hsh-onboarding-applications`, PK `accountId`: `status`, `data`, `version`, `createdAt`, `updatedAt`, `updatedBy`, `submittedAt`, `submittedBy`, `applicationRef`.
- Bucket: `accounts/<accountId>/<slot>/<uuid>.<ext>` (customer files, versioned) and `templates/*.pdf` (blank agreement forms).

## Configuration

| env var | default | meaning |
|---|---|---|
| `TABLE_NAME` | `hsh-onboarding-applications` | |
| `ACCOUNTS_TABLE` | `hsh-onboarding-accounts` | |
| `BUCKET` | (required) | `hsh-onboarding-documents-dev-240815058625` |

## Permissions
Role `hsh-lambda-application` (`manager/iam/hsh-lambda-application.json`) plus `AWSLambdaBasicExecutionRole`.

## Build note
Unlike the other functions, this one **bundles** `@aws-sdk/s3-presigned-post` and `@aws-sdk/s3-request-presigner`
(`dependencies` in package.json), so `build.sh` runs `npm install`. The zip is about 8 MB.

## Deploy

    ./build.sh application
