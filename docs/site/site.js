// lathe's project page: the language and theme switches, the section being read, back to top, copy buttons, and the
// diagrams kept still for a reader who asks for reduced motion. It reads and writes nothing but the reader's choice of
// language and theme, kept in this browser.

(function () {
  var root = document.documentElement;
  var key = "lathe-site-lang";
  var themeKey = "lathe-site-theme";
  var motionKey = "lathe-site-motion";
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
    headerOnScroll();
    guideLinks();

    // SMIL animations ignore the CSS media query: pause them when the reader asks for reduced motion or pauses the page.
    var still = window.matchMedia("(prefers-reduced-motion: reduce)");
    var pause = document.querySelector("button.pause");
    var paused = saved(motionKey) === "paused";

    function settle() {
      var stop = still.matches || paused;
      var svgs = document.querySelectorAll("figure.flow svg");

      root.classList.toggle("paused", paused);

      if (pause) pause.setAttribute("aria-pressed", paused ? "true" : "false");

      for (var j = 0; j < svgs.length; j++)
        if (stop) svgs[j].pauseAnimations();
        else svgs[j].unpauseAnimations();
    }

    settle();

    if (still.addEventListener) still.addEventListener("change", settle);

    if (pause)
      pause.addEventListener("click", function () {
        paused = !paused;
        keep(paused ? "paused" : "moving", motionKey);
        settle();
      });

    spotlight(still);
    cardLights();
  });

  // Once the page scrolls the header blurs what passes under it and shows its line, filled with the share read.
  function headerOnScroll() {
    var queued = false;

    function place() {
      queued = false;

      var room = document.documentElement.scrollHeight - window.innerHeight;

      root.classList.toggle("scrolled", window.scrollY > 4);
      root.style.setProperty("--read", room > 0 ? String(Math.min(1, window.scrollY / room)) : "0");
    }

    function queue() {
      if (queued) return;

      queued = true;
      window.requestAnimationFrame(place);
    }

    place();
    window.addEventListener("scroll", queue, { passive: true });
    window.addEventListener("resize", queue);

    // The page's height changes with a guide opened, a language switched or a resize: the share read follows it.
    if ("ResizeObserver" in window) new ResizeObserver(queue).observe(document.body);

    // The glow starts under the header, whatever its height: links at the top are drawn on the grid alone.
    var header = document.querySelector("header.top");

    if (!header) return;

    // Measured now, before a guide is opened from the address, then kept as the header changes height.
    function measure() {
      root.style.setProperty("--header-h", header.offsetHeight + "px");
    }

    measure();

    if ("ResizeObserver" in window) new ResizeObserver(measure).observe(header);
  }

  // A guide has its own link: opening one puts its # in the address, and a link with it opens that guide. Only a
  // guide the reader opens changes the address, never the one open when the page loads.
  function guideLinks() {
    var guides = document.querySelectorAll("details[name='guide'][id]");
    var chosen = null;

    // A guide below the reader's view is brought to it: under the sticky header counts as out of view.
    function bringIntoView(guide) {
      var header = document.querySelector("header.top");
      var top = guide.getBoundingClientRect().top;

      if (top < (header ? header.offsetHeight : 0)) guide.scrollIntoView({ block: "start" });
    }

    // Opened from its #: the guide open above it closes after the jump has started, so the guide is placed again.
    function openFromHash() {
      var target = location.hash ? document.getElementById(location.hash.slice(1)) : null;

      if (!target || target.tagName !== "DETAILS") return;

      target.open = true;
      window.requestAnimationFrame(function () {
        target.scrollIntoView({ block: "start" });
      });
    }

    for (var i = 0; i < guides.length; i++) {
      guides[i].querySelector("summary").addEventListener("click", function (event) {
        chosen = event.currentTarget.parentNode;
      });

      guides[i].addEventListener("toggle", function (event) {
        var guide = event.currentTarget;

        if (guide !== chosen || !guide.open) return;

        chosen = null;

        if (location.hash !== "#" + guide.id) history.replaceState(null, "", "#" + guide.id);

        // The guide open before closes above it and the page moves up: its title is brought back into view.
        window.requestAnimationFrame(function () {
          bringIntoView(guide);
        });
      });
    }

    // A link to where the address already is brings no hashchange and no :target flash: it opens the guide again
    // and flashes the place it lands on.
    document.addEventListener("click", function (event) {
      var link = event.target.closest ? event.target.closest('a[href^="#"]') : null;

      if (!link || link.getAttribute("href") !== location.hash) return;

      openFromHash();
      flash(document.getElementById(location.hash.slice(1)));
    });

    openFromHash();
    window.addEventListener("hashchange", function () {
      // A jump that changes the address flashes by :target: a class left by a repeated jump would outrank it.
      var last = document.querySelector(".landed");

      if (last) last.classList.remove("landed");

      openFromHash();
    });
  }

  // The landing flash again, by a class: what :target cannot restart.
  function flash(target) {
    if (!target) return;

    var mark =
      target.tagName === "SECTION" ? target.querySelector("h2") : target.tagName === "DETAILS" ? target.querySelector("summary") : target;

    if (!mark) return;

    // The class stays until the next flash: taken off, the :target rule would take over and flash a second time.
    var last = document.querySelector(".landed");

    if (last) last.classList.remove("landed");

    void mark.offsetWidth;
    mark.classList.add("landed");
  }

  // The spotlight follows a fine pointer with a little inertia; none on a touch screen, with reduced motion or paused.
  function spotlight(still) {
    if (window.matchMedia("(pointer: coarse)").matches) return;

    var spot = document.createElement("div");
    var at = { x: 0, y: 0 };
    var to = { x: 0, y: 0 };
    var running = false;

    spot.className = "spot";
    spot.setAttribute("aria-hidden", "true");
    document.body.appendChild(spot);

    function step() {
      at.x += (to.x - at.x) * 0.15;
      at.y += (to.y - at.y) * 0.15;
      spot.style.setProperty("--mx", at.x + "px");
      spot.style.setProperty("--my", at.y + "px");
      spot.style.setProperty("--sy", -(window.scrollY % 22) + "px");
      running = Math.abs(to.x - at.x) + Math.abs(to.y - at.y) > 0.5;

      if (running) window.requestAnimationFrame(step);
    }

    document.addEventListener("pointermove", function (event) {
      if (event.pointerType !== "mouse" || still.matches || root.classList.contains("paused")) return;

      to.x = event.clientX;
      to.y = event.clientY;

      if (!spot.classList.contains("on")) {
        at.x = to.x;
        at.y = to.y;
        spot.classList.add("on");
      }

      if (!running) {
        running = true;
        window.requestAnimationFrame(step);
      }
    });

    document.documentElement.addEventListener("pointerleave", function () {
      spot.classList.remove("on");
    });

    // Reduced motion turned on, or the page paused, while it shows: it goes, rather than freeze away from the pointer.
    function off() {
      if (still.matches || root.classList.contains("paused")) spot.classList.remove("on");
    }

    if (still.addEventListener) still.addEventListener("change", off);

    document.addEventListener("click", function (event) {
      if (event.target.closest && event.target.closest("button.pause")) off();
    });

    window.addEventListener(
      "scroll",
      function () {
        spot.style.setProperty("--sy", -(window.scrollY % 22) + "px");
      },
      { passive: true },
    );
  }

  // A card's border lights around the pointer: where it is, set on the card the pointer is over.
  function cardLights() {
    var cards = document.querySelectorAll(".card");

    for (var i = 0; i < cards.length; i++)
      cards[i].addEventListener("pointermove", function (event) {
        var card = event.currentTarget;
        var box = card.getBoundingClientRect();

        card.style.setProperty("--cx", event.clientX - box.left + "px");
        card.style.setProperty("--cy", event.clientY - box.top + "px");
      });
  }

  // The header's links and the table of contents mark the section being read: the one just reached through a link
  // while its heading stays in the window's top half; else the last whose top has passed the marking line, a quarter
  // of the window that moves down over the page's last screen; none above the first.
  function markSection() {
    var sections = document.querySelectorAll("main section[id]");
    var links = document.querySelectorAll("header.top nav a, nav.toc a");
    var row = document.querySelector("header.top nav");
    var queued = false;
    var shown = null;

    if (sections.length === 0) return;

    function reached() {
      var target = location.hash ? document.getElementById(location.hash.slice(1)) : null;

      if (!target || target.tagName !== "SECTION") return null;

      var top = target.getBoundingClientRect().top;

      return top >= -10 && top <= window.innerHeight / 2 ? target.id : null;
    }

    function mark() {
      queued = false;

      // Over the page's last screen the line moves down with the scroll left, so the last sections each get a turn.
      var left = document.documentElement.scrollHeight - window.scrollY - window.innerHeight;
      var last = Math.max(0, Math.min(1, 1 - left / window.innerHeight));
      var line = window.innerHeight / 4 + last * (window.innerHeight * 0.7);
      var id = reached();

      if (!id) for (var i = 0; i < sections.length; i++) if (sections[i].getBoundingClientRect().top <= line) id = sections[i].id;

      if (id === shown) return;

      shown = id;

      for (var j = 0; j < links.length; j++) {
        if (id && links[j].getAttribute("href") === "#" + id) links[j].setAttribute("aria-current", "true");
        else links[j].removeAttribute("aria-current");
      }

      showInRow(row && id ? row.querySelector('a[href="#' + id + '"]') : null);
    }

    // On a phone the header's links scroll sideways: the marked one is brought into the row's view.
    function showInRow(link) {
      if (!link || row.scrollWidth <= row.clientWidth) return;

      var box = row.getBoundingClientRect();
      var at = link.getBoundingClientRect();

      row.scrollLeft += at.left - box.left - (box.width - at.width) / 2;
    }

    function queue() {
      if (queued) return;

      queued = true;
      window.requestAnimationFrame(mark);
    }

    mark();
    window.addEventListener("scroll", queue, { passive: true });
    window.addEventListener("resize", queue);
    window.addEventListener("hashchange", queue);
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

  // What a copy did, told to a screen reader through a polite live region.
  function say(text) {
    var region = document.getElementById("copy-status");

    if (!region) {
      region = document.createElement("p");
      region.id = "copy-status";
      region.className = "sr";
      region.setAttribute("aria-live", "polite");
      document.body.appendChild(region);
    }

    region.textContent = "";
    setTimeout(function () {
      region.textContent = text;
    }, 50);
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
          say(root.lang === "es" ? "Copiado" : "Copied");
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
          say(root.lang === "es" ? "Código seleccionado: cópialo con el teclado" : "Code selected: copy it with the keyboard");
        },
      );
    });

    return button;
  }
})();
