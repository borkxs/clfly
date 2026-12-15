// Who may talk to the engine. It runs commands, and "bound to localhost" does not keep web pages
// out: any page open in a browser on this machine can send requests to 127.0.0.1.
import { isIP } from "node:net";

/** Host header or URL host without its port or IPv6 brackets, lower case. */
function hostName(host) {
  return host.toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
}

function hostOf(origin) {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Why a request is refused, or null when it may go on.
 *
 * - Host must be localhost, an IP address or a name in `allowedHosts`. DNS rebinding (a site that
 *   points its own name at 127.0.0.1) always arrives with that site's name.
 * - An Origin must be this page's own: the Host, or X-Forwarded-Host behind a proxy that rewrites
 *   Host (`share`). A page cannot set X-Forwarded-Host without a preflight, which gets a 404 here.
 * - A POST must be JSON, for browsers that leave Origin out: other sites cannot send that type
 *   without a preflight either.
 *
 * @param {{ method?: string, headers: Record<string, string | string[] | undefined> }} req
 * @param {{ api: boolean, allowedHosts?: string[] }} opts
 * @returns {{ status: number, error: string } | null}
 */
export function refusal(req, { api, allowedHosts = [] }) {
  const host = String(req.headers.host ?? "").toLowerCase();
  const name = hostName(host);
  if (name !== "localhost" && !isIP(name) && !allowedHosts.includes(name)) {
    return { status: 421, error: "unknown Host; add it to POCKET_ALLOWED_HOSTS if it is yours" };
  }
  const origin = req.headers.origin;
  if (origin !== undefined) {
    const from = hostOf(String(origin));
    const forwarded = String(req.headers["x-forwarded-host"] ?? "").toLowerCase();
    if (!from || (from !== host && from !== forwarded)) return { status: 403, error: "cross-origin request refused" };
  }
  // Page loads may come from a link on another site; API calls only ever come from our own page.
  const site = req.headers["sec-fetch-site"];
  if (api && (site === "cross-site" || site === "same-site")) return { status: 403, error: "cross-origin request refused" };
  if (req.method === "POST" && !/^application\/json\s*(;|$)/i.test(String(req.headers["content-type"] ?? ""))) {
    return { status: 415, error: "send application/json" };
  }
  return null;
}
