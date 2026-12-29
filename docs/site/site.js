// lathe's project page: the language switch, and the diagrams kept still for a reader who asks for reduced motion.
// It reads and writes nothing but the reader's choice of language, kept in this browser.

(function () {
  var root = document.documentElement;
  var key = "lathe-site-lang";

  function saved() {
    try {
      return localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  function keep(lang) {
    try {
      localStorage.setItem(key, lang);
    } catch (e) {
      // A browser that keeps nothing (a file opened from disk, a private window) still switches.
    }
  }

  function show(lang) {
    root.classList.toggle("es", lang === "es");
    root.lang = lang;

    var buttons = document.querySelectorAll(".lang button");

    for (var i = 0; i < buttons.length; i++)
      buttons[i].setAttribute("aria-pressed", String(buttons[i].getAttribute("data-lang") === lang));

    document.title = lang === "es" ? "lathe: un arnés para agentes de código" : "lathe: a harness for coding agents";

    // Text that CSS cannot switch (a diagram's title, an aria-label) keeps both languages in data attributes.
    var named = document.querySelectorAll("[data-en]");

    for (var j = 0; j < named.length; j++) {
      var text = named[j].getAttribute("data-" + lang);

      if (named[j].hasAttribute("aria-label")) named[j].setAttribute("aria-label", text);
      else named[j].textContent = text;
    }
  }

  var first = saved() || ((navigator.language || "en").toLowerCase().indexOf("es") === 0 ? "es" : "en");

  show(first);

  document.addEventListener("DOMContentLoaded", function () {
    show(root.classList.contains("es") ? "es" : "en");

    var buttons = document.querySelectorAll(".lang button");

    for (var i = 0; i < buttons.length; i++)
      buttons[i].addEventListener("click", function (event) {
        var lang = event.currentTarget.getAttribute("data-lang");

        show(lang);
        keep(lang);
      });

    // SMIL animations ignore the CSS media query: pause them when the reader asks for reduced motion.
    var still = window.matchMedia("(prefers-reduced-motion: reduce)");

    function settle() {
      var svgs = document.querySelectorAll("figure.flow svg");

      for (var j = 0; j < svgs.length; j++)
        if (still.matches) svgs[j].pauseAnimations();
        else svgs[j].unpauseAnimations();
    }

    settle();

    if (still.addEventListener) still.addEventListener("change", settle);
  });
})();
