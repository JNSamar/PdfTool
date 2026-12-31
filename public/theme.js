(function () {
  var STORAGE_KEY = "pdftk.theme";
  var SUN_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="12" cy="12" r="4"></circle>' +
    '<path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"></path>' +
    "</svg>";
  var MOON_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path>' +
    "</svg>";

  function currentTheme() {
    return document.documentElement.dataset.theme === "light" ? "light" : "dark";
  }

  function applyTheme(theme, persist) {
    var next = theme === "light" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    if (persist) {
      try {
        window.localStorage.setItem(STORAGE_KEY, next);
      } catch (_) {}
    }
    var btn = document.getElementById("pdftk-theme-toggle");
    if (btn) {
      var toLight = next === "dark";
      btn.setAttribute("aria-label", toLight ? "Switch to light theme" : "Switch to dark theme");
      btn.setAttribute("title", toLight ? "Switch to light theme" : "Switch to dark theme");
      btn.setAttribute("aria-pressed", next === "light" ? "true" : "false");
      btn.innerHTML =
        (toLight ? SUN_ICON : MOON_ICON) +
        '<span class="pdftk-theme-label">' +
        (toLight ? "Light" : "Dark") +
        "</span>";
    }
  }

  var btn = document.getElementById("pdftk-theme-toggle");
  if (btn) {
    btn.addEventListener("click", function () {
      applyTheme(currentTheme() === "dark" ? "light" : "dark", true);
    });
  }
  applyTheme(currentTheme(), false);
})();
