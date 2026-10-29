/* Free registration — DOM wiring for /register/.
 *
 * Spec: self_learning_backend .scratch/kyc-registration/design/
 * 01-registration-spec.md §3 and §7, extended by 02-already-registered-spec.md
 * §3 and §6, 03-join-link-fallback-spec.md §3 and §6, and
 * 04-foundations-only-spec.md §3.3 and §5.1. The rules, messages and response
 * handling live in register-logic.js; this file only moves between the six
 * screens, talks to Google Identity Services and sends the two requests: the
 * lookup after sign-in, and the registration.
 *
 * Everything is held in memory. Nothing goes to localStorage or
 * sessionStorage, so a reload starts again at sign-in (§7.4).
 */

import {
  DEGREE_OTHER,
  EXPIRED_MESSAGE,
  GENERIC_ERROR,
  GEO_TIMEOUT_MS,
  GEO_URL,
  GSI_LOAD_ERROR,
  LOOKUP_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  classroomUrl,
  countryFromGeo,
  courseFromQuery,
  decodeJwtPayload,
  isExpiring,
  findUniversity,
  lookupAction,
  matchUniversities,
  responseAction,
  semesterOptions,
  validateForm,
  withAuthuser,
} from "/assets/js/register-logic.js";

const GSI_SRC = "https://accounts.google.com/gsi/client";
const FIELDS = [
  "full_name", "contact_number", "graduated", "university_name", "has_university_email",
  "university_email", "degree_program", "degree_program_other", "academic_year", "semester",
  "course_key", "terms_accepted",
];

const root = document.getElementById("register");
const config = {
  apiUrl: root.dataset.apiUrl,
  lookupUrl: root.dataset.lookupUrl,
  clientId: root.dataset.clientId,
  termsVersion: root.dataset.termsVersion,
};

const screens = {
  signin: document.getElementById("register-signin"),
  details: document.getElementById("register-details"),
  done: document.getElementById("register-done"),
  registered: document.getElementById("register-registered"),
  in_class: document.getElementById("register-in-class"),
  join: document.getElementById("register-join"),
};
const googleButton = document.getElementById("register-google-button");
const form = document.getElementById("register-form");
const submit = form.querySelector(".register-submit");
const signinMessage = document.getElementById("register-signin-message");
const formMessage = document.getElementById("register-form-message");
const yearSelect = form.elements.academic_year;
const semesterSelect = form.elements.semester;
const graduatedRadios = form.elements.graduated;
const universityEmailRadios = form.elements.has_university_email;
const degreeSelect = form.elements.degree_program;
const countrySelect = form.elements.contact_country;
const universityInput = form.elements.university_name;
const universityList = document.getElementById("register-university_name-list");
const universityEmpty = document.getElementById("register-university_name-empty");
const universityOptions = [...universityList.querySelectorAll('[role="option"]')];
// The names a student can choose (HAN-578), as the page lists them.
const universities = universityOptions.map((option) => option.textContent);

// The open courses, key → name, as build.py wrote them into data-courses
// (spec 04 §5.1). The form has a course select only when there are several.
const courses = new Map(Object.entries(JSON.parse(root.dataset.courses)));

// The course key from ?course, set at start. The lookup always asks about this
// course, even if the student later changes the select (spec 02 §3).
let pageCourse = null;

// The signed-in account. `credential` is the raw ID token sent to the backend;
// the rest is decoded from it for display only.
let session = null;

/* --- Screens -------------------------------------------------------------- */

function show(name) {
  for (const [key, screen] of Object.entries(screens)) screen.hidden = key !== name;
  screens[name].querySelector(".register-heading").focus();
}

function setText(scope, slot, value) {
  for (const el of scope.querySelectorAll(`[data-slot="${slot}"]`)) el.textContent = value;
}

/* Every way back to screen 1 shows the Google button again (spec 02 §3). */
function toSignin(message = "") {
  session = null;
  signinMessage.textContent = message;
  googleButton.hidden = false;
  show("signin");
}

function toDetails() {
  signinMessage.textContent = "";
  setText(screens.details, "email", session.email);
  applyGraduated();
  applyUniversityEmail();
  applyDegreeProgram();
  show("details");
}

function toDone(email, courseName) {
  setText(screens.done, "email", email);
  setText(screens.done, "course", courseName);
  show("done");
}

function toRegistered(email, courseName, joinUrl) {
  setText(screens.registered, "email", email);
  setText(screens.registered, "course", courseName);
  document.getElementById("register-registered-join").href = withAuthuser(joinUrl, email);
  show("registered");
}

function toInClass(email, courseName, classUrl) {
  setText(screens.in_class, "email", email);
  setText(screens.in_class, "course", courseName);
  document.getElementById("register-in-class-classroom").href = classUrl
    ? withAuthuser(classUrl, email)
    : classroomUrl(email);
  show("in_class");
}

function toJoin(email, courseName, joinUrl) {
  setText(screens.join, "email", email);
  setText(screens.join, "course", courseName);
  document.getElementById("register-join-link").href = withAuthuser(joinUrl, email);
  show("join");
}

/* --- Google sign-in (§7.2) ------------------------------------------------ */

function onCredential(response) {
  const payload = decodeJwtPayload(response.credential);
  if (!payload || typeof payload.email !== "string") {
    toSignin(GENERIC_ERROR);
    return;
  }
  session = { credential: response.credential, email: payload.email, exp: payload.exp };
  if (typeof payload.name === "string" && payload.name) {
    form.elements.full_name.value = payload.name;
  }
  clearErrors();
  lookUp();
}

/* Ask whether this account is already registered for the page's course, and
 * pick the next screen from the answer (spec 03 §3.1, §5.4). The Google button
 * is hidden meanwhile, so no second sign-in can start and no stale answer can
 * arrive. No text is shown: most lookups return quickly. */
async function lookUp() {
  googleButton.hidden = true;
  const body = { credential: session.credential, course_key: pageCourse };
  const action = lookupAction(await send(config.lookupUrl, body, LOOKUP_TIMEOUT_MS));

  if (action.kind === "registered") toRegistered(action.email, action.courseName, action.joinUrl);
  else if (action.kind === "in_class") toInClass(action.email, action.courseName, action.classUrl);
  else if (action.kind === "join_link") toJoin(action.email, action.courseName, action.joinUrl);
  else if (action.kind === "signin") toSignin(action.message);
  else toDetails();
}

function startGoogle() {
  const id = window.google?.accounts?.id;
  if (!id) {
    signinMessage.textContent = GSI_LOAD_ERROR;
    return;
  }
  id.initialize({
    client_id: config.clientId,
    callback: onCredential,
    ux_mode: "popup",
    auto_select: false,
  });
  id.renderButton(googleButton, {
    type: "standard",
    theme: "outline",
    size: "large",
    text: "continue_with",
    shape: "pill",
  });
  // No id.prompt(): no One Tap.
}

function loadGoogle() {
  const script = document.createElement("script");
  script.src = GSI_SRC;
  script.async = true;
  script.defer = true;
  script.addEventListener("load", startGoogle);
  script.addEventListener("error", () => { signinMessage.textContent = GSI_LOAD_ERROR; });
  document.head.appendChild(script);
}

/* "Use a different account", on screens 2, 4, 5 and 6. */
function switchAccount() {
  window.google?.accounts?.id?.disableAutoSelect();
  toSignin();
}

document.getElementById("register-switch").addEventListener("click", switchAccount);
document.getElementById("register-registered-switch").addEventListener("click", switchAccount);
document.getElementById("register-in-class-switch").addEventListener("click", switchAccount);
document.getElementById("register-join-switch").addEventListener("click", switchAccount);

/* --- Form (§7.3) ---------------------------------------------------------- */

function fillSemesters() {
  const current = semesterSelect.value;
  const options = semesterOptions(yearSelect.value);
  semesterSelect.replaceChildren(
    new Option(options.length ? "Choose your semester" : "Choose your year first", "")
  );
  for (const n of options) semesterSelect.add(new Option(`Semester ${n}`, String(n)));
  semesterSelect.disabled = options.length === 0;
  if (options.includes(Number(current))) semesterSelect.value = current;
}

function errorSlot(field) {
  return document.getElementById(`register-${field}-error`);
}

/* Show Year and Semester only while "Have you graduated?" is No. Hiding them
 * clears their errors but keeps their values, so choosing No again shows them
 * as they were (spec 05 §3, §6.1).
 *
 * A graduate is not asked "Do you have a university email address?"
 * (HAN-577): Yes hides it and clears its answer and the address, so nothing
 * from it is sent. */
function applyGraduated() {
  const hidden = graduatedRadios.value !== "no";
  for (const field of ["academic_year", "semester"]) {
    document.getElementById(`register-${field}-field`).hidden = hidden;
    if (hidden) {
      errorSlot(field).textContent = "";
      form.elements[field].removeAttribute("aria-invalid");
    }
  }

  const graduated = graduatedRadios.value === "yes";
  document.getElementById("register-has_university_email-field").hidden = graduated;
  if (graduated) {
    for (const radio of universityEmailRadios) radio.checked = false;
    form.elements.university_email.value = "";
    errorSlot("has_university_email").textContent = "";
    invalidTarget("has_university_email").removeAttribute("aria-invalid");
    applyUniversityEmail();
  }
}

/* Show the University email field only while Yes is selected. Hiding it
 * clears its error but keeps its value, so choosing Yes again shows it as it
 * was (spec 06 §3, §6.2). */
function applyUniversityEmail() {
  const hidden = universityEmailRadios.value !== "yes";
  document.getElementById("register-university_email-field").hidden = hidden;
  if (hidden) {
    errorSlot("university_email").textContent = "";
    form.elements.university_email.removeAttribute("aria-invalid");
  }
}

/* Show the "Your degree program" text field only while Other is selected.
 * Hiding it clears its error but keeps its value, like University email
 * (HAN-579). */
function applyDegreeProgram() {
  const hidden = degreeSelect.value !== DEGREE_OTHER;
  document.getElementById("register-degree_program_other-field").hidden = hidden;
  if (hidden) {
    errorSlot("degree_program_other").textContent = "";
    form.elements.degree_program_other.removeAttribute("aria-invalid");
  }
}

/* The element that carries aria-invalid for a field. For a radio group,
 * form.elements[name] is a list of radios, so it is the role="radiogroup"
 * element instead (spec 06 §6.2). */
function invalidTarget(field) {
  const control = form.elements[field];
  return control instanceof RadioNodeList ? document.getElementById(`register-${field}`) : control;
}

function clearErrors() {
  formMessage.textContent = "";
  for (const field of FIELDS) {
    errorSlot(field).textContent = "";
    invalidTarget(field).removeAttribute("aria-invalid");
  }
}

/* Show a message under its input, or at the top of the form when no input on
 * the page has that name (§5.4) or the input is hidden, as course_key is with
 * one open course (spec 04 §5.1, §5.4). Returns the element to focus. */
function showError(field, message) {
  const visible = FIELDS.includes(field) && form.elements[field].type !== "hidden";
  const slot = visible ? errorSlot(field) : null;
  if (!slot) {
    formMessage.textContent = message;
    return null;
  }
  slot.textContent = message;
  invalidTarget(field).setAttribute("aria-invalid", "true");
  // A radio group is focused on its first radio.
  const control = form.elements[field];
  return control instanceof RadioNodeList ? control[0] : control;
}

function readForm() {
  const raw = {};
  for (const field of FIELDS) {
    const input = form.elements[field];
    raw[field] = input.type === "checkbox" ? input.checked : input.value;
  }
  // Not in FIELDS: the country code has no error of its own, and is only
  // ever sent joined to the number (HAN-458).
  const country = countrySelect.selectedOptions[0];
  raw.contact_country = country?.value ?? "";
  raw.contact_trunk = country?.dataset.trunk ?? "";
  raw.terms_version = config.termsVersion;
  return raw;
}

function setBusy(busy) {
  submit.disabled = busy;
  submit.textContent = busy ? "Registering…" : "Register";
}

/* POST `body` as JSON to `url`, giving up after `timeoutMs`. Used for both the
 * lookup and the registration. */
async function send(url, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      credentials: "omit",
      signal: controller.signal,
    });
    let json;
    try { json = await response.json(); } catch { json = undefined; }
    return { status: response.status, body: json };
  } catch {
    return { failure: controller.signal.aborted ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
  }
}

async function onSubmit(event) {
  event.preventDefault();
  if (submit.disabled) return;
  clearErrors();

  const { errors, body } = validateForm(readForm(), [...courses.keys()], universities);
  if (errors.length) {
    const targets = errors.map(({ field, message }) => showError(field, message));
    targets.find(Boolean)?.focus();
    return;
  }

  if (!session || isExpiring(session.exp, Date.now())) {
    toSignin(EXPIRED_MESSAGE);
    return;
  }

  setBusy(true);
  const action = responseAction(
    await send(config.apiUrl, { credential: session.credential, ...body }, REQUEST_TIMEOUT_MS)
  );
  setBusy(false);

  if (action.kind === "invited") toDone(action.email, action.courseName);
  else if (action.kind === "in_class") toInClass(action.email, action.courseName, action.classUrl);
  else if (action.kind === "join_link") toJoin(action.email, action.courseName, action.joinUrl);
  else if (action.kind === "signin") toSignin(action.message);
  else if (action.kind === "field") showError(action.field, action.message)?.focus();
  else formMessage.textContent = action.message;
}

/* --- University search (HAN-578) ----------------------------------------- */

// The options the typed text matches, and the one the arrow keys are on.
let shownUniversities = [];
let activeUniversity = null;

function setActiveUniversity(option) {
  activeUniversity?.setAttribute("aria-selected", "false");
  activeUniversity = option;
  if (option) {
    option.setAttribute("aria-selected", "true");
    universityInput.setAttribute("aria-activedescendant", option.id);
    option.scrollIntoView({ block: "nearest" });
  } else {
    universityInput.removeAttribute("aria-activedescendant");
  }
}

/* Show the universities matching what is typed, or "No matching university"
 * when none do. */
function openUniversities() {
  const matches = new Set(matchUniversities(universityInput.value, universities));
  shownUniversities = universityOptions.filter((option) => matches.has(option.textContent));
  for (const option of universityOptions) option.hidden = !matches.has(option.textContent);
  universityList.hidden = shownUniversities.length === 0;
  universityEmpty.hidden = shownUniversities.length !== 0;
  universityInput.setAttribute("aria-expanded", String(shownUniversities.length !== 0));
  setActiveUniversity(null);
}

function closeUniversities() {
  universityList.hidden = true;
  universityEmpty.hidden = true;
  universityInput.setAttribute("aria-expanded", "false");
  setActiveUniversity(null);
}

function chooseUniversity(option) {
  universityInput.value = option.textContent;
  closeUniversities();
}

/* Arrow keys move through the shown list, Enter chooses, Escape closes. While
 * the list is open, Enter never submits the form. */
function onUniversityKey(event) {
  const open = !universityList.hidden || !universityEmpty.hidden;
  const at = shownUniversities.indexOf(activeUniversity);
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    if (!open) {
      openUniversities();
      return;
    }
    if (!shownUniversities.length) return;
    const last = shownUniversities.length - 1;
    const next = event.key === "ArrowDown"
      ? (at < last ? at + 1 : 0)
      : (at > 0 ? at - 1 : last);
    setActiveUniversity(shownUniversities[next]);
  } else if (event.key === "Enter" && open) {
    event.preventDefault();
    const option = activeUniversity ?? (shownUniversities.length === 1 ? shownUniversities[0] : null);
    if (option) chooseUniversity(option);
  } else if (event.key === "Escape" && open) {
    event.preventDefault();
    closeUniversities();
  }
}

/* Leaving the field closes the list, and a name typed in full, in any case,
 * becomes the list's spelling. */
function onUniversityBlur() {
  closeUniversities();
  const name = findUniversity(universityInput.value, universities);
  if (name) universityInput.value = name;
}

universityOptions.forEach((option, index) => {
  option.id = `register-university-${index}`;
  option.setAttribute("aria-selected", "false");
});
universityInput.addEventListener("input", openUniversities);
universityInput.addEventListener("click", openUniversities);
universityInput.addEventListener("keydown", onUniversityKey);
universityInput.addEventListener("blur", onUniversityBlur);
// Keep focus in the input when a name is tapped or clicked, so blur does not
// close the list before the click lands.
universityList.addEventListener("mousedown", (event) => event.preventDefault());
universityList.addEventListener("click", (event) => {
  const option = event.target.closest('[role="option"]');
  if (option) chooseUniversity(option);
});

/* Preselect the visitor's country code from nginx's GeoIP lookup (HAN-458).
 * Any failure keeps the default, and a code the student already chose is
 * never overwritten. */
async function guessCountry() {
  let chosen = false;
  countrySelect.addEventListener("change", () => { chosen = true; }, { once: true });
  try {
    const response = await fetch(GEO_URL, {
      credentials: "omit",
      signal: AbortSignal.timeout(GEO_TIMEOUT_MS),
    });
    if (!response.ok) return;
    const code = countryFromGeo(await response.text());
    const option = code && countrySelect.querySelector(`option[data-country="${code}"]`);
    if (option && !chosen) option.selected = true;
  } catch {
    // Offline, blocked or timed out: the default stays.
  }
}

yearSelect.addEventListener("change", fillSemesters);
for (const radio of graduatedRadios) radio.addEventListener("change", applyGraduated);
for (const radio of universityEmailRadios) radio.addEventListener("change", applyUniversityEmail);
degreeSelect.addEventListener("change", applyDegreeProgram);
form.addEventListener("submit", onSubmit);

/* --- Start ---------------------------------------------------------------- */

// Step 0 (spec 02 §3, spec 04 §3.3): the page always has an open course. A
// missing, unknown or closed key goes to the course list. replace() keeps
// /register/ out of the history, so Back does not loop; Google's script is
// never loaded.
pageCourse = courseFromQuery(window.location.search, [...courses.keys()]);
if (pageCourse === null) {
  window.location.replace("/enroll-now/");
} else {
  screens.signin.querySelector(".register-heading").textContent =
    `Register for ${courses.get(pageCourse)}`;
  // The select, or the hidden input when only one course is open.
  form.elements.course_key.value = pageCourse;
  loadGoogle();
  guessCountry();
}
