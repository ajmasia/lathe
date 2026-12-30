// lathe's project page: the language and theme switches, the section being read, back to top, copy buttons, and the
// diagrams kept still for a reader who asks for reduced motion. It reads and writes nothing but the reader's choice of
// language and theme, kept in this browser.

(function () {
  var root = document.documentElement;
  var key = "lathe-site-lang";
  var themeKey = "lathe-site-theme";
  var themes = ["system", "light", "dark"];
  // The accessible name holds the word the button shows.
  var themeNames = {
    en: { system: "Theme: Auto", light: "Theme: Light", dark: "Theme: Dark" },
    es: { system: "Tema: Auto", light: "Tema: Claro", dark: "Tema: Oscuro" },
  };
  var current;

  function saved(name) {
    try {
      return localStorage.getItem(name || key);
    } catch (e) {
      return null;
    }
  }

  function keep(value, name) {
    try {
      localStorage.setItem(name || key, value);
    } catch (e) {
      // A browser that keeps nothing (a file opened from disk, a private window) still switches.
    }
  }

  // The theme in use, read once from the browser and then kept here, so a browser that keeps nothing still cycles.
  function chosenTheme() {
    if (current === undefined) {
      var theme = saved(themeKey);

      current = themes.indexOf(theme) >= 0 ? theme : "system";
    }

    return current;
  }

  // The theme the reader chose wins over the system's; the stylesheet picks the logos from it.
  function applyTheme(theme) {
    current = theme;

    if (theme === "system") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", theme);

    var button = document.querySelector("button.theme");

    if (button) {
      button.setAttribute("data-state", theme);
      button.setAttribute("aria-label", themeNames[root.lang === "es" ? "es" : "en"][theme]);
      button.title = button.getAttribute("aria-label");
    }
  }

  // Before the page paints: the head loads this script, so the chosen theme is set before anything shows.
  applyTheme(chosenTheme());

  function show(lang) {
    root.classList.toggle("es", lang === "es");
    root.lang = lang;

    var buttons = document.querySelectorAll(".lang button");

    for (var i = 0; i < buttons.length; i++) buttons[i].setAttribute("aria-pressed", String(buttons[i].getAttribute("data-lang") === lang));

    document.title = lang === "es" ? "lathe: un arnés para agentes de código" : "lathe: a harness for coding agents";

    applyTheme(chosenTheme());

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

    root.classList.add("js");

    var theme = document.querySelector("button.theme");

    if (theme)
      theme.addEventListener("click", function () {
        var next = themes[(themes.indexOf(chosenTheme()) + 1) % themes.length];

        keep(next, themeKey);
        applyTheme(next);
      });

    markSection();
    backToTop();
    copyButtons();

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

  // The header's links and the table of contents mark the section being read: the last one whose top has passed a
  // quarter of the window, the last section once the page's end is reached, and none above the first.
  function markSection() {
    var sections = document.querySelectorAll("main section[id]");
    var links = document.querySelectorAll("header.top nav a, nav.toc a");
    var queued = false;

    if (sections.length === 0) return;

    function mark() {
      queued = false;

      var line = window.innerHeight / 4;
      var end = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
      var id = end ? sections[sections.length - 1].id : null;

      if (!end) for (var i = 0; i < sections.length; i++) if (sections[i].getBoundingClientRect().top <= line) id = sections[i].id;

      for (var j = 0; j < links.length; j++) {
        if (id && links[j].getAttribute("href") === "#" + id) links[j].setAttribute("aria-current", "true");
        else links[j].removeAttribute("aria-current");
      }
    }

    function queue() {
      if (queued) return;

      queued = true;
      window.requestAnimationFrame(mark);
    }

    mark();
    window.addEventListener("scroll", queue, { passive: true });
    window.addEventListener("resize", queue);
  }

  // Back to top shows once the first screen is passed.
  function backToTop() {
    var link = document.querySelector("a.to-top");

    if (!link) return;

    function place() {
      link.classList.toggle("shown", window.scrollY > window.innerHeight);
    }

    place();
    window.addEventListener("scroll", place, { passive: true });
  }

  // A copy button on every code block, where the browser can copy.
  function copyButtons() {
    if (!navigator.clipboard || !window.isSecureContext) return;

    var blocks = document.querySelectorAll("pre");

    for (var i = 0; i < blocks.length; i++) {
      var pre = blocks[i];
      var box = document.createElement("div");

      box.className = "code" + (pre.classList.contains("t") ? " t" : "") + (pre.classList.contains("install") ? " install" : "");

      if (pre.hasAttribute("lang")) {
        box.setAttribute("lang", pre.getAttribute("lang"));
        pre.classList.remove("t");
        pre.removeAttribute("lang");
      }

      pre.parentNode.insertBefore(box, pre);
      box.appendChild(pre);
      box.appendChild(copyButton(pre));
    }
  }

  function copyButton(pre) {
    var button = document.createElement("button");

    button.type = "button";
    button.className = "copy";

    var words = [
      ["s-copy", "en", "Copy"],
      ["s-copy", "es", "Copiar"],
      ["s-done", "en", "Copied"],
      ["s-done", "es", "Copiado"],
    ];

    for (var i = 0; i < words.length; i++) {
      var span = document.createElement("span");

      span.className = words[i][0] + " t";
      span.setAttribute("lang", words[i][1]);
      span.textContent = words[i][2];
      button.appendChild(span);
    }

    button.addEventListener("click", function () {
      navigator.clipboard.writeText(pre.innerText.trim()).then(
        function () {
          button.classList.add("done");
          setTimeout(function () {
            button.classList.remove("done");
          }, 2000);
        },
        function () {
          // Copying refused (a permission the browser keeps): the code is selected, for the reader to copy.
          var range = document.createRange();

          range.selectNodeContents(pre);
          window.getSelection().removeAllRanges();
          window.getSelection().addRange(range);
        },
      );
    });

    return button;
  }
})();
