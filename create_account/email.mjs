import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";

const ses = new SESv2Client({});

const FROM_ADDRESS = process.env.FROM_ADDRESS;
const FROM_NAME = process.env.FROM_NAME || "HSH Onboarding";
/** Optional: shown as a link in the email. */
const ONBOARDING_BASE_URL = process.env.ONBOARDING_BASE_URL;

import { brandEmail, escapeHtml } from "./brand-email.mjs";

const SUBJECT = "Your Account Opening Reference Code";

function body({ customerName, code, expiresAtIso }) {
  const validUntil = new Date(expiresAtIso).toLocaleDateString("en-GB", {
    day: "2-digit", month: "long", year: "numeric", timeZone: "Asia/Singapore",
  });
  return brandEmail({
    title: SUBJECT,
    intro: [
      `Dear ${escapeHtml(customerName)},`,
      "Thank you for your interest in opening an account with Hua Seng Heng Singapore Pte. Ltd.",
      "Please use the reference code below to access the onboarding portal and begin your application.",
    ],
    codeLabel: "Reference Code",
    code,
    button: ONBOARDING_BASE_URL ? { label: "Access the onboarding portal", url: ONBOARDING_BASE_URL } : undefined,
    outro: [
      "After entering the reference code, a one-time sign-in code will be sent to your registered email address.",
      `This reference code is valid until ${validUntil}.`,
    ],
    signoff: ["Kind regards,", "Hua Seng Heng Singapore Pte. Ltd."],
  });
}

export async function sendReferenceCodeEmail({ to, customerName, companyName, code, expiresAtIso }) {
  if (!FROM_ADDRESS) throw new Error("FROM_ADDRESS is not configured");
  const { html, text } = body({ customerName, code, expiresAtIso });

  await ses.send(
    new SendEmailCommand({
      FromEmailAddress: `${FROM_NAME} <${FROM_ADDRESS}>`,
      Destination: { ToAddresses: [to] },
      Content: {
        Simple: {
          Subject: { Data: SUBJECT, Charset: "UTF-8" },
          Body: {
            Html: { Data: html, Charset: "UTF-8" },
            Text: { Data: text, Charset: "UTF-8" },
          },
        },
      },
    })
  );
}
