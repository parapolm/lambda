/** Confirms to the applicant that we have their application. Sent from the submit handler. */
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { brandEmail } from "./brand-email.mjs";

const ses = new SESv2Client({});
const FROM_ADDRESS = process.env.FROM_ADDRESS;
const FROM_NAME = process.env.FROM_NAME || "HSH Onboarding";

const SUBJECT = "Your Application Has Been Submitted";

export async function emailSubmitted(account) {
  if (!FROM_ADDRESS || !account?.email) return;
  const { html, text } = brandEmail({
    title: SUBJECT,
    intro: [
      `Dear ${account.customerName || "customer"},`,
      "Thank you for submitting your account opening application.",
      "Your application has been received and is currently under review. We will contact you if any additional information is required.",
    ],
    signoff: ["Kind regards,", "Hua Seng Heng Singapore Pte. Ltd."],
  });
  await ses.send(new SendEmailCommand({
    FromEmailAddress: `${FROM_NAME} <${FROM_ADDRESS}>`,
    Destination: { ToAddresses: [account.email] },
    Content: { Simple: {
      Subject: { Data: SUBJECT, Charset: "UTF-8" },
      Body: { Html: { Data: html, Charset: "UTF-8" }, Text: { Data: text, Charset: "UTF-8" } },
    } },
  }));
}
