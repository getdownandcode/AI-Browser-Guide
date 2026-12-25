/** Chrome can expose an opener's temporary blank document as already complete. */
export function isInitialBlankDocument(url?: string): boolean {
  return !url || url === "about:blank";
}

export function canReadTabDocument(
  tab: { url?: string; pendingUrl?: string; status?: string },
  awaitingInitialPopup: boolean,
): boolean {
  return tab.status !== "loading" && !tab.pendingUrl &&
    (!awaitingInitialPopup || !isInitialBlankDocument(tab.url));
}

/** Active tabs are per-window; only the focused browser window can advance a task. */
export async function resolveFocusedTabId(
  getFocusedWindow: () => Promise<{ id?: number; focused: boolean }>,
  getActiveTab: (windowId: number) => Promise<{ id?: number } | undefined>,
): Promise<number | null> {
  try {
    const window = await getFocusedWindow();
    if (!window.focused || window.id === undefined) return null;
    const tab = await getActiveTab(window.id);
    const latest = await getFocusedWindow();
    return latest.focused && latest.id === window.id ? tab?.id ?? null : null;
  } catch {
    return null;
  }
}
