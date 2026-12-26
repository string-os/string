import type http from 'http';

// The daemon has no login, so the loopback bind is its only wall, and a web page
// opened in the user's own browser is already behind it. These checks keep pages out:
//  - Origin: browsers add it to every cross-origin call that can carry a header or
//    a body. The CLI, the MCP clients and @string-os/client never send it.
//  - Sec-Fetch-Site: covers what browsers send without an Origin (images, links).
//  - Host: a page can point its own domain at 127.0.0.1 (DNS rebinding). The browser
//    then sees one origin and adds neither header, but Host still names that domain.
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

/** Why this request must be refused before any route sees it, or null. */
export function refuseRequest(req: Pick<http.IncomingMessage, 'headers' | 'url'>): string | null {
  const { origin, host } = req.headers;
  const site = req.headers['sec-fetch-site'];
  if (origin !== undefined) return 'requests from web pages are not accepted (Origin header present)';
  if (site !== undefined && site !== 'none') return 'requests from web pages are not accepted (Sec-Fetch-Site header present)';
  // A webhook URL holds its own secret, and its caller may come through a forwarder
  // that keeps an outside Host name.
  // Read the path as the router does: "/webhook/../exec" is /exec.
  if (!URL.canParse(req.url ?? '/', 'http://localhost')) return 'the request path is not valid';
  const isWebhook = new URL(req.url ?? '/', 'http://localhost').pathname.startsWith('/webhook/');
  if (!isWebhook && host !== undefined && !LOOPBACK_HOST.test(host)) {
    return 'Host must be 127.0.0.1, localhost or [::1]';
  }
  return null;
}
