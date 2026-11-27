const { ipcRenderer } = require("electron");

function watchVerificationDialog() {
  let previous = false;

  function reportVisibility() {
    const dialogs = document.querySelectorAll(".account-container > .account-container-content");
    const pending = Array.from(dialogs).some((dialog) => dialog.checkVisibility({
      opacityProperty: true,
      visibilityProperty: true
    }));
    if (pending === previous) return;
    previous = pending;
    ipcRenderer.send("creator-verification-pending", pending);
  }

  const observer = new MutationObserver(reportVisibility);
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["class", "style", "hidden"]
  });
  document.addEventListener("transitionend", reportVisibility, true);
  reportVisibility();
}

if (process.isMainFrame && location.origin === "https://creator.douyin.com") {
  window.addEventListener("DOMContentLoaded", watchVerificationDialog, { once: true });
}
