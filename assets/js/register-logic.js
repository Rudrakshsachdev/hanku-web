/* Free registration — pure logic. No DOM access, so `node --test` can load it.
 *
 * Spec: self_learning_backend .scratch/kyc-registration/design/
 * 01-registration-spec.md, extended by 02-already-registered-spec.md and
 * 03-join-link-fallback-spec.md. The field names, rules and messages below are the spec 01 §5.1 contract, shared
 * with the backend: change them only together. register.js does the DOM wiring.
 */

import isEmail from "./vendor/validator-13.15.35/isEmail.js";

export const MESSAGES = {
  full_name: "Enter your full name.",
  // Site wording since HAN-458, where the country code has its own select.
  contact_number: "Enter your phone number, for example 98765 43210.",
  university_name: "Enter your university.",
  // Site-only: the backend never sees a missing answer from the site (spec 06 §6.2).
  has_university_email: "Choose yes or no.",
  university_email: "Enter your university email address.",
  degree_program: "Enter your degree program.",
  // Site-only: the typed text is sent as degree_program (HAN-579).
  degree_program_other: "Enter your degree program.",
  // Site-only, like has_university_email: the backend only ever gets a boolean.
  graduated: "Choose yes or no.",
  academic_year: "Choose your year.",
  semester: "Choose a semester that matches your year.",
  course_key: "Choose a course.",
  terms_version: "Please reload the page and try again.",
  terms_accepted: "Accept the Terms & Conditions to continue.",
};

// Site-only (HAN-578): university_name was typed but is not on the list.
export const UNIVERSITY_NOT_LISTED = "Choose your university from the list.";

export const GENERIC_ERROR = "Something went wrong. Please try again.";
export const EXPIRED_MESSAGE = "Your Google sign-in has expired. Please sign in again.";
export const GSI_LOAD_ERROR =
  "Google sign-in could not load. Turn off content blockers for this page, or try another browser.";

// Token certificates (10 s), the class check (10 s) and the invitation (30 s)
// make about 50 s, inside nginx's 60 s (spec 03 §4.3).
export const REQUEST_TIMEOUT_MS = 55000;
// Token certificates (10 s) and the class check (10 s), plus margin. Past this
// the student just gets the form (spec 03 §5.4).
export const LOOKUP_TIMEOUT_MS = 25000;
// Send the student back to sign-in when the token has less than this left (§7.2).
export const EXPIRY_MARGIN_S = 60;
// The visitor's country, for the phone country code (HAN-458): nginx answers
// from its GeoIP database. Past the timeout the default country stays.
export const GEO_URL = "/geo/country";
export const GEO_TIMEOUT_MS = 5000;

// International (E.164) form: a "+", then 8–15 digits including the country code.
const PHONE = /^\+[0-9]{8,15}$/;
const TERMS_VERSION = /^v[0-9]+$/;
const INTEGER = /^[0-9]+$/;
// The Degree program option that asks for the program as text (HAN-579).
export const DEGREE_OTHER = "Other";

/* Length in characters (code points), as the backend's Python len() counts. */
function charLength(value) {
  return [...value].length;
}

function isText(value) {
  const length = charLength(value.trim());
  return length >= 2 && length <= 500;
}

function toInteger(value) {
  const text = String(value ?? "").trim();
  return INTEGER.test(text) ? Number(text) : null;
}

/* Strip spaces, dashes, dots and parentheses (§5.1), so "+1 (610) 555-0123"
 * becomes "+16105550123". The "+" and the country code are kept: they are
 * required. */
export function normalisePhone(value) {
  return String(value ?? "").replace(/[\s\-.()]/g, "");
}

/* The number to send, from the country code select and the number field
 * (HAN-458). `dialCode` is the selected "+91", `trunk` that country's trunk
 * prefix ("0" in India, "" where there is none) and `number` what was typed.
 *
 * A number typed with "+" or "00" in front is already international and is
 * used as it is, whatever the select says. Otherwise the trunk prefix is
 * dropped, once, and the dial code goes in front: India, "098765 43210" →
 * "+919876543210". An empty number stays empty, so it fails as missing. */
export function combinePhone(dialCode, trunk, number) {
  const digits = normalisePhone(number);
  if (digits === "" || digits.startsWith("+")) return digits;
  if (digits.startsWith("00")) return `+${digits.slice(2)}`;
  const prefix = String(trunk ?? "");
  const local = prefix && digits.startsWith(prefix) ? digits.slice(prefix.length) : digits;
  return `${String(dialCode ?? "")}${local}`;
}

/* The two-letter country code in the /geo/country answer, or null when nginx
 * could not place the visitor (an empty answer) or sent anything else. */
export function countryFromGeo(text) {
  const code = String(text ?? "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : null;
}

/* Lower-case and collapse runs of spaces, for comparing university names. */
function foldName(value) {
  return String(value ?? "").toLowerCase().replace(/\s+/g, " ");
}

/* The universities matching what the student typed (HAN-578), in list order.
 * A match ignores case and starts at the start of any word: "del" finds
 * "SRM University Delhi-NCR", "jiit" finds "… (JIIT)". Nothing typed matches
 * every name. */
export function matchUniversities(query, names) {
  const typed = foldName(query).trimStart();
  if (!typed) return [...names];
  return names.filter((name) => {
    const folded = foldName(name);
    let at = folded.indexOf(typed);
    while (at !== -1) {
      if (at === 0 || !/[\p{L}\p{N}']/u.test(folded[at - 1])) return true;
      at = folded.indexOf(typed, at + 1);
    }
    return false;
  });
}

/* The name from `names` that `value` spells, ignoring case and extra spaces,
 * or null when it is not one of them (HAN-578). */
export function findUniversity(value, names) {
  const typed = foldName(value).trim();
  return names.find((name) => foldName(name) === typed) ?? null;
}

/* The two semesters of an academic year: 2y−1 and 2y. */
export function semesterOptions(year) {
  const y = toInteger(year);
  if (y === null || y < 1 || y > 6) return [];
  return [2 * y - 1, 2 * y];
}

/* Check the form against §5.1.
 *
 * `raw` holds the form's values as read from the DOM: strings, and a boolean
 * for terms_accepted. `courseKeys` is the site's course list. `universities`,
 * when given, is the list university_name must come from, and the body sends
 * the name as the list spells it (HAN-578).
 * Returns the errors in form order as [{field, message}], and the request body
 * without the credential, which is only meaningful when there are no errors.
 *
 * `raw.graduated` is "yes", "no" or "" (nothing chosen), and the body sends
 * it as a boolean. Only after No do the year and semester rules apply; after
 * Yes the body has no academic_year or semester keys, even if the hidden
 * selects still hold values (spec 05 §5.1, §6.1). With nothing chosen the
 * selects are hidden, so only graduated is reported.
 *
 * `raw.has_university_email` is "yes", "no" or "" (nothing chosen). After No
 * the body has no university_email key, even if the hidden field still holds
 * a value (spec 06 §6.2). A graduate is not asked (HAN-577): after graduated
 * Yes the answer is ignored and the body sends has_university_email false
 * with no university_email key.
 *
 * `raw.degree_program` is the chosen option. When it is "Other", the body's
 * degree_program is `raw.degree_program_other`, the text typed in its place;
 * otherwise that text is ignored, even if the hidden field still holds it
 * (HAN-579).
 *
 * `raw.contact_country` and `raw.contact_trunk` are the selected country's
 * dial code and trunk prefix; they are joined to `raw.contact_number` by
 * combinePhone and never sent on their own (HAN-458). */
export function validateForm(raw, courseKeys, universities) {
  const errors = [];
  const fail = (field, message) => errors.push({ field, message });

  const fullName = String(raw.full_name ?? "").trim();
  const contactNumber = combinePhone(raw.contact_country, raw.contact_trunk, raw.contact_number);
  const typedUniversity = String(raw.university_name ?? "").trim();
  const universityName = universities
    ? findUniversity(typedUniversity, universities) ?? ""
    : typedUniversity;
  const graduatedAnswer = String(raw.graduated ?? "");
  const graduated = graduatedAnswer === "yes";
  const universityEmailAnswer = String(raw.has_university_email ?? "");
  const hasUniversityEmail = !graduated && universityEmailAnswer === "yes";
  const universityEmail = String(raw.university_email ?? "").trim().toLowerCase();
  const degreeChoice = String(raw.degree_program ?? "").trim();
  const degreeIsOther = degreeChoice === DEGREE_OTHER;
  const degreeProgram = degreeIsOther ? String(raw.degree_program_other ?? "").trim() : degreeChoice;
  const academicYear = toInteger(raw.academic_year);
  const semester = toInteger(raw.semester);
  const courseKey = String(raw.course_key ?? "");
  const termsVersion = String(raw.terms_version ?? "");
  const termsAccepted = raw.terms_accepted === true;

  if (!isText(fullName)) fail("full_name", MESSAGES.full_name);
  if (!PHONE.test(contactNumber)) fail("contact_number", MESSAGES.contact_number);
  // Asked straight after the phone number since HAN-577.
  const graduatedAnswered = graduatedAnswer === "yes" || graduatedAnswer === "no";
  if (!graduatedAnswered) fail("graduated", MESSAGES.graduated);
  if (!isText(universityName)) {
    // Something typed that is not on the list gets its own message.
    fail("university_name", universities && typedUniversity
      ? UNIVERSITY_NOT_LISTED
      : MESSAGES.university_name);
  }
  // A graduate is not asked about a university email (HAN-577).
  if (!graduated) {
    if (universityEmailAnswer !== "yes" && universityEmailAnswer !== "no") {
      fail("has_university_email", MESSAGES.has_university_email);
    } else if (hasUniversityEmail && !isEmail(universityEmail)) {
      fail("university_email", MESSAGES.university_email);
    }
  }
  if (!isText(degreeChoice)) {
    fail("degree_program", MESSAGES.degree_program);
  } else if (degreeIsOther && !isText(degreeProgram)) {
    fail("degree_program_other", MESSAGES.degree_program_other);
  }

  if (graduatedAnswered && !graduated) {
    if (academicYear === null || academicYear < 1 || academicYear > 6) {
      fail("academic_year", MESSAGES.academic_year);
    }

    if (semester === null || semester < 1 || semester > 12
        || !semesterOptions(academicYear).includes(semester)) {
      fail("semester", MESSAGES.semester);
    }
  }

  if (!courseKeys.includes(courseKey)) fail("course_key", MESSAGES.course_key);
  if (!TERMS_VERSION.test(termsVersion)) fail("terms_version", MESSAGES.terms_version);
  if (!termsAccepted) fail("terms_accepted", MESSAGES.terms_accepted);

  return {
    errors,
    body: {
      full_name: fullName,
      contact_number: contactNumber,
      university_name: universityName,
      has_university_email: hasUniversityEmail,
      ...(hasUniversityEmail ? { university_email: universityEmail } : {}),
      degree_program: degreeProgram,
      graduated,
      ...(graduated ? {} : { academic_year: academicYear, semester }),
      course_key: courseKey,
      terms_version: termsVersion,
      terms_accepted: termsAccepted,
    },
  };
}

/* Read a Google ID token's payload, for display only: the backend does the
 * real verification. Handles base64url, missing padding and UTF-8 names, which
 * a plain atob() would garble. Returns null for anything malformed. */
export function decodeJwtPayload(token) {
  try {
    const segment = String(token).split(".")[1];
    if (!segment) return null;
    let base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
    base64 += "=".repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(base64);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return payload && typeof payload === "object" ? payload : null;
  } catch {
    return null;
  }
}

/* True when the token is gone or expires within EXPIRY_MARGIN_S. `exp` is in
 * seconds, as in the JWT; `nowMs` is Date.now(). */
export function isExpiring(exp, nowMs) {
  if (typeof exp !== "number") return true;
  return exp - nowMs / 1000 < EXPIRY_MARGIN_S;
}

/* Opens Classroom with the registered account selected (§3, screen 3). */
export function classroomUrl(email) {
  return "https://classroom.google.com/?authuser=" + encodeURIComponent(email);
}

/* Opens a course's Join link with the registered account selected (spec 03
 * §6.1). */
export function withAuthuser(url, email) {
  return url + (url.includes("?") ? "&" : "?") + "authuser=" + encodeURIComponent(email);
}

/* The course key from the page's query string, or null when `course` is
 * missing, empty or not one of the site's courses (spec 02 §3, step 0). */
export function courseFromQuery(search, courseKeys) {
  const key = new URLSearchParams(search).get("course");
  return key && courseKeys.includes(key) ? key : null;
}

function errorMessage(body) {
  const message = body?.error?.message;
  return typeof message === "string" && message ? message : null;
}

const JOIN_URL_PREFIX = "https://classroom.google.com/";
const CLASS_URL_PREFIX = "https://classroom.google.com/c/";

// The 200 results each request accepts (spec 03 §5.4): result → [kind, whether
// it needs a join_url]. Any other result is malformed.
const REGISTER_OUTCOMES = {
  invited: ["invited", false],
  in_class: ["in_class", false],
  join_link: ["join_link", true],
};
const LOOKUP_OUTCOMES = {
  in_class: ["in_class", false],
  invited: ["registered", true],
  join_link: ["join_link", true],
};

/* Read a 200 body against `outcomes`. Returns { kind, email, courseName } plus
 * joinUrl when the result needs one, or null when the body is malformed: an
 * unknown result, no email or course_name, or a needed join_url that is
 * missing or not on classroom.google.com. An in_class also carries classUrl
 * when class_url is a class page; without one it is still valid and screen 5
 * falls back to Classroom's home page (spec 03 §5.4). */
function outcome(body, outcomes) {
  const entry = Object.hasOwn(outcomes, body?.result) ? outcomes[body.result] : null;
  if (!entry) return null;
  if (typeof body.email !== "string" || typeof body.course_name !== "string") return null;
  const [kind, needsJoinUrl] = entry;
  const action = { kind, email: body.email, courseName: body.course_name };
  if (kind === "in_class") {
    const classUrl = body.class_url;
    return typeof classUrl === "string" && classUrl.startsWith(CLASS_URL_PREFIX)
      ? { ...action, classUrl }
      : action;
  }
  if (!needsJoinUrl) return action;
  const joinUrl = body.join_url;
  if (typeof joinUrl !== "string" || !joinUrl.startsWith(JOIN_URL_PREFIX)) return null;
  return { ...action, joinUrl };
}

/* Map a response to what the page does next (§5.4).
 *
 * `result` is one of:
 *   { status, body }      body is the parsed JSON, or undefined if it was not JSON
 *   { failure: "network" | "timeout" }
 *
 * Returns one of:
 *   { kind: "invited", email, courseName }            screen 3
 *   { kind: "in_class", email, courseName, classUrl? } screen 5
 *   { kind: "join_link", email, courseName, joinUrl } screen 6
 *   { kind: "field", field, message }   show under the input; fall back to "form"
 *   { kind: "form", message }           show at the top of the form
 *   { kind: "signin", message }         clear the token, back to screen 1
 *
 * A malformed 200 (spec 03 §5.4) is the generic error.
 */
/* A 401 always means the sign-in is no longer good, so it goes back to
 * screen 1 even without a JSON body. Shared by responseAction and
 * lookupAction. Returns null for any other result. */
function signinAction(result) {
  if (result?.status !== 401) return null;
  return { kind: "signin", message: errorMessage(result.body) ?? EXPIRED_MESSAGE };
}

export function responseAction(result) {
  const generic = { kind: "form", message: GENERIC_ERROR };
  if (!result || result.failure) return generic;

  const signin = signinAction(result);
  if (signin) return signin;

  const { status, body } = result;
  if (body === undefined) return generic;

  if (status === 200) return outcome(body, REGISTER_OUTCOMES) ?? generic;
  if (status === 422) {
    const message = errorMessage(body);
    if (!message) return generic;
    const field = body.error.field;
    return typeof field === "string" && field
      ? { kind: "field", field, message }
      : { kind: "form", message };
  }
  if (status === 503) {
    return { kind: "form", message: errorMessage(body) ?? GENERIC_ERROR };
  }
  return generic;
}

/* Map a lookup result to the next screen (spec 03 §5.4).
 *
 * `result` has the same shape as for responseAction. Returns one of:
 *   { kind: "details" }                                screen 2
 *   { kind: "in_class", email, courseName, classUrl? }  screen 5
 *   { kind: "registered", email, courseName, joinUrl } screen 4, with its Join line
 *   { kind: "join_link", email, courseName, joinUrl }  screen 6
 *   { kind: "signin", message }                        clear the token, stay on screen 1
 *
 * Anything else (`result: "form"`, an error, a timeout, a non-JSON body, an
 * unknown or malformed 200) falls back to the form, with no error shown. */
export function lookupAction(result) {
  const signin = signinAction(result);
  if (signin) return signin;

  const body = result?.status === 200 ? result.body : undefined;
  return outcome(body, LOOKUP_OUTCOMES) ?? { kind: "details" };
}
