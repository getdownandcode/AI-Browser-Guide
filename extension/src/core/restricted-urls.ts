/**
 * Restricted-page detector for Chrome tabs where our content script cannot safely run.
 * Pure TypeScript (no chrome.* or DOM APIs) so it can be unit-tested with node:test.
 */

const CHROME_WEB_STORE_HOST = "chromewebstore.google.com";
const OLD_CHROME_WEB_STORE_HOST = "chrome.google.com";
const OLD_CHROME_WEB_STORE_PATH = "/webstore";

/**
 * Returns true when the URL must be rejected with "unsupported_page":
 * chrome://, chrome-extension://, about:, file://, other non-web schemes,
 * Chrome Web Store pages, PDF files/viewer pages, and empty/unparseable URLs.
 */
export function isRestrictedUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) {
    return true;
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return true;
  }

  // Only ordinary http(s) pages can be operated on. This also rejects chrome://,
  // chrome-extension://, about:, file://, data:, javascript:, view-source:, etc.
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return true;
  }

  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (hostname === CHROME_WEB_STORE_HOST) {
    return true;
  }

  const pathname = url.pathname.toLowerCase();
  if (
    hostname === OLD_CHROME_WEB_STORE_HOST &&
    (pathname === OLD_CHROME_WEB_STORE_PATH ||
      pathname.startsWith(`${OLD_CHROME_WEB_STORE_PATH}/`))
  ) {
    return true;
  }

  // PDFs open in Chrome's built-in PDF viewer, which content scripts cannot drive.
  if (pathname.endsWith(".pdf")) {
    return true;
  }

  return false;
}
