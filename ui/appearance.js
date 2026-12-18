"use strict";

const themeIds = ["oat", "sea"];
const themeKey = "pi-workbench.theme";
function applyTheme(theme) {
  document.documentElement.dataset.theme = themeIds.includes(theme) ? theme : "oat";
}
try { applyTheme(localStorage.getItem(themeKey)); } catch { applyTheme("oat"); }
