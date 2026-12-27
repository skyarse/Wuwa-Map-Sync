((key, origin) => {
  if (location.origin !== origin || window !== window.top || window.companionApply) return;
  let previous;
  const read = () => {
    const raw = localStorage.getItem(key);
    if (raw !== previous) {
      MapChannel.postMessage(JSON.stringify(raw));
      previous = raw;
    }
  };
  window.companionRead = () => {
    if (location.origin !== origin) return false;
    try {
      previous = localStorage.getItem(key);
      return previous;
    } catch { return false; }
  };
  window.companionApply = (expected, next) => {
    if (location.origin !== origin || localStorage.getItem(key) !== expected) {
      read();
      return false;
    }
    localStorage.setItem(key, next);
    read();
    return true;
  };
  window.addEventListener("storage", read);
  window.addEventListener("pagehide", read);
  document.addEventListener("visibilitychange", read);
  setInterval(read, 2000);
  read();
})
