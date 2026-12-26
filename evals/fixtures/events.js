window.__evalEvents = [];
window.record = (type, target, detail = null) => {
  window.__evalEvents.push({ type, target, detail, ts: Date.now() });
};
