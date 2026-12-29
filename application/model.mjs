/**
 * Shape and completion rules of an onboarding application (design:
 * registration/hsh-onboarding-site/design/prototype.html).
 * The website has a copy of these rules in kyc/src/app/model.ts. Keep them in sync.
 */

export const MAX_FILE_BYTES = 20_000_000;

/** Allowed upload types -> file extension. */
export const FILE_TYPES = Object.freeze({
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
});

/** Step 2 documents, in display order. `template` is the blank PDF under templates/ in the bucket. */
export const AGREEMENTS = Object.freeze([
  { k: "d4", name: "KYC Questionnaire", template: "kyc.pdf" },
  { k: "d1", name: "Metals Trading Agreement", template: "metals-trading-agreement.pdf" },
  { k: "d2", name: "Master Agreement for Sale and Purchase of Precious Metals", template: "master-agreement-precious-metals.pdf" },
  { k: "d3", name: "Signing Authority Mandate", template: "signing-authority-mandate.pdf" },
  { k: "d5", name: "Authorised Traders List", template: "authorized-traders-list.pdf" },
  { k: "d7", name: "Signing Authority", template: "signing-authority.pdf" },
  { k: "d6", name: "Standard Settlement Instructions", template: "standard-settlement-instructions.pdf" },
  { k: "d8", name: "Customer Self Administrator (CSA)", template: "customer-self-administrator.pdf" },
]);

/** Account types (same codes as create_account). */
export const ACCOUNT_TYPES = Object.freeze({
  CORPORATE: "Corporate Customer",
  INDIVIDUAL: "Individual Customer",
  BANK: "Bank",
  REFINERY: "Refinery",
  WAREHOUSE: "Warehouse",
});


export const accountTypeLabel = (t) => ACCOUNT_TYPES[t] ?? t;

export const isIndividual = (accountType) => accountType === "INDIVIDUAL";

/** Step 1 items: c1 Business Profile / Personal Information, c4 Signatories (& Signing Conditions), c5 Customer Self Administrator (companies). */
const ALL_ITEMS = ["c1", "c4", "c5"];
const ALL_AGREEMENTS = ["d4", "d1", "d2", "d3", "d5", "d6", "d8"];
/** Supporting uploads: certificate of business registration and financial statements, each with
 *  its English translation. */
const ALL_SUPPORTING = ["cbr-en", "shl-en", "fs-latest-en", "fs-previous-en", "cs-en"];

/**
 * What each account type must provide.
 * TODO(patsita): set the real differences per type. For now every type needs everything.
 */
export const REQUIREMENTS = Object.freeze({
  ...Object.fromEntries(
    Object.keys(ACCOUNT_TYPES).map((t) => [t, { items: ALL_ITEMS, agreements: ALL_AGREEMENTS, supporting: ALL_SUPPORTING }])
  ),
  // Not a company: no General Information step (personal details are asked in the questionnaire),
  // no mandate, traders list or company documents; individuals always sign personally.
  INDIVIDUAL: { items: [], agreements: ["d4", "d1", "d2", "d7", "d6"], supporting: ["id-original", "id-english", "workpass-original", "workpass-english", "proof-address", "proof-mailing", "bank-en"] },
});

/** Unknown or missing type falls back to requiring everything. */
export const requirementsFor = (accountType) =>
  REQUIREMENTS[accountType] ?? { items: ALL_ITEMS, agreements: ALL_AGREEMENTS, supporting: ALL_SUPPORTING };

/**
 * File slots (one file each):
 *   agreement-d1 … agreement-d7      signed agreements
 *   notary                           Translator / Notary Public certification (optional, any account type)
 *   id-original, id-english          National ID card, original + English translation (individual)
 *   proof-address                    Proof of residential address, last 3 months (individual)
 *   proof-mailing                    Proof of mailing address, last 3 months (individual)
 *   bank-statement-<id>              Bank statement last 3 months, original, one or more files (individual; see MULTI_SLOTS)
 *   bank-en-<id>                     Bank statement, English translation (one or more files). Deliberately not
 *                                    "bank-statement-english-<id>": that prefix would count as a bank-statement file.
 *   passport-<person key>            one per unique person (see people())
 *   cbr, shl (+ -en)                 certificate of business registration, shareholder list, each with
 *                                    its English translation
 *   fs-latest, fs-previous (+ -en)   financial statements, each with its English translation
 *   idc-<person key>                 identity card of someone who gave an identification
 *                                    number, original copy; idcen-<key> its translation
 *   cs-en                            company structure, English version
 *   poa-<shareholder|ubo id>         proof of address per shareholder and beneficial owner,
 *                                    original copy; poa-company is the company's own
 *   poaen-<shareholder id>           the same, English translation ("poa-<id>-en" would overflow
 *                                    the 36-character id in SLOT_RE)
 *   abc, aml, gsc                    anti-bribery policy, the AML-CFT conformity programme,
 *                                    gold supply chain policy
 *   extra-<id>                       additional documents
 *   lic-<licence row id>             licence copies (KYC business activity)
 *   import-licence, export-licence   import / export licences, when the KYC says one is
 *                                    legally required
 *   req-<request id>-<file id>       files the customer sends in reply to a Sales request (after submitting)
 */
const SLOT_RE = /^(agreement-d[1-8]|notary|id-original|id-english|workpass-original|workpass-english|house-original|house-english|proof-address|proof-address-english|proof-mailing|proof-mailing-english|bank-statement-[a-z0-9-]{6,36}|bank-en-[a-z0-9-]{6,36}|passport-[a-z0-9-]{1,80}|idc-[a-z0-9-]{1,80}|idcen-[a-z0-9-]{1,80}|cbr|cbr-en|shl|shl-en|cs-en|fs-latest|fs-latest-en|fs-previous|fs-previous-en|poa-[a-z0-9-]{6,36}|poaen-[a-z0-9-]{6,36}|abc|aml|gsc|w8w9|i407|import-licence|export-licence|group-chart|extra-[a-z0-9-]{6,36}|lic-[a-z0-9-]{6,36}|req-[a-z0-9-]{6,36}-[a-z0-9-]{6,36})$/;
export const isValidSlot = (slot) => SLOT_RE.test(slot);

/** Documents that accept several files: required slot "x" is satisfied by any uploaded "x-<id>". */
export const MULTI_SLOTS = Object.freeze(["bank-statement", "bank-en"]);
const isMulti = (slot) => MULTI_SLOTS.includes(slot);

/** File slots (actual uploads) that satisfy a required slot. */
export const filesFor = (files, slot) =>
  isMulti(slot) ? Object.keys(files ?? {}).filter((k) => k.startsWith(`${slot}-`)) : files?.[slot] ? [slot] : [];

export function emptyData() {
  return {
    company: {
      legalName: "", uen: "", incorporationDate: "", registeredAddress: "",
      contactFirst: "", contactMiddle: "", contactLast: "", contactDesignation: "",
      contactEmail: "", contactPhoneCc: "", contactPhone: "", contactMobileCc: "", contactMobile: "",
    },
    person: {                // individual accounts
      title: "", first: "", middle: "", last: "", passportNo: "", passportExpiry: "", nationality: "",
      residenceCountry: "", maritalStatus: "", dob: "", homeAddress: "",
      mailingSameAsHome: true, mailingAddress: "", mobileCc: "", mobile: "", email: "",
    },
    ssi: {                   // Standard Settlement Instructions (agreement d6)
      bankName: "", bankAddress: "", intermediaryBank: "", accountName: "",
      payeeAddress: "", accountNo: "", swift: "", iban: "", currency: "USD",
    },
    shareholders: [],        // [{ id, first, middle, last, pct, birthCountry, nationality, passportNo, passportExpiry, idNo, idExpiry, phoneCc, phone, mobileCc, mobile, email }]
    signers: [],             // [{ id, title, first, middle, last, passportNo, passportExpiry, role, email, phoneCc, phone, telCc, tel }]
    signingConditions: [],   // [{ id, type: "Individual" | "Group", members: [signer id] }]
    signingRemark: "",
    csas: [],                // Customer Self Administrators: [{ id, first, middle, last, birthCountry, nationality, passportNo, passportExpiry, phoneCc, phone, mobileCc, mobile, email }]
    traders: [],             // [{ id, first, middle, last, role, email, phoneCc, phone, mobileCc, mobile }]
    agreementConditions: {}, // { d1: [condition id], … }
    kyc: {},                 // KYC answers by question key (kyc/src/app/kyc.ts)
    kycGroups: {},           // { lic|ubo|dir|mgt|tax: [{ id, … }] }
    extraDocs: [],           // [{ id, name }]
    declarations: { accurate: false, signed: false, terms: false },
    files: {},               // slot -> { key, name, size, contentType, uploadedAt }
  };
}

const filled = (v) => typeof v === "string" && v.trim() !== "";
/** The address parts as one line: "21 Cecil Street, Singapore, Singapore 049705". */
export const addressLine = (p = {}, base = "") => {
  const at = (k) => String(p[base ? `${base}${k[0].toUpperCase()}${k.slice(1)}` : k] ?? "").trim();
  const place = [at("country"), at("postalCode")].filter(Boolean).join(" ");
  return [at("address"), at("city"), at("state"), place].filter(Boolean).join(", ");
};

export const fullName = (p) => [p?.first, p?.middle, p?.last].map((s) => (s ?? "").trim()).filter(Boolean).join(" ");
const slug = (s) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);

/**
 * Unique people across shareholders, authorised persons and traders, matched by full name
 * (case-insensitive). Each needs one passport upload in slot `passport-<key>`.
 * Unnamed entries can't upload until they have a name.
 */
export function people(data, accountType) {
  const map = new Map();
  if (isIndividual(accountType)) {
    const name = fullName(data?.person);
    return name ? [{ key: slug(name) || "person", name, roles: ["Applicant"] }] : [];
  }
  const add = (list, role) =>
    (list ?? []).forEach((p) => {
      const name = fullName(p);
      if (!name) return;
      const key = slug(name) || "person";
      if (!map.has(key)) map.set(key, { key, name, roles: [], hasPassport: false, hasId: false });
      const entry = map.get(key);
      if (!entry.roles.includes(role)) entry.roles.push(role);
      // One person can appear as shareholder and director; a passport number on any of those
      // records is the same passport, so the document is asked for once.
      if (filled(p?.passportNo)) entry.hasPassport = true;
      // The same for an identity card: whoever gave a number holds the document.
      if (filled(p?.idNo)) entry.hasId = true;
    });
  add(data?.shareholders, "Shareholder");
  // Named in the questionnaire rather than the General Information step, but asked for the
  // same identity documents: a beneficial owner or director is a person on this application.
  add(data?.kycGroups?.ubo, "Beneficial Owner");
  add(data?.kycGroups?.dir, "Director");
  add(data?.signers, "Authorised Person");
  add(data?.traders, "Authorised Trader");
  add(data?.csas, "Customer Self Administrator");
  return [...map.values()];
}

/**
 * Documents the answers themselves ask for, rather than the account type.
 *
 * A licence named in the questionnaire needs its copy; a licence the company says it is
 * legally required to hold needs that one; declared subsidiaries need the group chart. Every
 * shareholder listed is one holding more than 10%, so each needs proof of address.
 */
function answerSlots(d, accountType) {
  if (isIndividual(accountType)) return [];
  const k = d.kyc ?? {};
  return [
    ...(d.kycGroups?.lic ?? []).filter((l) => (l.name ?? "").trim()).map((l) => `lic-${l.id}`),
    ...(k.importLicenceRequired === "Yes" ? ["import-licence"] : []),
    ...(k.exportLicenceRequired === "Yes" ? ["export-licence"] : []),
    ...(k.hasSubsidiaries === "Yes" ? ["group-chart"] : []),
    // Every shareholder listed holds more than 10%, as does every beneficial owner, and the
    // company's own registered address is proved the same way.
    ...(d.shareholders ?? []).flatMap((p) => [`poa-${p.id}`, `poaen-${p.id}`]),
    ...(d.kycGroups?.ubo ?? []).filter((p) => filled(fullName(p))).flatMap((p) => [`poa-${p.id}`, `poaen-${p.id}`]),
    "poa-company", "poaen-company",
  ];
}

/**
 * Identity documents follow what the applicant told us they hold: someone who gave a passport
 * number is asked for the passport, someone who gave an NRIC is asked for the ID card. Asking
 * for both would stop anyone who has only one of them from submitting.
 */
function identitySlots(d, accountType) {
  if (isIndividual(accountType)) {
    const k = d.kyc ?? {};
    const applicant = people(d, accountType)[0];
    return [
      // The passport is asked for either way; the ID card only of someone who gave an NRIC.
      ...(applicant ? [`passport-${applicant.key}`] : []),
      ...(filled(k.idNo) ? ["id-original", "id-english"] : []),
      ...(filled(k.workPassNo) ? ["workpass-original", "workpass-english"] : []),
    ];
  }
  // Everyone named on the application is asked for the identity document they said they hold:
  // the passport of whoever gave a passport number, the identity card of whoever gave an
  // identification number, and both of someone who gave both. Asking for both regardless would
  // stop anyone holding only one, so the passport stands as the default when neither is given.
  return people(d, accountType).flatMap((p) => [
    ...(p.hasPassport || !p.hasId ? [`passport-${p.key}`] : []),
    ...(p.hasId ? [`idc-${p.key}`, `idcen-${p.key}`] : []),
  ]);
}

/**
 * The English version of a document that also has an original: uploading one says the
 * original was not in English, and a translation is only worth what the translator says it
 * is. The documents we ask for in English alone are left out — that copy may well be the
 * original, and nothing has been translated.
 */
const TRANSLATIONS = ["id-english", "proof-address-english", "proof-mailing-english", "workpass-english", "house-english"];
const needsCertifying = (slot) => TRANSLATIONS.includes(slot) || slot.startsWith("poaen-") || slot.startsWith("idcen-");

/** File slots that must be uploaded before submitting. */
export function requiredSlots(data, accountType) {
  const req = requirementsFor(accountType);
  const d = data ?? emptyData();
  // A mailing address that repeats the residential one needs no second proof.
  const mailingDiffers = (d.kyc ?? {}).mailingSameAsResidential === "No";
  return [
    ...req.agreements.map((k) => `agreement-${k}`),
    ...identitySlots(d, accountType),
    ...req.supporting.filter((slot) => {
      if (slot === "id-original" || slot === "id-english") return false;  // identitySlots decides
      if (slot === "workpass-original" || slot === "workpass-english") return false;  // and the same for the work pass
      if (slot === "proof-mailing" || slot === "proof-mailing-english") return mailingDiffers;
      return true;
    }),
    ...answerSlots(d, accountType),
    ...(isIndividual(accountType) ? kycSlots(d, accountType) : policySlots(d)),
    ...(Object.keys(d.files ?? {}).some(needsCertifying) ? ["notary"] : []),
  ];
}

/** Which required parts are complete, and what is still missing. */
export function completion(data, accountType) {
  const req = requirementsFor(accountType);
  const d = data ?? emptyData();
  const files = d.files ?? {};
  const c = d.company ?? {};
  const signers = d.signers ?? [];

  const p = d.person ?? {};
  const all = isIndividual(accountType)
    ? { c1: filled(p.first) && filled(p.last) && filled(p.passportNo) }
    : {
        c1: filled(c.legalName) && filled(c.uen),
        c4: signers.length > 0 && signers.every((s) => filled(fullName(s)))
          && (d.signingConditions ?? []).some((r) => (r.members ?? []).some((id) => signers.some((s) => s.id === id))),
        c5: (d.csas ?? []).length > 0 && d.csas.every((a) => filled(a.first) && filled(a.last) && filled(a.passportNo) && filled(a.email)),
      };
  const items = Object.fromEntries(req.items.map((k) => [k, all[k]]));
  const agreements = Object.fromEntries(req.agreements.map((k) => [k, Boolean(files[`agreement-${k}`])]));
  const uploads = Object.fromEntries(requiredSlots(d, accountType).map((slot) => [slot, filesFor(files, slot).length > 0]));
  const declarations = Boolean(d.declarations?.accurate && d.declarations?.signed && d.declarations?.terms);

  const missing = [
    ...Object.entries(items).filter(([, ok]) => !ok).map(([k]) => k),
    ...Object.entries(uploads).filter(([, ok]) => !ok).map(([k]) => k),
    ...(declarations ? [] : ["declarations"]),
  ];
  return { items, agreements, uploads, declarations, missing, complete: missing.length === 0 };
}

/**
 * Supporting documents that come from the KYC questionnaire (company types). Each is asked for in
 * the questionnaire, so it is listed and required only once its question is answered "Yes"
 * ("" = no question yet, always listed but never required).
 */
const POLICIES = [
  // Asked for when the company says it has an anti-bribery and corruption policy.
  ["abc", "Anti-Bribery and Corruption Policy", "antiBriberyPolicy"],
  ["aml", "Copy of The Conformity Programme", "amlProgramme"],
  // No KYC question for this one: always listed, always optional (decided 2026-09-23).
  ["gsc", "Gold Supply Chain Policy", ""],
];

/**
 * Supporting documents an individual's KYC answers ask for. A US person has to back the
 * declaration up with the IRS form, so the upload only appears once that answer is given.
 */
const US_DOCS = {
  "I am a US person / tax resident / green card holder": ["w8w9", "Form W-8 or W-9"],
  "I confirm that I am no longer a US person": ["i407", "Form I-407 or Certificate of Loss of Nationality"],
};
export const kycSlots = (data, accountType) => {
  if (!isIndividual(accountType)) return [];
  const d = US_DOCS[data?.kyc?.usStatus];
  return d ? [d[0]] : [];
};
/** Name of the US tax document asked for, or null when the answer asks for none. */
export const kycSlotName = (data) => US_DOCS[data?.kyc?.usStatus]?.[1] ?? null;

/** Policy uploads the KYC answers ask for. */
const policySlots = (data) => POLICIES.filter(([, , q]) => q && data?.kyc?.[q] === "Yes").map(([id]) => id);
// Banded the way the company list is: the band says what the document is, the row says
// which copy or which address, so an individual file reads the same as a company one.
const INDIVIDUAL_SUPPORTING = [
  ["id-original", "Original Copy", "National ID Card (NRIC)"],
  ["id-english", "English Translated Version", "National ID Card (NRIC)"],
  ["workpass-original", "Original Copy", "Work Pass Document"],
  ["workpass-english", "English Translated Version", "Work Pass Document"],
  ["proof-address", "Original Copy", "Proof of Residential Address (E.g. Utility Bill, Government-issued Letter - Latest 3 Months)"],
  ["proof-address-english", "English Translated Version", "Proof of Residential Address (E.g. Utility Bill, Government-issued Letter - Latest 3 Months)"],
  ["proof-mailing", "Original Copy", "Proof of Mailing Address (E.g. Utility Bill, Government-issued Letter - Latest 3 Months)"],
  ["proof-mailing-english", "English Translated Version", "Proof of Mailing Address (E.g. Utility Bill, Government-issued Letter - Latest 3 Months)"],
];

/**
 * The application's documents grouped as on the customer's Submission page, with the files uploaded
 * for each. Used by the admin console. doc = { id, name, sub?, required, files: [{ slot, key, name, size, uploadedAt }] }.
 */
export function documentGroups(data, accountType) {
  const d = data ?? emptyData();
  const files = d.files ?? {};
  const req = requirementsFor(accountType);
  const need = new Set(requiredSlots(d, accountType));
  const doc = (id, name, extra = {}) => ({
    id, name, required: need.has(id), ...extra,
    files: filesFor(files, id).map((slot) => ({ slot, ...files[slot] })),
  });

  const agreements = {
    group: "Signed Agreements and Forms",
    docs: AGREEMENTS.filter((a) => req.agreements.includes(a.k)).map((a) => doc(`agreement-${a.k}`, a.name)),
  };

  if (isIndividual(accountType)) {
    const applicant = people(d, accountType)[0];
    return [agreements, {
      group: "Supporting Documents",
      docs: [
        applicant
          ? doc(`passport-${applicant.key}`, "Passport", { sub: applicant.name })
          : { id: "passport", name: "Passport", required: true, files: [] },
        // Nothing is listed against a document the applicant never said they held.
        ...INDIVIDUAL_SUPPORTING
          .filter(([id]) => !id.startsWith("id-") || filled((d.kyc ?? {}).idNo))
          // A mailing address that repeats the residential one is not a document to collect.
          .filter(([id]) => !id.startsWith("proof-mailing") || (d.kyc ?? {}).mailingSameAsResidential === "No")
          .map(([id, name, band]) => doc(id, name, band ? { band } : {})),
        ...kycSlots(d, accountType).map((id) => doc(id, kycSlotName(d))),
        doc("bank-en", "Bank Statement (Last 3 Months) — English Version"),
        ...(d.extraDocs ?? []).map((e) => doc(`extra-${e.id}`, e.name)),
        // Last of all: it certifies the translations above it, so it reads after them.
        doc("notary", "Translator / Notary Public Certification"),
      ],
    }];
  }

  return [
    agreements,
    {
      group: "Supporting Documents",
      docs: [
        // Identity leads the supporting documents, as it does on the customer's Submission
        // page, and folds into its own band there: the person is the document's name, their
        // roles say why they are listed, and the band says what the document is.
        ...people(d, accountType).flatMap((p) => [
          ...(p.hasPassport || !p.hasId
            ? [doc(`passport-${p.key}`, p.name, { sub: p.roles.join(", "), band: "Passports" })] : []),
          // Whoever gave an identification number is asked for that card instead, banded the
          // way the rest of the company file is: the band is the document, the row the copy.
          ...(p.hasId ? [
            doc(`idc-${p.key}`, `${p.name} — Original Copy`, { sub: p.roles.join(", "), band: "National ID Card (NRIC)" }),
            doc(`idcen-${p.key}`, `${p.name} — English Translated Version`, { band: "National ID Card (NRIC)" }),
          ] : []),
        ]),
        // The rest of the company file bands the same way: the band names the document,
        // the row says which copy it is, so the original and its translation read as one
        // thing to collect rather than two unrelated lines.
        doc("cbr-en", "Certificate of Business Registration — English Version"),
        doc("shl-en", "Shareholder List — English Version"),
        doc("fs-latest-en", "Latest Year", { band: "Financial Statements — English Version" }),
        doc("fs-previous-en", "Previous Year", { band: "Financial Statements — English Version" }),
        doc("cs-en", "Company Structure — English Version"),
        // The company's own address leads its proof-of-address band, then the people whose
        // holding has to be proved: every shareholder listed, and every beneficial owner.
        doc("poa-company", "Company — Original Copy", { band: "Proof of Address" }),
        doc("poaen-company", "Company — English Translated Version", { band: "Proof of Address" }),
        ...[
          ...(d.shareholders ?? []).map((p, i) => [p, fullName(p) || `Shareholder ${i + 1}`]),
          ...(d.kycGroups?.ubo ?? []).filter((p) => filled(fullName(p))).map((p) => [p, fullName(p)]),
        ].flatMap(([p, who]) => [
          doc(`poa-${p.id}`, `${who} — Original Copy`, { band: "Proof of Address" }),
          doc(`poaen-${p.id}`, `${who} — English Translated Version`, { band: "Proof of Address" }),
        ]),
        ...POLICIES.filter(([id, , q]) => !q || d.kyc?.[q] === "Yes" || files[id]).map(([id, name]) => doc(id, name)),
        ...(d.kycGroups?.lic ?? []).map((l, i) => doc(`lic-${l.id}`, `Licence — ${l.name || `Licence ${i + 1}`}`)),
        // Asked for only when the company says it is legally required to hold one.
        ...(d.kyc?.importLicenceRequired === "Yes" ? [doc("import-licence", "Import Licence")] : []),
        ...(d.kyc?.exportLicenceRequired === "Yes" ? [doc("export-licence", "Export Licence")] : []),
        // Asked for only when the company says it has subsidiaries.
        ...(d.kyc?.hasSubsidiaries === "Yes" ? [doc("group-chart", "Group Organisational Chart")] : []),
        ...(d.extraDocs ?? []).map((e) => doc(`extra-${e.id}`, e.name)),
        // Last of all: it certifies the translations above it, so it reads after them.
        doc("notary", "Translator / Notary Public Certification"),
      ],
    },
  ];
}
