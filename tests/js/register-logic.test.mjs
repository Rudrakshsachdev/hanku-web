// Unit tests for assets/js/register-logic.js. Run with `make test-js`.
// Covers spec §7.5 (self_learning_backend .scratch/kyc-registration/design/
// 01-registration-spec.md): every §5.1 rule and message, phone normalisation,
// JWT decoding, semester options and the §5.4 response mapping, as extended by
// 02-already-registered-spec.md §6.4, 03-join-link-fallback-spec.md §6.4 and
// 04-foundations-only-spec.md §5.5, 05-graduated-spec.md §6.4 and
// 06-university-email-spec.md §6.5. The phone country code select (joining
// and the /geo/country answer) is HAN-458.

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  DEGREE_OTHER,
  MESSAGES,
  UNIVERSITY_NOT_LISTED,
  GENERIC_ERROR,
  EXPIRED_MESSAGE,
  REQUEST_TIMEOUT_MS,
  LOOKUP_TIMEOUT_MS,
  courseFromQuery,
  findUniversity,
  lookupAction,
  matchUniversities,
  normalisePhone,
  semesterOptions,
  validateForm,
  decodeJwtPayload,
  isExpiring,
  classroomUrl,
  combinePhone,
  countryFromGeo,
  responseAction,
  withAuthuser,
} from "../../assets/js/register-logic.js";

const COURSES = ["intro-to-ai", "foundations-for-ai", "applied-machine-learning"];
const JOIN_URL = "https://classroom.google.com/c/ODc1MzczMDcxNTAy?cjc=mwzhrbon";
const EMAIL = "asha.rao@gmail.com";
const COURSE = "Foundations for AI";

const VALID = {
  full_name: "Asha Rao",
  contact_number: "+91 98765 43210",
  university_name: "Anna University",
  has_university_email: "no",
  degree_program: "B.Tech Computer Science",
  graduated: "no",
  academic_year: "2",
  semester: "3",
  course_key: "intro-to-ai",
  terms_version: "v1",
  terms_accepted: true,
};

function errorsFor(overrides) {
  return validateForm({ ...VALID, ...overrides }, COURSES).errors;
}

function only(field, message, overrides) {
  assert.deepEqual(errorsFor(overrides), [{ field, message }]);
}

describe("§5.1 messages are the spec's exact text", () => {
  test("every message", () => {
    assert.deepEqual(MESSAGES, {
      full_name: "Enter your full name.",
      contact_number: "Enter your phone number, for example 98765 43210.",
      university_name: "Enter your university.",
      has_university_email: "Choose yes or no.",
      university_email: "Enter your university email address.",
      degree_program: "Enter your degree program.",
      degree_program_other: "Enter your degree program.",
      graduated: "Choose yes or no.",
      academic_year: "Choose your year.",
      semester: "Choose a semester that matches your year.",
      course_key: "Choose a course.",
      terms_version: "Please reload the page and try again.",
      terms_accepted: "Accept the Terms & Conditions to continue.",
    });
    assert.equal(GENERIC_ERROR, "Something went wrong. Please try again.");
    assert.equal(EXPIRED_MESSAGE, "Your Google sign-in has expired. Please sign in again.");
  });
});

describe("§5.1 validation", () => {
  test("the spec's example body is valid and is sent as typed JSON", () => {
    const { errors, body } = validateForm(VALID, COURSES);
    assert.deepEqual(errors, []);
    assert.deepEqual(body, {
      full_name: "Asha Rao",
      contact_number: "+919876543210",
      university_name: "Anna University",
      has_university_email: false,
      degree_program: "B.Tech Computer Science",
      graduated: false,
      academic_year: 2,
      semester: 3,
      course_key: "intro-to-ai",
      terms_version: "v1",
      terms_accepted: true,
    });
  });

  for (const [field, message] of [
    ["full_name", MESSAGES.full_name],
    ["university_name", MESSAGES.university_name],
    ["degree_program", MESSAGES.degree_program],
  ]) {
    describe(`${field}: trimmed, 2–500 characters`, () => {
      test("empty fails", () => only(field, message, { [field]: "" }));
      test("1 character fails", () => only(field, message, { [field]: "A" }));
      test("whitespace around 1 character fails", () => only(field, message, { [field]: "   A   " }));
      test("2 characters pass", () => assert.deepEqual(errorsFor({ [field]: "Al" }), []));
      test("500 characters pass", () => assert.deepEqual(errorsFor({ [field]: "a".repeat(500) }), []));
      test("501 characters fail", () => only(field, message, { [field]: "a".repeat(501) }));
      test("counts characters, not UTF-16 units", () => {
        assert.deepEqual(errorsFor({ [field]: "😀".repeat(500) }), []);
      });
      test("is trimmed in the body", () => {
        const { body } = validateForm({ ...VALID, [field]: "  Asha Rao  " }, COURSES);
        assert.equal(body[field], "Asha Rao");
      });
    });
  }

  describe("contact_number: ^\+[0-9]{8,15}$ (E.164)", () => {
    const fails = (value) => only("contact_number", MESSAGES.contact_number, { contact_number: value });
    const passes = (value) => assert.deepEqual(errorsFor({ contact_number: value }), []);
    test("India passes", () => passes("+91 98765 43210"));
    test("the US passes", () => passes("+1 (610) 555-0123"));
    test("the UK passes", () => passes("+44 20 7946 0958"));
    test("Germany, with dots, passes", () => passes("+49.30.1234.5678"));
    test("8 digits pass", () => passes("+12345678"));
    test("15 digits pass", () => passes("+123456789012345"));
    test("empty fails", () => fails(""));
    test("without + or a country code fails", () => fails("9876543210"));
    test("a leading 00 counts as +", () => passes("0091 98765 43210"));
    test("7 digits fail", () => fails("+1234567"));
    test("16 digits fail", () => fails("+1234567890123456"));
    test("letters fail", () => fails("+91 98765 abcde"));
    test("a + in the middle fails", () => fails("+91+9876543210"));
    test("just + fails", () => fails("+"));
  });

  describe("the country code select is joined to the number (HAN-458)", () => {
    const INDIA = { contact_country: "+91", contact_trunk: "0" };
    const body = (overrides) => {
      const result = validateForm({ ...VALID, ...overrides }, COURSES);
      assert.deepEqual(result.errors, []);
      return result.body;
    };
    test("India, a local number", () => {
      assert.equal(body({ ...INDIA, contact_number: "98765 43210" }).contact_number, "+919876543210");
    });
    test("the country code is never sent on its own", () => {
      const sent = body({ ...INDIA, contact_number: "98765 43210" });
      assert.equal("contact_country" in sent, false);
      assert.equal("contact_trunk" in sent, false);
    });
    test("too short with the code still fails", () => {
      only("contact_number", MESSAGES.contact_number, { ...INDIA, contact_number: "98765" });
    });
    test("an empty number fails, not just the code", () => {
      only("contact_number", MESSAGES.contact_number, { ...INDIA, contact_number: "" });
    });
  });

  describe("combinePhone", () => {
    test("adds the dial code", () => assert.equal(combinePhone("+91", "0", "98765 43210"), "+919876543210"));
    test("drops India's trunk 0", () => assert.equal(combinePhone("+91", "0", "098765 43210"), "+919876543210"));
    test("drops the UK's trunk 0", () => assert.equal(combinePhone("+44", "0", "020 7946 0958"), "+442079460958"));
    test("drops the US trunk 1", () => assert.equal(combinePhone("+1", "1", "1 (610) 555-0123"), "+16105550123"));
    test("drops Hungary's trunk 06", () => assert.equal(combinePhone("+36", "06", "06 1 234 5678"), "+3612345678"));
    test("keeps Italy's 0, which has no trunk prefix", () => {
      assert.equal(combinePhone("+39", "", "06 1234 5678"), "+390612345678");
    });
    test("a number typed with + wins over the select", () => {
      assert.equal(combinePhone("+91", "0", "+1 610 555 0123"), "+16105550123");
    });
    test("a leading 00 is read as +", () => assert.equal(combinePhone("+91", "0", "0044 20 7946 0958"), "+442079460958"));
    test("an empty number stays empty", () => assert.equal(combinePhone("+91", "0", "  "), ""));
    test("no select (missing values) leaves the number as typed", () => {
      assert.equal(combinePhone(undefined, undefined, "98765 43210"), "9876543210");
    });
  });

  describe("countryFromGeo reads nginx's /geo/country answer", () => {
    test("a code", () => assert.equal(countryFromGeo("IN"), "IN"));
    test("trailing newline and lower case", () => assert.equal(countryFromGeo(" gb\n"), "GB"));
    test("empty: the lookup failed", () => assert.equal(countryFromGeo(""), null));
    test("an HTML page (e.g. the 404 in local preview)", () => {
      assert.equal(countryFromGeo("<!doctype html><title>404</title>"), null);
    });
    test("three letters", () => assert.equal(countryFromGeo("IND"), null));
    test("undefined", () => assert.equal(countryFromGeo(undefined), null));
  });

  describe("phone normalisation strips spaces, dashes, dots and parentheses", () => {
    test("India", () => assert.equal(normalisePhone("+91 98765 43210"), "+919876543210"));
    test("the US", () => assert.equal(normalisePhone("+1 (610) 555-0123"), "+16105550123"));
    test("dots", () => assert.equal(normalisePhone("+49.30.1234.5678"), "+493012345678"));
    test("tabs and surrounding space", () => assert.equal(normalisePhone(" +91\t98765-43210 "), "+919876543210"));
    test("keeps + and digits only from separators", () => assert.equal(normalisePhone("+1 (2) 3.4-5"), "+12345"));
    test("the body carries the stripped number", () => {
      const { errors, body } = validateForm({ ...VALID, contact_number: "+1 (610) 555-0123" }, COURSES);
      assert.deepEqual(errors, []);
      assert.equal(body.contact_number, "+16105550123");
    });
  });

  describe("academic_year: 1–6", () => {
    for (const year of ["", "0", "7", "abc", "2.5"]) {
      test(`${JSON.stringify(year)} fails with "Choose your year."`, () => {
        const errors = errorsFor({ academic_year: year });
        assert.deepEqual(errors[0], { field: "academic_year", message: MESSAGES.academic_year });
      });
    }
    for (const year of [1, 2, 3, 4, 5, 6]) {
      test(`year ${year} passes`, () => {
        assert.deepEqual(errorsFor({ academic_year: String(year), semester: String(2 * year) }), []);
      });
    }
    test("year 1 with semester 1 sends academic_year 1", () => {
      const { errors, body } = validateForm({ ...VALID, academic_year: "1", semester: "1" }, COURSES);
      assert.deepEqual(errors, []);
      assert.equal(body.academic_year, 1);
      assert.equal(body.semester, 1);
    });
  });

  describe("semester: 1–12 and 2·year−1 or 2·year", () => {
    const fails = (overrides) => only("semester", MESSAGES.semester, overrides);
    test("empty fails", () => fails({ semester: "" }));
    test("a semester from another year fails", () => fails({ academic_year: "2", semester: "5" }));
    test("year 1 with semester 3 fails", () => fails({ academic_year: "1", semester: "3" }));
    test("2y−1 passes", () => assert.deepEqual(errorsFor({ academic_year: "3", semester: "5" }), []));
    test("2y passes", () => assert.deepEqual(errorsFor({ academic_year: "3", semester: "6" }), []));
    test("13 fails", () => {
      const errors = errorsFor({ academic_year: "7", semester: "13" });
      assert.ok(errors.some((e) => e.field === "semester" && e.message === MESSAGES.semester));
    });
    test("with no valid year, any semester fails", () => {
      const errors = errorsFor({ academic_year: "", semester: "3" });
      assert.ok(errors.some((e) => e.field === "semester"));
    });
  });

  describe("spec 05 §6.4: graduated", () => {
    const GRADUATE_BODY = {
      full_name: "Asha Rao",
      contact_number: "+919876543210",
      university_name: "Anna University",
      has_university_email: false,
      degree_program: "B.Tech Computer Science",
      graduated: true,
      course_key: "intro-to-ai",
      terms_version: "v1",
      terms_accepted: true,
    };

    test("graduated with no year or semester: no errors, neither key in the body", () => {
      const { errors, body } = validateForm(
        { ...VALID, graduated: "yes", academic_year: "", semester: "" }, COURSES
      );
      assert.deepEqual(errors, []);
      assert.deepEqual(body, GRADUATE_BODY);
    });

    test("graduated with a year and semester still in the hidden selects: neither is sent", () => {
      const { errors, body } = validateForm({ ...VALID, graduated: "yes" }, COURSES);
      assert.deepEqual(errors, []);
      assert.deepEqual(body, GRADUATE_BODY);
      assert.ok(!("academic_year" in body) && !("semester" in body));
    });

    test("graduated with an invalid semester: no semester error", () => {
      assert.deepEqual(errorsFor({ graduated: "yes", academic_year: "2", semester: "9" }), []);
    });

    test("not graduated: graduated false, year and semester in the body", () => {
      const { body } = validateForm(VALID, COURSES);
      assert.equal(body.graduated, false);
      assert.equal(body.academic_year, 2);
      assert.equal(body.semester, 3);
    });

    test("not graduated: the year and semester rules still apply", () => {
      assert.deepEqual(errorsFor({ academic_year: "", semester: "" }).map((e) => e.field), [
        "academic_year", "semester",
      ]);
    });

    test("nothing chosen fails with only the graduated error, not year or semester", () => {
      only("graduated", MESSAGES.graduated, { graduated: "", academic_year: "", semester: "" });
    });

    test("only \"yes\" and \"no\" are answers", () => {
      for (const graduated of [undefined, "true", true, "Yes"]) {
        only("graduated", MESSAGES.graduated, { graduated });
      }
    });

    test("graduated is sent as a boolean", () => {
      assert.equal(validateForm({ ...VALID, graduated: "yes" }, COURSES).body.graduated, true);
      assert.equal(validateForm(VALID, COURSES).body.graduated, false);
    });
  });

  describe("course_key: a known course", () => {
    test("empty fails", () => only("course_key", MESSAGES.course_key, { course_key: "" }));
    test("unknown fails", () => only("course_key", MESSAGES.course_key, { course_key: "robotics" }));
    for (const key of COURSES) {
      test(`${key} passes`, () => assert.deepEqual(errorsFor({ course_key: key }), []));
    }
  });

  describe("terms_version: ^v[0-9]+$", () => {
    for (const version of ["", "1", "v", "V1", "v1.0", " v1"]) {
      test(`${JSON.stringify(version)} fails`, () => {
        only("terms_version", MESSAGES.terms_version, { terms_version: version });
      });
    }
    test("v12 passes", () => assert.deepEqual(errorsFor({ terms_version: "v12" }), []));
  });

  describe("terms_accepted: must be true", () => {
    test("false fails", () => only("terms_accepted", MESSAGES.terms_accepted, { terms_accepted: false }));
    test("the string 'true' fails", () => {
      only("terms_accepted", MESSAGES.terms_accepted, { terms_accepted: "true" });
    });
  });

  describe("spec 06 §6.5: university email", () => {
    test("nothing chosen fails", () => {
      only("has_university_email", MESSAGES.has_university_email, { has_university_email: "" });
    });

    test("a missing answer fails", () => {
      only("has_university_email", MESSAGES.has_university_email, { has_university_email: undefined });
    });

    test("an unknown answer fails", () => {
      only("has_university_email", MESSAGES.has_university_email, { has_university_email: "maybe" });
    });

    test("yes with a valid address: true and the trimmed, lower-cased address", () => {
      const { errors, body } = validateForm(
        { ...VALID, has_university_email: "yes", university_email: "  Asha.Rao@Example.EDU  " }, COURSES
      );
      assert.deepEqual(errors, []);
      assert.equal(body.has_university_email, true);
      assert.equal(body.university_email, "asha.rao@example.edu");
    });

    for (const value of ["", "   ", undefined, "asha@", "asha.rao", "@example.edu", "asha rao@example.edu", "Asha <asha@example.edu>"]) {
      test(`yes with ${JSON.stringify(value)} fails`, () => {
        only("university_email", MESSAGES.university_email, {
          has_university_email: "yes", university_email: value,
        });
      });
    }

    test("no with a value still in the hidden field: false and no university_email key", () => {
      const { errors, body } = validateForm(
        { ...VALID, has_university_email: "no", university_email: "not an address" }, COURSES
      );
      assert.deepEqual(errors, []);
      assert.equal(body.has_university_email, false);
      assert.ok(!("university_email" in body));
    });

    test("the new fields sit after university_name and before degree_program", () => {
      const { body } = validateForm(
        { ...VALID, has_university_email: "yes", university_email: "asha.rao@example.edu" }, COURSES
      );
      assert.deepEqual(Object.keys(body).slice(2, 6), [
        "university_name", "has_university_email", "university_email", "degree_program",
      ]);
    });

    test("HAN-577: a graduate is not asked: no answer needed, false and no university_email key", () => {
      const { errors, body } = validateForm(
        { ...VALID, graduated: "yes", has_university_email: "", university_email: "" }, COURSES
      );
      assert.deepEqual(errors, []);
      assert.equal(body.has_university_email, false);
      assert.ok(!("university_email" in body));
    });

    test("HAN-577: a graduate's leftover answer is never sent or checked", () => {
      const { errors, body } = validateForm(
        { ...VALID, graduated: "yes", has_university_email: "yes", university_email: "not an address" }, COURSES
      );
      assert.deepEqual(errors, []);
      assert.equal(body.has_university_email, false);
      assert.ok(!("university_email" in body));
    });

    test("HAN-577: not graduated still needs an answer", () => {
      only("has_university_email", MESSAGES.has_university_email, { graduated: "no", has_university_email: "" });
    });

    test("HAN-577: graduated not chosen yet still needs an answer", () => {
      assert.deepEqual(errorsFor({ graduated: "", has_university_email: "" }).map((e) => e.field), [
        "graduated", "has_university_email",
      ]);
    });
  });

  describe("HAN-579: degree program Other", () => {
    test("a listed option is sent as chosen", () => {
      const { errors, body } = validateForm({ ...VALID, degree_program: "B.Tech" }, COURSES);
      assert.deepEqual(errors, []);
      assert.equal(body.degree_program, "B.Tech");
    });

    test("Other sends the trimmed typed text instead", () => {
      const { errors, body } = validateForm(
        { ...VALID, degree_program: DEGREE_OTHER, degree_program_other: "  B.Com  " }, COURSES
      );
      assert.deepEqual(errors, []);
      assert.equal(body.degree_program, "B.Com");
      assert.ok(!("degree_program_other" in body));
    });

    for (const value of ["", "   ", undefined, "B"]) {
      test(`Other with ${JSON.stringify(value)} fails`, () => {
        only("degree_program_other", MESSAGES.degree_program_other, {
          degree_program: DEGREE_OTHER, degree_program_other: value,
        });
      });
    }

    test("the placeholder fails on the select, not the text field", () => {
      only("degree_program", MESSAGES.degree_program, { degree_program: "", degree_program_other: "" });
    });

    test("text left in the hidden field is ignored for a listed option", () => {
      const { errors, body } = validateForm(
        { ...VALID, degree_program: "MCA", degree_program_other: "B.Com" }, COURSES
      );
      assert.deepEqual(errors, []);
      assert.equal(body.degree_program, "MCA");
    });
  });

  describe("HAN-578: university from the list", () => {
    const LIST = ["Amity University, Noida", "SRM University Delhi-NCR", "Shiv Nadar University (SNU)"];

    test("a listed name is sent as the list spells it", () => {
      const { errors, body } = validateForm(
        { ...VALID, university_name: "  amity  university,   noida " }, COURSES, LIST
      );
      assert.deepEqual(errors, []);
      assert.equal(body.university_name, "Amity University, Noida");
    });

    test("a name not on the list fails with its own message", () => {
      const errors = validateForm({ ...VALID, university_name: "Anna University" }, COURSES, LIST).errors;
      assert.deepEqual(errors, [{ field: "university_name", message: UNIVERSITY_NOT_LISTED }]);
    });

    test("nothing typed fails with the usual message", () => {
      const errors = validateForm({ ...VALID, university_name: "  " }, COURSES, LIST).errors;
      assert.deepEqual(errors, [{ field: "university_name", message: MESSAGES.university_name }]);
    });
  });

  test("errors come back in form order", () => {
    const { errors } = validateForm({ terms_accepted: false }, COURSES);
    assert.deepEqual(errors.map((e) => e.field), [
      "full_name", "contact_number", "graduated", "university_name", "has_university_email",
      "degree_program", "course_key", "terms_version", "terms_accepted",
    ]);
  });
});

describe("semester options follow the year", () => {
  for (const year of [1, 2, 3, 4, 5, 6]) {
    test(`year ${year} → ${2 * year - 1}, ${2 * year}`, () => {
      assert.deepEqual(semesterOptions(year), [2 * year - 1, 2 * year]);
      assert.deepEqual(semesterOptions(String(year)), [2 * year - 1, 2 * year]);
    });
  }
  for (const year of ["", "0", "7", null, undefined, "x"]) {
    test(`${JSON.stringify(year)} → none`, () => assert.deepEqual(semesterOptions(year), []));
  }
});

describe("JWT payload decoding (display only)", () => {
  const b64url = (text) =>
    Buffer.from(text, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const token = (payload) => `${b64url('{"alg":"RS256"}')}.${b64url(JSON.stringify(payload))}.sig`;

  test("reads email, name and exp", () => {
    const payload = { email: "asha.rao@gmail.com", name: "Asha Rao", exp: 1900000000 };
    assert.deepEqual(decodeJwtPayload(token(payload)), payload);
  });

  test("decodes a non-ASCII name as UTF-8", () => {
    const payload = { email: "j@example.com", name: "José Müller 李雷 😀" };
    assert.equal(decodeJwtPayload(token(payload)).name, "José Müller 李雷 😀");
  });

  test("handles a segment with missing padding", () => {
    for (const name of ["A", "Ab", "Abc", "Abcd"]) {
      const payload = { email: "a@b.co", name };
      const segment = token(payload).split(".")[1];
      assert.ok(!segment.includes("="));
      assert.deepEqual(decodeJwtPayload(token(payload)), payload);
    }
    // At least one of the cases above really needs padding.
    assert.ok(["A", "Ab", "Abc", "Abcd"].some((name) => b64url(JSON.stringify({ email: "a@b.co", name })).length % 4 !== 0));
  });

  test("handles base64url characters - and _", () => {
    // ">>>" and "???" encode to "Pj4-" and "Pz8_" in base64url.
    const payload = { email: "a@b.co", name: ">>>???" };
    assert.match(token(payload), /[-_]/);
    assert.deepEqual(decodeJwtPayload(token(payload)), payload);
  });

  for (const bad of ["", "abc", "a.!!!.c", "a." + b64url("not json") + ".c", null, undefined]) {
    test(`malformed ${JSON.stringify(bad)} → null`, () => assert.equal(decodeJwtPayload(bad), null));
  }
});

describe("expiry check before submit", () => {
  const now = 1_800_000_000_000;
  const nowS = now / 1000;
  test("an hour left is fine", () => assert.equal(isExpiring(nowS + 3600, now), false));
  test("61 s left is fine", () => assert.equal(isExpiring(nowS + 61, now), false));
  test("59 s left is expiring", () => assert.equal(isExpiring(nowS + 59, now), true));
  test("already expired", () => assert.equal(isExpiring(nowS - 1, now), true));
  test("no exp counts as expired", () => assert.equal(isExpiring(undefined, now), true));
});

test("the Classroom link selects the account", () => {
  assert.equal(
    classroomUrl("asha.rao+x@gmail.com"),
    "https://classroom.google.com/?authuser=asha.rao%2Bx%40gmail.com"
  );
});

describe("§5.4 response handling", () => {
  test("the timeout is 55 s", () => assert.equal(REQUEST_TIMEOUT_MS, 55000));

  test("200 → screen 3 with email and course name", () => {
    assert.deepEqual(
      responseAction({ status: 200, body: { result: "invited", email: "asha.rao@gmail.com", course_name: "Intro to AI" } }),
      { kind: "invited", email: "asha.rao@gmail.com", courseName: "Intro to AI" }
    );
  });

  test("200 with an unexpected body → generic error", () => {
    assert.deepEqual(responseAction({ status: 200, body: {} }), { kind: "form", message: GENERIC_ERROR });
  });

  test("422 with field → under that input", () => {
    const body = { error: { code: "VALIDATION_ERROR", message: MESSAGES.contact_number, field: "contact_number" } };
    assert.deepEqual(responseAction({ status: 422, body }), {
      kind: "field", field: "contact_number", message: MESSAGES.contact_number,
    });
  });

  test("422 without field → top of form", () => {
    const body = { error: { code: "VALIDATION_ERROR", message: "Please reload the page and try again." } };
    assert.deepEqual(responseAction({ status: 422, body }), {
      kind: "form", message: "Please reload the page and try again.",
    });
  });

  test("401 → back to sign-in with the message", () => {
    const body = { error: { code: "GOOGLE_AUTH_REQUIRED", message: EXPIRED_MESSAGE } };
    assert.deepEqual(responseAction({ status: 401, body }), { kind: "signin", message: EXPIRED_MESSAGE });
  });

  test("401 without a JSON body → back to sign-in", () => {
    assert.deepEqual(responseAction({ status: 401, body: undefined }), { kind: "signin", message: EXPIRED_MESSAGE });
  });

  test("503 → the message at the top of the form", () => {
    const message = "We couldn't send your invitation right now. Please try again in a few minutes.";
    const body = { error: { code: "ENROLLMENT_FAILED", message } };
    assert.deepEqual(responseAction({ status: 503, body }), { kind: "form", message });
  });

  for (const [label, result] of [
    ["429 (nginx HTML, not JSON)", { status: 429, body: undefined }],
    ["429 with JSON", { status: 429, body: { error: { message: "slow down" } } }],
    ["500", { status: 500, body: { error: { message: "boom" } } }],
    ["404", { status: 404, body: undefined }],
    ["non-JSON 200", { status: 200, body: undefined }],
    ["non-JSON 503", { status: 503, body: undefined }],
    ["network error", { failure: "network" }],
    ["timeout", { failure: "timeout" }],
  ]) {
    test(`${label} → generic error`, () => {
      assert.deepEqual(responseAction(result), { kind: "form", message: GENERIC_ERROR });
    });
  }
});

// Spec 02 (02-already-registered-spec.md) §6.4.

describe("spec 02: courseFromQuery", () => {
  test("a known key", () => assert.equal(courseFromQuery("?course=intro-to-ai", COURSES), "intro-to-ai"));
  test("a known key among other parameters", () => {
    assert.equal(courseFromQuery("?utm_source=qr&course=foundations-for-ai", COURSES), "foundations-for-ai");
  });
  test("no query string → null", () => assert.equal(courseFromQuery("", COURSES), null));
  test("missing course → null", () => assert.equal(courseFromQuery("?utm_source=qr", COURSES), null));
  test("empty value → null", () => assert.equal(courseFromQuery("?course=", COURSES), null));
  test("unknown key → null", () => assert.equal(courseFromQuery("?course=typo", COURSES), null));
  test("keys are case-sensitive", () => assert.equal(courseFromQuery("?course=Intro-To-AI", COURSES), null));
});

// Spec 04 (04-foundations-only-spec.md) §5.5: the page passes only the open
// courses, so a closed course's key is treated like an unknown one.
describe("spec 04: courseFromQuery with only Foundations for AI open", () => {
  const OPEN = ["foundations-for-ai"];
  test("the open key", () => {
    assert.equal(courseFromQuery("?course=foundations-for-ai", OPEN), "foundations-for-ai");
  });
  test("a closed course's key → null", () => assert.equal(courseFromQuery("?course=intro-to-ai", OPEN), null));
});

describe("spec 02 §5.4: lookupAction", () => {
  const DETAILS = { kind: "details" };

  test("the lookup timeout is 25 s", () => assert.equal(LOOKUP_TIMEOUT_MS, 25000));

  test("200 invited → screen 4 with email, course name and Join link", () => {
    const body = { result: "invited", email: "asha.rao@gmail.com", course_name: "Foundations for AI", join_url: JOIN_URL };
    assert.deepEqual(lookupAction({ status: 200, body }), {
      kind: "registered", email: "asha.rao@gmail.com", courseName: "Foundations for AI", joinUrl: JOIN_URL,
    });
  });

  test("200 form → screen 2", () => {
    assert.deepEqual(lookupAction({ status: 200, body: { result: "form" } }), DETAILS);
  });

  test("401 with a JSON body → screen 1 with its message", () => {
    const body = { error: { code: "GOOGLE_AUTH_REQUIRED", message: EXPIRED_MESSAGE } };
    assert.deepEqual(lookupAction({ status: 401, body }), { kind: "signin", message: EXPIRED_MESSAGE });
  });

  test("401 with another message → that message", () => {
    const body = { error: { code: "GOOGLE_AUTH_REQUIRED", message: "Sign in again, please." } };
    assert.deepEqual(lookupAction({ status: 401, body }), { kind: "signin", message: "Sign in again, please." });
  });

  test("401 without a JSON body → screen 1 with the expired message", () => {
    assert.deepEqual(lookupAction({ status: 401, body: undefined }), { kind: "signin", message: EXPIRED_MESSAGE });
  });

  test("the 401 handling matches responseAction's", () => {
    for (const body of [undefined, { error: { message: "x" } }, {}]) {
      assert.deepEqual(lookupAction({ status: 401, body }), responseAction({ status: 401, body }));
    }
  });

  for (const [label, result] of [
    ["422", { status: 422, body: { error: { code: "VALIDATION_ERROR", message: "Choose a course.", field: "course_key" } } }],
    ["429 (nginx HTML, not JSON)", { status: 429, body: undefined }],
    ["503", { status: 503, body: { error: { code: "ENROLLMENT_FAILED", message: "We couldn't…" } } }],
    ["500", { status: 500, body: { error: { message: "boom" } } }],
    ["404", { status: 404, body: undefined }],
    ["non-JSON 200", { status: 200, body: undefined }],
    ["network error", { failure: "network" }],
    ["timeout", { failure: "timeout" }],
    ["no result", undefined],
  ]) {
    test(`${label} → screen 2, no error`, () => assert.deepEqual(lookupAction(result), DETAILS));
  }

  for (const [label, body] of [
    ["invited without email", { result: "invited", course_name: "Intro to AI", join_url: JOIN_URL }],
    ["invited without course_name", { result: "invited", email: "a@b.co", join_url: JOIN_URL }],
    ["the old registered: true shape", { registered: true, email: "a@b.co", course_name: "Intro to AI" }],
    ["an empty object", {}],
    ["null", null],
    ["an array", []],
    ["the old submit response shape", { email: "a@b.co", course_name: "Intro to AI" }],
  ]) {
    test(`200 with an unexpected shape (${label}) → screen 2`, () => {
      assert.deepEqual(lookupAction({ status: 200, body }), DETAILS);
    });
  }
});

// Spec 03 (03-join-link-fallback-spec.md) §6.4.

describe("spec 03: withAuthuser", () => {
  test("a URL with a query string gets &authuser", () => {
    assert.equal(withAuthuser(JOIN_URL, EMAIL), `${JOIN_URL}&authuser=asha.rao%40gmail.com`);
  });
  test("a URL without a query string gets ?authuser", () => {
    assert.equal(
      withAuthuser("https://classroom.google.com/c/ODc1MzczMDcxNTAy", EMAIL),
      "https://classroom.google.com/c/ODc1MzczMDcxNTAy?authuser=asha.rao%40gmail.com"
    );
  });
  test("an email with + is encoded", () => {
    assert.equal(withAuthuser(JOIN_URL, "asha.rao+x@gmail.com"), `${JOIN_URL}&authuser=asha.rao%2Bx%40gmail.com`);
  });
});

describe("spec 03 §5.4: responseAction (register)", () => {
  const GENERIC = { kind: "form", message: GENERIC_ERROR };
  const ok = (body) => responseAction({ status: 200, body });

  test("200 invited → screen 3", () => {
    assert.deepEqual(ok({ result: "invited", email: EMAIL, course_name: COURSE }), {
      kind: "invited", email: EMAIL, courseName: COURSE,
    });
  });

  test("200 in_class → screen 5", () => {
    assert.deepEqual(ok({ result: "in_class", email: EMAIL, course_name: COURSE }), {
      kind: "in_class", email: EMAIL, courseName: COURSE,
    });
  });

  test("200 join_link with a join_url → screen 6", () => {
    assert.deepEqual(ok({ result: "join_link", email: EMAIL, course_name: COURSE, join_url: JOIN_URL }), {
      kind: "join_link", email: EMAIL, courseName: COURSE, joinUrl: JOIN_URL,
    });
  });

  for (const [label, body] of [
    ["join_link without join_url", { result: "join_link", email: EMAIL, course_name: COURSE }],
    ["join_link with a join_url on another host", { result: "join_link", email: EMAIL, course_name: COURSE, join_url: "https://evil.example/c/x" }],
    ["join_link with an http join_url", { result: "join_link", email: EMAIL, course_name: COURSE, join_url: "http://classroom.google.com/c/x" }],
    ["join_link with a non-string join_url", { result: "join_link", email: EMAIL, course_name: COURSE, join_url: 1 }],
    ["a 200 without result", { email: EMAIL, course_name: COURSE }],
    ["an unknown result", { result: "enrolled", email: EMAIL, course_name: COURSE }],
    ["form (lookup only)", { result: "form" }],
    ["in_class without email", { result: "in_class", course_name: COURSE }],
    ["invited without course_name", { result: "invited", email: EMAIL }],
    ["a result that is an Object property", { result: "toString", email: EMAIL, course_name: COURSE }],
    ["null", null],
  ]) {
    test(`200 malformed (${label}) → generic error`, () => assert.deepEqual(ok(body), GENERIC));
  }
});

describe("spec 03 §5.4: in_class with class_url (both actions)", () => {
  const CLASS_URL = "https://classroom.google.com/c/ODc1MzczMDcxNTAy";
  const IN_CLASS = { kind: "in_class", email: EMAIL, courseName: COURSE };
  const body = (extra) => ({ result: "in_class", email: EMAIL, course_name: COURSE, ...extra });

  for (const [name, action] of [["responseAction", responseAction], ["lookupAction", lookupAction]]) {
    test(`${name}: a valid class_url → classUrl`, () => {
      assert.deepEqual(action({ status: 200, body: body({ class_url: CLASS_URL }) }), { ...IN_CLASS, classUrl: CLASS_URL });
    });

    for (const [label, extra] of [
      ["without class_url", {}],
      ["class_url on another host", { class_url: "https://evil.example/c/x" }],
      ["class_url on a lookalike host", { class_url: "https://classroom.google.com.evil.example/c/x" }],
      ["class_url that is Classroom's home page", { class_url: "https://classroom.google.com/" }],
      ["an http class_url", { class_url: "http://classroom.google.com/c/x" }],
      ["a non-string class_url", { class_url: 1 }],
    ]) {
      test(`${name}: ${label} → screen 5 without classUrl, not malformed`, () => {
        assert.deepEqual(action({ status: 200, body: body(extra) }), IN_CLASS);
      });
    }
  }
});

describe("spec 03 §5.4: lookupAction", () => {
  const DETAILS = { kind: "details" };
  const ok = (body) => lookupAction({ status: 200, body });

  test("200 form → screen 2", () => assert.deepEqual(ok({ result: "form" }), DETAILS));

  test("200 in_class → screen 5", () => {
    assert.deepEqual(ok({ result: "in_class", email: EMAIL, course_name: COURSE }), {
      kind: "in_class", email: EMAIL, courseName: COURSE,
    });
  });

  test("200 invited with a join_url → screen 4 with its Join line", () => {
    assert.deepEqual(ok({ result: "invited", email: EMAIL, course_name: COURSE, join_url: JOIN_URL }), {
      kind: "registered", email: EMAIL, courseName: COURSE, joinUrl: JOIN_URL,
    });
  });

  test("200 join_link with a join_url → screen 6", () => {
    assert.deepEqual(ok({ result: "join_link", email: EMAIL, course_name: COURSE, join_url: JOIN_URL }), {
      kind: "join_link", email: EMAIL, courseName: COURSE, joinUrl: JOIN_URL,
    });
  });

  test("401 → screen 1 with the message", () => {
    assert.deepEqual(lookupAction({ status: 401, body: undefined }), { kind: "signin", message: EXPIRED_MESSAGE });
  });

  for (const [label, body] of [
    ["an unknown result", { result: "enrolled", email: EMAIL, course_name: COURSE }],
    ["invited without join_url", { result: "invited", email: EMAIL, course_name: COURSE }],
    ["invited with a join_url on another host", { result: "invited", email: EMAIL, course_name: COURSE, join_url: "https://evil.example/c/x" }],
    ["join_link without join_url", { result: "join_link", email: EMAIL, course_name: COURSE }],
    ["join_link with a join_url on another host", { result: "join_link", email: EMAIL, course_name: COURSE, join_url: "https://classroom.google.com.evil.example/" }],
    ["in_class without email", { result: "in_class", course_name: COURSE }],
    ["join_link without course_name", { result: "join_link", email: EMAIL, join_url: JOIN_URL }],
    ["no result", { email: EMAIL, course_name: COURSE }],
  ]) {
    test(`200 malformed (${label}) → screen 2, no error`, () => assert.deepEqual(ok(body), DETAILS));
  }

  for (const [label, result] of [
    ["503", { status: 503, body: { error: { code: "ENROLLMENT_FAILED", message: "We couldn't…" } } }],
    ["network error", { failure: "network" }],
    ["timeout", { failure: "timeout" }],
  ]) {
    test(`${label} → screen 2, no error`, () => assert.deepEqual(lookupAction(result), DETAILS));
  }
});

describe("HAN-578: university search", () => {
  const LIST = [
    "Amity University, Noida",
    "Jaypee Institute of Information Technology (JIIT)",
    "SRM University Delhi-NCR",
    "Sharda University",
  ];

  test("nothing typed shows every name", () => {
    assert.deepEqual(matchUniversities("", LIST), LIST);
    assert.deepEqual(matchUniversities("  ", LIST), LIST);
  });

  test("matching ignores case and starts at any word", () => {
    assert.deepEqual(matchUniversities("del", LIST), ["SRM University Delhi-NCR"]);
    assert.deepEqual(matchUniversities("SHAR", LIST), ["Sharda University"]);
    assert.deepEqual(matchUniversities("jiit", LIST), ["Jaypee Institute of Information Technology (JIIT)"]);
    assert.deepEqual(matchUniversities("univ", LIST), [
      "Amity University, Noida", "SRM University Delhi-NCR", "Sharda University",
    ]);
  });

  test("the middle of a word does not match", () => {
    assert.deepEqual(matchUniversities("arda", LIST), []);
    assert.deepEqual(matchUniversities("zzz", LIST), []);
  });

  test("findUniversity returns the list's spelling, or null", () => {
    assert.equal(findUniversity("sharda  UNIVERSITY", LIST), "Sharda University");
    assert.equal(findUniversity("Sharda", LIST), null);
  });
});
