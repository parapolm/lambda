import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";

/** Emails to the applicant for Sales decisions (request info, approve, reject). */
const ses = new SESv2Client({});
const FROM_ADDRESS = process.env.FROM_ADDRESS;
const FROM_NAME = process.env.FROM_NAME || "HSH Onboarding";
const ONBOARDING_BASE_URL = process.env.ONBOARDING_BASE_URL;
/** Where customers post the original signed documents (one line per `|`). */
const ORIGINAL_DOCS_ADDRESS = (process.env.ORIGINAL_DOCS_ADDRESS || "")
  .split("|").map((l) => l.trim()).filter(Boolean);
/** Platform URLs and passwords are typed in by IT when access is released — no defaults. */
const TRADER_PLATFORM_URL = process.env.TRADER_PLATFORM_URL || "";
const BACKOFFICE_URL = process.env.BACKOFFICE_URL || "";
/** Where customers send renewed documents. */
const RENEWAL_EMAIL = process.env.RENEWAL_EMAIL || FROM_ADDRESS || "";

import { brandEmail, escapeHtml } from "./brand-email.mjs";

/** Every Sales email shares the branded layout; only the words differ. */
function layout(title, paragraphs, items = [], extra = {}) {
  return brandEmail({ title, intro: paragraphs, items, ...extra });
}

const HELP = "Should you have any questions or require assistance, please do not hesitate to contact us.";
const SIGNOFF = ["Kind regards,", "Hua Seng Heng Singapore Pte. Ltd."];

async function send(to, subject, { html, text }) {
  if (!FROM_ADDRESS) throw new Error("FROM_ADDRESS is not configured");
  await ses.send(new SendEmailCommand({
    FromEmailAddress: `${FROM_NAME} <${FROM_ADDRESS}>`,
    Destination: { ToAddresses: [to] },
    Content: { Simple: {
      Subject: { Data: subject, Charset: "UTF-8" },
      Body: { Html: { Data: html, Charset: "UTF-8" }, Text: { Data: text, Charset: "UTF-8" } },
    } },
  }));
}

const greeting = (account) => `Dear ${account.customerName || "customer"},`;

/**
 * `groups` is what is being asked for, under the heading each item sits under in the portal
 * — "Signed Agreements and Forms", "Request additional documents" — so the applicant can
 * find every line where they will go to answer it.
 */
export const emailInfoRequest = (account, groups) =>
  send(account.email, "Additional Information Required for Your Application",
    layout("Additional Information Required for Your Application", [
      greeting(account),
      "Thank you for submitting your application.",
      "To continue our review, we require the following additional information and/or supporting documents:",
    ], [], {
      groups,
      // The link is the words themselves rather than a line of its own: one instruction,
      // one place to click.
      preLink: [ONBOARDING_BASE_URL
        ? `Please log in to the <a href="${ONBOARDING_BASE_URL}" style="color:#0053C2">onboarding portal</a> and submit the requested information at your earliest convenience.`
        : "Please log in to the onboarding portal and submit the requested information at your earliest convenience."],
      outro: [HELP],
      signoff: SIGNOFF,
    }));

export const emailApproved = (account) =>
  send(account.email, "Your Application Has Been Approved",
    layout("Your Application Has Been Approved", [
      greeting(account),
      "We are pleased to inform you that your account opening application has been approved.",
      "As part of the account opening process, please send the original signed documents to the following address:",
    ], [], {
      address: ORIGINAL_DOCS_ADDRESS,
      outro: ["Your trading platform access details will be shared with you shortly.", HELP],
      signoff: SIGNOFF,
    }));

export const emailRejected = (account, reason) =>
  send(account.email, "Application Status Update",
    layout("Application Status Update", [
      greeting(account),
      "Thank you for your interest in opening an account with Hua Seng Heng Singapore Pte. Ltd.",
      "After careful consideration, we regret to inform you that we are unable to proceed with your account opening application at this time.",
      `Reason:<br>${escapeHtml(reason)}`,
    ], [], {
      outro: ["We appreciate your understanding.", "Should you have any questions or require further clarification, please do not hesitate to contact us."],
      signoff: SIGNOFF,
    }));

/**
 * Platform access. `credentials` carries whatever IT has supplied for each platform;
 * rows with no value are left out rather than printed blank.
 */
export const emailAccessReleased = (account, logins, credentials = {}) => {
  const row = (label, value) => (value ? [[label, value]] : []);
  const trader = [
    ...row("Platform URL", credentials.traderUrl || TRADER_PLATFORM_URL),
    ...logins.flatMap((l) => row(logins.length > 1 ? `Username — ${l.name}` : "Username", l.username)),
    ...row("Temporary Password", credentials.traderPassword),
  ];
  const back = [
    ...row("Platform URL", credentials.backOfficeUrl || BACKOFFICE_URL),
    ...row("Username", credentials.backOfficeUsername),
    ...row("Password", credentials.backOfficePassword),
  ];
  const sections = [
    ...(trader.length ? [{ heading: "HSH Edge Trader (Trading Platform)", rows: trader }] : []),
    ...(back.length ? [{ heading: "Back Office Platform (Account Administration Portal)", rows: back }] : []),
  ];
  return send(account.email, "Your Trading Platform Access Is Ready",
    layout("Your Trading Platform Access Is Ready", [
      greeting(account),
      "We are pleased to inform you that your trading platform access is now ready.",
      "Please find your login details below.",
    ], [], {
      sections,
      outro: [
        "For security purposes, you will be prompted to change your password upon first login.",
        "Your trading account will be activated upon receipt of the required initial margin deposit.",
        HELP,
      ],
      signoff: SIGNOFF,
    }));
};

export const emailRenewalRequest = (account, documentNames) =>
  send(account.email, "Document Update Required",
    layout("Document Update Required", [
      greeting(account),
      "To keep your account information up to date, we kindly request that you provide the following document(s):",
    ], [].concat(documentNames), {
      outro: [
        `Please submit the updated document(s) to <strong>${escapeHtml(RENEWAL_EMAIL)}</strong> at your earliest convenience.`,
        HELP,
      ],
      signoff: SIGNOFF,
    }));

/**
 * Internal: everything IT needs to create the customer's account outside this system.
 * `summary` = { title, sections: [{ heading, rows: [[label, value]] }] }
 */
export async function emailAccountSetup(to, summary) {
  const table = (rows) => `<table style="width:100%;border-collapse:collapse;font-size:14px;margin:0 0 18px">${rows
    .map(([k, v]) => `<tr><td style="padding:6px 10px 6px 0;color:#465B68;vertical-align:top;width:40%;border-bottom:1px solid #E0E3E5">${escapeHtml(k)}</td><td style="padding:6px 0;border-bottom:1px solid #E0E3E5;color:#062A48">${escapeHtml(v || "—")}</td></tr>`)
    .join("")}</table>`;
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#EBEDEE;font-family:Arial,Helvetica,'Segoe UI',sans-serif;color:#062A48">
  <div style="max-width:680px;margin:0 auto;background:#fff;border:1px solid #E0E3E5;border-radius:16px;overflow:hidden">
    <div style="background:#062A48;padding:18px 32px">
      <div style="font-size:17px;font-weight:700;letter-spacing:1.5px;color:#fff">HUA SENG HENG</div>
      <div style="font-size:10.5px;letter-spacing:2.4px;color:#A8C7E2;margin-top:3px">SINGAPORE PTE. LTD.</div></div>
    <div style="padding:28px 32px">
    <h1 style="margin:0 0 6px;font-size:20px;color:#062A48">${escapeHtml(summary.title)}</h1>
    <p style="margin:0 0 22px;font-size:14px;color:#465B68">Risk has confirmed the configuration. Please create the account and user logins on the trading platform, then let Sales know.</p>
    ${summary.sections.map((sec) => `<h2 style="font-size:15px;margin:0 0 6px">${escapeHtml(sec.heading)}</h2>${table(sec.rows)}`).join("")}
    <p style="margin:0;font-size:12px;color:#8795A0">Internal — contains customer personal data. Don't forward outside Hua Seng Heng.</p>
    </div></div></body></html>`;
  const text = [summary.title, "", ...summary.sections.flatMap((sec) => [sec.heading, ...sec.rows.map(([k, v]) => `  ${k}: ${v || "—"}`), ""])].join("\n");
  await ses.send(new SendEmailCommand({
    FromEmailAddress: `${FROM_NAME} <${FROM_ADDRESS}>`,
    Destination: { ToAddresses: to },
    Content: { Simple: { Subject: { Data: summary.title, Charset: "UTF-8" }, Body: { Html: { Data: html, Charset: "UTF-8" }, Text: { Data: text, Charset: "UTF-8" } } } },
  }));
}
