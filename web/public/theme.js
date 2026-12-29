// applies the saved or the system theme, and the language, before the first paint (no flash). A file, not an inline
// script, so the page's Content-Security-Policy can allow scripts from the board only.
(() => {
  let t = localStorage.getItem("theme");
  if (t !== "light" && t !== "dark") t = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  document.documentElement.dataset.theme = t;
  const l = localStorage.getItem("lang");
  document.documentElement.lang = l === "es" || l === "en" ? l : navigator.language.toLowerCase().startsWith("es") ? "es" : "en";
})();
