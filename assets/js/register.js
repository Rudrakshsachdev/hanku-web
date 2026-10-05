/* Free registration — DOM wiring for /register/.
 *
 * Spec: self_learning_backend .scratch/kyc-registration/design/
 * 01-registration-spec.md §3 and §7. The rules, messages and response handling
 * live in register-logic.js; this file only moves between the three screens,
 * talks to Google Identity Services and sends the one request.
 *
 * Everything is held in memory. Nothing goes to localStorage or
 * sessionStorage, so a reload starts again at sign-in (§7.4).
 */

import {
  EXPIRED_MESSAGE,
  GENERIC_ERROR,
  GSI_LOAD_ERROR,
  REQUEST_TIMEOUT_MS,
  classroomUrl,
  decodeJwtPayload,
  isExpiring,
  responseAction,
  semesterOptions,
  validateForm,
} from "/assets/js/register-logic.js";

const GSI_SRC = "https://accounts.google.com/gsi/client";
const FIELDS = [
  "full_name", "contact_number", "university_name", "degree_program",
  "academic_year", "semester", "course_key", "terms_accepted",
];

const root = document.getElementById("register");
const config = {
  apiUrl: root.dataset.apiUrl,
  clientId: root.dataset.clientId,
  termsVersion: root.dataset.termsVersion,
};

const screens = {
  signin: document.getElementById("register-signin"),
  details: document.getElementById("register-details"),
  done: document.getElementById("register-done"),
};
const form = document.getElementById("register-form");
const submit = form.querySelector(".register-submit");
const signinMessage = document.getElementById("register-signin-message");
const formMessage = document.getElementById("register-form-message");
const yearSelect = form.elements.academic_year;
const semesterSelect = form.elements.semester;
const courseSelect = form.elements.course_key;

// The site's courses, as build.py wrote them into the select.
const courses = new Map(
  [...courseSelect.options].filter((o) => o.value).map((o) => [o.value, o.textContent])
);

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

function toSignin(message = "") {
  session = null;
  signinMessage.textContent = message;
  show("signin");
}

function toDetails() {
  signinMessage.textContent = "";
  setText(screens.details, "email", session.email);
  show("details");
}

function toDone(email, courseName) {
  setText(screens.done, "email", email);
  setText(screens.done, "course", courseName);
  document.getElementById("register-classroom").href = classroomUrl(email);
  show("done");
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
  toDetails();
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
  id.renderButton(document.getElementById("register-google-button"), {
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

document.getElementById("register-switch").addEventListener("click", () => {
  window.google?.accounts?.id?.disableAutoSelect();
  toSignin();
});

document.getElementById("register-another").addEventListener("click", () => {
  if (session && !isExpiring(session.exp, Date.now())) toDetails();
  else toSignin();
});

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

function clearErrors() {
  formMessage.textContent = "";
  for (const field of FIELDS) {
    errorSlot(field).textContent = "";
    form.elements[field].removeAttribute("aria-invalid");
  }
}

/* Show a message under its input, or at the top of the form when no input on
 * the page has that name (§5.4). Returns the element to focus. */
function showError(field, message) {
  const slot = FIELDS.includes(field) ? errorSlot(field) : null;
  if (!slot) {
    formMessage.textContent = message;
    return null;
  }
  slot.textContent = message;
  form.elements[field].setAttribute("aria-invalid", "true");
  return form.elements[field];
}

function readForm() {
  const raw = {};
  for (const field of FIELDS) {
    const input = form.elements[field];
    raw[field] = input.type === "checkbox" ? input.checked : input.value;
  }
  raw.terms_version = config.termsVersion;
  return raw;
}

function setBusy(busy) {
  submit.disabled = busy;
  submit.textContent = busy ? "Registering…" : "Register";
}

async function send(body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(config.apiUrl, {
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

  const { errors, body } = validateForm(readForm(), [...courses.keys()]);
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
  const action = responseAction(await send({ credential: session.credential, ...body }));
  setBusy(false);

  if (action.kind === "success") toDone(action.email, action.courseName);
  else if (action.kind === "signin") toSignin(action.message);
  else if (action.kind === "field") showError(action.field, action.message)?.focus();
  else formMessage.textContent = action.message;
}

yearSelect.addEventListener("change", fillSemesters);
form.addEventListener("submit", onSubmit);

/* --- Start ---------------------------------------------------------------- */

const requested = new URLSearchParams(window.location.search).get("course");
if (courses.has(requested)) {
  screens.signin.querySelector(".register-heading").textContent =
    `Register for ${courses.get(requested)}`;
  courseSelect.value = requested;
}

loadGoogle();
