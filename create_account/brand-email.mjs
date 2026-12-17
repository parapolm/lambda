/**
 * The look of every email this system sends.
 * Shared with the other functions through each one's `.shared` file — edit this copy only.
 *
 * Deliberately plain: no coloured header band, no card, no buttons. A designed email reads as
 * an image or a marketing blast; these carry sign-in codes and application decisions, so they
 * should look like a message a person typed. Styling is limited to a readable width, the brand
 * text colours, and a rule above the address footer.
 *
 * Email clients drop <style> blocks and most CSS, so everything here is inline.
 */
const NAVY = "#062A48";
const SLATE = "#465B68";
const MUTED = "#8795A0";
const LINE = "#E0E3E5";

export const escapeHtml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/**
 * One email.
 *   title       the subject line. Kept for the caller's convenience and NOT printed in the body —
 *               repeating the subject inside the message is what made these read as newsletters.
 *   intro       paragraphs, in order
 *   code        a large code to read off (sign-in code, reference code)
 *   codeLabel   small label above the code
 *   codeNote    the line under the code, usually its expiry
 *   items       a bulleted list
 *   sections    [{ heading, rows: [[label, value]] }] — sub-headed label/value blocks
 *   address     [lines] — a postal address block
 *   preLink     paragraphs printed just before the link
 *   button      { label, url } — rendered as a plain labelled link
 *   outro       paragraphs after the code and link
 *   signoff     closing lines, e.g. ["Kind regards,", "Hua Seng Heng Singapore Pte. Ltd."]
 *   footnote    small print at the end
 */
export function brandEmail({ title, intro = [], code, codeLabel, codeNote, items = [], groups = [], sections = [], address = [], preLink = [], button, outro = [], signoff = [], footnote }) {
  const P = `margin:0 0 14px;font-size:15px;line-height:1.6;color:${SLATE}`;
  const para = (list) => list.map((p) => `<p style="${P}">${p}</p>`).join("");

  const codeBlock = code
    ? `${codeLabel ? `<p style="margin:0 0 4px;font-size:15px;color:${SLATE}">${escapeHtml(codeLabel)}</p>` : ""}
       <p style="margin:0 0 6px;font-size:26px;font-weight:700;letter-spacing:3px;color:${NAVY}">${escapeHtml(code)}</p>
       ${codeNote ? `<p style="${P}">${escapeHtml(codeNote)}</p>` : ""}`
    : "";

  const addressBlock = address.length
    ? `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${NAVY}">${address.map(escapeHtml).join("<br>")}</p>`
    : "";

  const list = items.length
    ? `<ul style="margin:0 0 16px;padding-left:22px;font-size:15px;line-height:1.7;color:${SLATE}">${items
        .map((i) => `<li>${escapeHtml(i)}</li>`).join("")}</ul>`
    : "";

  // A list under headings: what is being asked for, grouped the way the portal groups it,
  // so the applicant can find each item where they will go to answer it.
  const grouped = groups
    .map((g) => `<p style="margin:16px 0 4px;font-size:15px;font-weight:700;color:${NAVY}">${escapeHtml(g.heading)}</p>
       <ul style="margin:0 0 10px;padding-left:22px;font-size:15px;line-height:1.7;color:${SLATE}">${
         g.lines.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>`)
    .join("");

  const blocks = sections
    .map((sec) => `<p style="margin:18px 0 6px;font-size:15px;font-weight:700;color:${NAVY}">${escapeHtml(sec.heading)}</p>
       <p style="margin:0 0 14px;font-size:15px;line-height:1.7;color:${SLATE}">${sec.rows
         .map(([k, v]) => `${escapeHtml(k)}: <span style="color:${NAVY};font-weight:600">${escapeHtml(v)}</span>`)
         .join("<br>")}</p>`)
    .join("");

  const cta = button?.url
    ? `<p style="${P}">${escapeHtml(button.label)}:<br><a href="${escapeHtml(button.url)}" style="color:#0053C2">${escapeHtml(button.url)}</a></p>`
    : "";

  const html = `<!doctype html>
<html><body style="margin:0;padding:24px;background:#ffffff">
  <div style="max-width:620px;font-family:Arial,Helvetica,'Segoe UI',sans-serif;color:${SLATE}">
    ${para(intro)}${codeBlock}${addressBlock}${list}${grouped}${blocks}${para(preLink)}${cta}${para(outro)}
    ${signoff.length ? `<p style="margin:18px 0 0;font-size:15px;line-height:1.6;color:${SLATE}">${signoff.map(escapeHtml).join("<br>")}</p>` : ""}
    ${footnote ? `<p style="margin:18px 0 0;font-size:13px;line-height:1.6;color:${MUTED}">${escapeHtml(footnote)}</p>` : ""}
    <p style="margin:22px 0 0;padding-top:14px;border-top:1px solid ${LINE};font-size:12px;color:${MUTED}">
      Hua Seng Heng Singapore Pte. Ltd. · 11 Keng Cheow Street, #04-10, The Riverside Piazza, Singapore 059608
    </p>
  </div>
</body></html>`;

  // A link becomes "words (url)": the plain-text reader can still reach what was linked.
  const plain = (s) => String(s)
    .replace(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/g, "$2 ($1)")
    .replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&#39;/g, "'").trim();
  const text = [
    ...intro.map(plain),
    code ? `\n${codeLabel ? `${codeLabel}\n` : ""}${code}` : "",
    codeNote ?? "",
    address.length ? `\n${address.join("\n")}` : "",
    ...items.map((i) => `- ${i}`),
    ...groups.flatMap((g) => [`\n${g.heading}`, ...g.lines.map((l) => `- ${l}`), ""]),
    ...sections.flatMap((sec) => [`\n${sec.heading}`, ...sec.rows.map(([k, v]) => `  ${k}: ${v}`)]),
    ...preLink.map(plain),
    button?.url ? `\n${button.label}: ${button.url}` : "",
    ...outro.map(plain),
    signoff.length ? `\n${signoff.join("\n")}` : "",
    footnote ? `\n${footnote}` : "",
  ].filter(Boolean).join("\n");

  return { html, text };
}
