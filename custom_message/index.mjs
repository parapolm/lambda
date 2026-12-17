/**
 * Cognito CustomMessage trigger for the hsh-onboarding pool.
 *
 * Without it Cognito sends its own wording ("Your authentication code is 123456"). This replaces
 * the message with the branded one, so the sign-in code email matches the onboarding site.
 *
 * Cognito substitutes the code wherever `{####}` appears; we insert it ourselves and keep the
 * placeholder out of the markup. A message we do not recognise is left untouched, so a future
 * Cognito flow still sends something sensible rather than nothing.
 */
import { brandEmail } from "./brand-email.mjs";

const SITE_URL = process.env.ONBOARDING_BASE_URL || "";
// What the customer is told has to match what Cognito actually enforces. Two limits apply and
// the shorter wins: the app client's AuthSessionValidity (hsh-onboarding-web: 5 minutes) and the
// EMAIL_OTP code itself (15 minutes, fixed by Cognito). So the session is the real limit — keep
// CODE_MINUTES equal to AuthSessionValidity if that setting ever changes.
const CODE_MINUTES = Number(process.env.CODE_MINUTES || 5);

/** The email for each kind of message Cognito asks us to write. */
function message(triggerSource, code) {
  const expiry = `Valid for ${CODE_MINUTES} minutes.`;
  const security = "If you did not request this code, you can ignore this email. Someone may have mistyped their reference code — your account stays protected.";

  switch (triggerSource) {
    // Passwordless sign-in and email MFA: the one the customer sees on every visit.
    case "CustomMessage_Authentication":
    case "CustomMessage_VerifyUserAttribute":
      return {
        subject: "Hua Seng Heng Sign-In Code",
        ...brandEmail({
          title: "Hua Seng Heng Sign-In Code",
          intro: ["Your one-time sign-in code is"],
          code,
          codeNote: expiry,
          footnote: security,
        }),
      };

    case "CustomMessage_ResendCode":
    case "CustomMessage_SignUp":
      return {
        subject: "Hua Seng Heng Sign-In Code",
        ...brandEmail({
          title: "Hua Seng Heng Sign-In Code",
          intro: ["Your one-time sign-in code is"],
          code,
          codeNote: expiry,
          footnote: security,
        }),
      };

    case "CustomMessage_ForgotPassword":
      return {
        subject: "Your Hua Seng Heng verification code",
        ...brandEmail({
          title: "Your verification code",
          intro: ["Use this code to confirm it is you."],
          code,
          codeNote: expiry,
          footnote: security,
        }),
      };

    // CustomMessage_AdminCreateUser is deliberately not handled: Cognito rejects that message
    // unless it carries both {####} and {username}. create_account passes MessageAction SUPPRESS,
    // so it never fires — and if it ever did, Cognito's own wording is better than a rejection.

    default:
      return null;
  }
}

export const handler = async (event) => {
  // Cognito passes the placeholder it will substitute the real code into ("{####}").
  const code = event.request?.codeParameter ?? "{####}";
  const written = message(event.triggerSource, code);
  console.log(JSON.stringify({ msg: "custom message", triggerSource: event.triggerSource, handled: Boolean(written) }));
  if (!written) return event;

  event.response.emailSubject = written.subject;
  // Cognito replaces {####} with the real code, so the markup carries the placeholder.
  event.response.emailMessage = written.html;
  return event;
};
