/* Hanku — site behavior: mobile nav, accordions, back-to-top. */
(function () {
  "use strict";

  /* Mobile navigation ---------------------------------------------------- */
  var toggle = document.querySelector(".nav-toggle");
  var nav = document.getElementById("primary-nav");

  if (toggle && nav) {
    toggle.addEventListener("click", function () {
      var open = nav.classList.toggle("is-open");
      toggle.setAttribute("aria-expanded", String(open));
    });

    // Collapse when a link is followed or the viewport grows past the breakpoint.
    nav.addEventListener("click", function (e) {
      if (e.target.closest("a")) {
        nav.classList.remove("is-open");
        toggle.setAttribute("aria-expanded", "false");
      }
    });

    window.addEventListener("resize", function () {
      if (window.innerWidth > 1200) {
        nav.classList.remove("is-open");
        toggle.setAttribute("aria-expanded", "false");
      }
    });
  }

  /* Accordions ----------------------------------------------------------- */
  document.querySelectorAll(".accordion__trigger").forEach(function (trigger) {
    var panel = document.getElementById(trigger.getAttribute("aria-controls"));
    if (!panel) return;

    trigger.addEventListener("click", function () {
      var open = trigger.getAttribute("aria-expanded") === "true";
      trigger.setAttribute("aria-expanded", String(!open));
      panel.classList.toggle("is-open", !open);
    });
  });

  /* Payment reference ------------------------------------------------------
     Stripe and Razorpay each append their own identifier to the success URL.
     Show whichever is present and attach it to the Classroom form, so the
     submission can be matched to the payment. Absent on a direct visit, which
     is fine — the banner simply stays hidden. */
  var refBox = document.getElementById("payment-ref");
  if (refBox) {
    var params = new URLSearchParams(window.location.search);
    var keys = [
      "razorpay_payment_id",    // Razorpay Payment Pages / Links
      "razorpay_payment_link_id",
      "razorpay_order_id",
      "session_id",             // Stripe Checkout
      "payment_id",
      "reference"
    ];

    for (var i = 0; i < keys.length; i++) {
      var value = params.get(keys[i]);
      // Identifiers only: never reflect arbitrary text from the URL.
      if (!value || !/^[A-Za-z0-9_-]{6,128}$/.test(value)) continue;

      document.getElementById("payment-ref-value").textContent = value;
      refBox.hidden = false;

      var field = document.getElementById("payment-reference-field");
      if (field) field.value = keys[i] + "=" + value;
      break;
    }
  }

  /* Back to top ---------------------------------------------------------- */
  var toTop = document.querySelector(".to-top");
  if (toTop) {
    var sync = function () {
      toTop.classList.toggle("is-visible", window.scrollY > 600);
    };
    window.addEventListener("scroll", sync, { passive: true });
    sync();

    toTop.addEventListener("click", function () {
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  }
})();
