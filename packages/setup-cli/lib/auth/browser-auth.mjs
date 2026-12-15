import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";
import process from "node:process";
import { link, openInBrowser } from "../ui/term.mjs";
import { sanitize } from "../ui/sanitize.mjs";
import { isLoopbackHostname, loopbackHostHeaders } from "../system/loopback.mjs";
import { isRemoteContext } from "../config/remote-context.mjs";
import { FIREWORKS_GATEWAY_FETCH_TIMEOUT_MS } from "../fireworks/gateway-fetch.mjs";
import { PAGE_HEADERS, SSO_PAGE_HEADERS, callbackPage, signInPage, ssoContinuePage, ssoPage } from "./sign-in-page.mjs";
import { warnInsecureUrlOverride } from "../system/url-override-warning.mjs";

/**
 * Browser sign-in for `nexus login`.
 *
 * Primary flow: OAuth authorization-code + PKCE against Cognito, catching the
 * redirect on http://localhost:18000 — the redirect URI already registered on
 * the developer app client (firectl signin uses the same one). For the Nexus
 * client (`nexusSignInPage`), the same listener serves our own sign-in page
 * at that root (sign-in-page.mjs) first: the Google, GitHub and LinkedIn
 * buttons go to Cognito's authorize endpoint with identity_provider set,
 * which forwards straight to that provider, and email goes to Cognito's
 * hosted UI, so the CLI never sees a password. Other callers (SSO accounts'
 * own pools) open Cognito's authorize URL directly.
 *
 * Fallback flow (SSH / --no-browser): the RFC 8628 device-authorization
 * service at device-auth.fireworks.ai. When the service is unreachable, init
 * fails with a network error and callers report that sign-in didn't finish.
 *
 * Both flows yield a Cognito id_token; mint-api-key.mjs exchanges that for
 * the fw_ key everything downstream of auth actually uses.
 *
 * The client id, domains, and pool id are public values (the app client is a
 * public OAuth client — no secret exists). Env overrides point the CLI at a
 * different pool.
 */
const OAUTH_CLIENT_ID = process.env.NEXUS_OAUTH_CLIENT_ID?.trim()
  || "sueas7prsfrdp16nantbeqcjv";
const COGNITO_DOMAIN = process.env.NEXUS_COGNITO_DOMAIN?.trim()
  || "https://fireworks.auth.us-west-2.amazoncognito.com";
const COGNITO_POOL_ID = process.env.NEXUS_COGNITO_POOL_ID?.trim()
  || "us-west-2_feAWJl2Gd";
const DEFAULT_DEVICE_AUTH_URL = "https://device-auth.fireworks.ai";
// How long the first request may take before the one-time code is skipped.
const DEVICE_PROBE_TIMEOUT_MS = 8_000;
const DEVICE_AUTH_URL = process.env.NEXUS_DEVICE_AUTH_URL?.trim()
  || DEFAULT_DEVICE_AUTH_URL;

/** The exact redirect URI registered on the Cognito app client (root path, port 18000). */
const CALLBACK_URI = "http://localhost:18000";
const CALLBACK_PORT = 18000;
const CALLBACK_TIMEOUT_MS = 300_000;
/** How long the sign-in page's custom-SSO account lookup may take. */
const SSO_LOOKUP_TIMEOUT_MS = 15_000;
/** A Fireworks account ID: letters, digits, and hyphens. */
const SSO_ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
/** How long a request still in flight when sign-in finishes may keep its connection. */
const LINGER_MS = 1_000;

const base64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/**
 * A fresh PKCE verifier/challenge pair (S256) plus a CSRF `state`.
 * @returns {{ verifier: string, challenge: string, state: string }}
 */
export function pkcePair() {
  const verifier = base64url(randomBytes(32));
  return {
    verifier,
    challenge: base64url(createHash("sha256").update(verifier).digest()),
    state: base64url(randomBytes(16)),
  };
}

/**
 * Decode a JWT payload without verifying the signature — same as
 * `firectl whoami`; we only read the email for display, the token's real
 * validation happens server-side when it mints the key.
 * @param {string} token
 * @returns {Record<string, unknown>}
 */
export function jwtClaims(token) {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

/**
 * @typedef {Object} TokenResult
 * @property {boolean} ok
 * @property {string} idToken     Cognito id_token ("" on failure).
 * @property {string} email       email claim from the id_token (may be "").
 * @property {string} [ssoAccountId] The custom-SSO account signed in through the sign-in page ("" otherwise).
 * @property {string} failure     One-line reason, phrased for the terminal ("" when ok).
 * @property {boolean} fatal      True when retrying another flow won't help (user denied).
 * @property {boolean} [silent] Nothing to tell the user: the step never started (service unreachable).
 */

const failed = (failure, fatal = false) => ({ ok: false, idToken: "", email: "", failure, fatal });

async function requestJson(url, options, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  const response = await fetch(url, { ...options, signal });
  let body;
  try {
    body = await response.json();
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    body = null;
  }
  return { response, body };
}

function networkFailureDetail(error) {
  return error?.name === "TimeoutError" ? "request timed out" : error?.message ?? "network error";
}

const PAGE_OWNER_COOKIE = "nexus_signin";
export const PAGE_REUSED_FAILURE = "The sign-in link was opened in a second browser, so sign-in was stopped for safety.";

/** One cookie's value from a Cookie header, or "". */
function cookieValue(header, name) {
  for (const part of String(header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return "";
}

/**
 * Wait for the OAuth redirect on localhost:18000. Resolves with the
 * authorization code once the browser lands, or a failure line on
 * error/timeout. With `signInPage`, the listener also serves the sign-in page
 * that links to `authorizeUrl`, at a secret path on 127.0.0.1 (see below).
 * `onListening` runs after the port is bound (the listener must exist before
 * the browser navigates) with the URL to open (that page, else `authorizeUrl`
 * itself), to print status and open the browser. Its second argument ends
 * the wait at once with the outcome given (nobody can reach the URL: waiting
 * out the timeout would only hang the caller).
 * @param {string} authorizeUrl
 * @param {string} state
 * @param {(url: string, stop: (outcome: { code: string, failure: string, fatal: boolean, reason?: string }) => void) => Promise<void>} onListening
 * `path` is the redirect path to answer: "/" for Cognito (the registered
 * redirect URI), "/callback" for the web-app flow.
 *
 * `complete`, when given, takes over the answer to a real outcome (a code, or
 * an error carrying the matching state): the browser's request stays open
 * until it settles, then gets a 302 to the `redirect` it returns, and the wait
 * resolves with its `result`. It must settle on its own (bound its network
 * calls); the overall timeout stops once a real outcome arrives. Without it
 * the browser gets callbackPage() straight away, as the Cognito flow wants.
 * @template [T={ code: string, state?: string, failure: string, fatal: boolean }]
 * `pageRedirect` (with `signInPage`): the owner-bound page redirects to
 * `authorizeUrl` instead of showing Cognito's sign-in choices, and the
 * callback is bound to that page's browser. The page is served on
 * localhost, the redirect URI's host, with its owner cookie on Path=/, so the
 * browser sends the cookie back with the callback; a callback without it
 * (another browser's approval, or a forged error) gets a 403 and changes
 * nothing, and the wait goes on.
 * @param {{ timeoutMs?: number, port?: number, path?: string, signInPage?: boolean, pageRedirect?: boolean, returnTo?: "terminal" | "app", keysUrl?: string, complete?: (outcome: { code: string, state?: string, failure: string, fatal: boolean }) => Promise<{ redirect: string, result: T }> }} [options]
 * @returns {Promise<{ code: string, state?: string, failure: string, fatal: boolean } | T>}
 */
export function waitForCallback(authorizeUrl, state, onListening, { timeoutMs = CALLBACK_TIMEOUT_MS, port = CALLBACK_PORT, path = "/", signInPage: servePage = false, pageRedirect = false, returnTo = "terminal", keysUrl, ssoAuthorize, complete } = {}) {
  return new Promise((resolve) => {
    // The sign-in page carries state and the PKCE challenge in its links, so
    // it lives at a path only the opened URL knows. That URL is passed to
    // the browser opener as an argument, which other OS users on the same
    // machine may be able to read, so the page also belongs to the first
    // browser that opens it (a cookie): reloads and Back there still work,
    // and a load from any other browser stops the sign-in, so whoever else
    // has the URL cannot continue once the intended browser contests it.
    const pagePath = `/s/${base64url(randomBytes(32))}`;
    const ssoPath = `${pagePath}/sso`;
    const pageOwner = base64url(randomBytes(32));
    // Custom SSO sign-ins run with their own state, one per account looked up.
    const states = new Set([state]);
    let pageClaimed = false;
    // Set when a second browser loads the owner-bound page. A completion
    // already in flight checks it, so it never stores a code that came back
    // through a contested page.
    let contested = false;
    const hosts = loopbackHostHeaders(port);
    // A load of the claimed page that stops the sign-in. The redirecting page
    // (web-app flow) is single-use: a cookie isn't scoped by port, so another
    // local service could replay it, and its browser never needs the page
    // twice. Any second load stops the sign-in, even with the owner's cookie.
    // The Cognito page allows the owner's reloads (its sign-in choices live
    // on it).
    const reusesPage = (req) => {
      if (!servePage || !pageClaimed) {
        return false;
      }
      try {
        if (new URL(req.url ?? "/", CALLBACK_URI).pathname !== pagePath) {
          return false;
        }
      } catch {
        return false;
      }
      return pageRedirect || cookieValue(req.headers.cookie, PAGE_OWNER_COOKIE) !== pageOwner;
    };
    const handle = (req, res) => {
      // "Connection: close" everywhere: a lingering keep-alive socket would
      // otherwise outlive server.close() and hold the process open after
      // sign-in finishes.
      // Only answer requests addressed to this listener by name, before
      // anything else looks at the request: a DNS-rebinding page reaches
      // loopback under its own Host and gets nothing (no page, and no say in
      // the callback's outcome).
      if (!hosts.includes(req.headers.host ?? "")) {
        res.writeHead(400, { Connection: "close" });
        res.end();
        return;
      }
      // Used sockets can finish their headers during the shutdown linger.
      // Once the wait has ended, none may start sign-in side effects. A
      // second browser's page load still counts as a contest though: a store
      // the ended wait left running checks it before it keeps the key.
      if (settled) {
        if (reusesPage(req)) {
          contested = true;
        }
        // Like every other answer here, never cached: the request line can
        // carry the callback's code and state.
        res.writeHead(410, { ...PAGE_HEADERS, "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
        res.end("This authorization has ended. Return to the terminal and run the command again.\n");
        return;
      }
      // Any page the user visits can send a request here (an <img> tag), so
      // a target that doesn't parse is answered, never thrown.
      let url;
      try {
        url = new URL(req.url ?? "/", CALLBACK_URI);
      } catch {
        res.writeHead(400, { Connection: "close" });
        res.end();
        return;
      }
      if (servePage && url.pathname === pagePath) {
        if (reusesPage(req)) {
          contested = true;
          res.writeHead(409, { ...PAGE_HEADERS, "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
          res.end("This sign-in link was opened in another browser, so this sign-in was stopped. Run nexus login again.\n");
          finish({ code: "", failure: PAGE_REUSED_FAILURE, fatal: true, reason: "contested" });
          return;
        }
        pageClaimed = true;
        if (pageRedirect) {
          // The web-app flow has no page of its own to show: the claimed page
          // sends its browser straight on to the authorize URL.
          // Path=/: the cookie comes back with the /callback redirect.
          res.writeHead(302, {
            ...PAGE_HEADERS,
            Location: authorizeUrl,
            "Set-Cookie": `${PAGE_OWNER_COOKIE}=${pageOwner}; Path=/; HttpOnly; SameSite=Lax`,
            Connection: "close",
          });
          res.end();
          return;
        }
        res.writeHead(200, {
          ...PAGE_HEADERS,
          "Set-Cookie": `${PAGE_OWNER_COOKIE}=${pageOwner}; Path=/s/; HttpOnly; SameSite=Lax`,
          Connection: "close",
        });
        res.end(signInPage(authorizeUrl, { ssoHref: ssoAuthorize ? ssoPath : "" }));
        return;
      }
      if (servePage && ssoAuthorize && url.pathname === ssoPath) {
        serveSso(req, res, url);
        return;
      }
      if (url.pathname !== path) {
        res.writeHead(404, { Connection: "close" });
        res.end();
        return;
      }
      // Only the browser that loaded the owner-bound page may finish a
      // pageRedirect sign-in: a callback without its cookie is somebody
      // else's approval and changes nothing.
      if (pageRedirect && (!pageClaimed || cookieValue(req.headers.cookie, PAGE_OWNER_COOKIE) !== pageOwner)) {
        res.writeHead(403, { ...PAGE_HEADERS, "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
        res.end("Finish this sign-in in the browser that nexus login opened.\n");
        return;
      }
      const error = url.searchParams.get("error") ?? "";
      const code = url.searchParams.get("code") ?? "";
      const returnedState = url.searchParams.get("state") ?? "";
      const stateOk = states.has(returnedState);
      const ok = !error && stateOk && Boolean(code);
      // A stray request shouldn't kill the wait unless Cognito reported a
      // real outcome — and "real" means the CSRF state matches, for errors
      // too (RFC 6749 §4.1.2.1 echoes state on error redirects). Otherwise
      // any local page could abort sign-in with a forged
      // /?error=access_denied fetch.
      let outcome = null;
      if (ok) {
        outcome = { code, state: returnedState, failure: "", fatal: false };
      } else if (error === "access_denied" && stateOk) {
        outcome = { code: "", failure: "Sign-in was cancelled in the browser.", fatal: true };
      } else if (error && stateOk) {
        outcome = { code: "", failure: `The sign-in page reported an error (${error}).`, fatal: false };
      }
      if (complete && outcome) {
        clearTimeout(timer);
        // A reload while the exchange runs joins the same completion.
        completion ??= Promise.resolve()
          .then(() => complete(outcome, { contested: () => contested }))
          .catch(() => ({ redirect: "", result: { code: "", failure: "Sign-in failed unexpectedly. Try again.", fatal: false } }));
        completion.then(({ redirect, result }) => {
          if (redirect) {
            res.writeHead(302, { Location: redirect, "Cache-Control": "no-store", Connection: "close" });
            res.end();
          } else {
            res.writeHead(200, { ...PAGE_HEADERS, Connection: "close" });
            res.end(callbackPage(false, { returnTo, keysUrl }));
          }
          finish(result);
        });
        return;
      }
      res.writeHead(200, { ...PAGE_HEADERS, Connection: "close" });
      res.end(callbackPage(ok, { returnTo, keysUrl }));
      if (outcome) {
        finish(outcome);
      }
    };

    // The SSO form, for the browser that owns the sign-in page only: the
    // lookup sends that account's sign-in its own state, so nobody else can
    // point this sign-in at an identity provider. The form submits here
    // (GET ?account=), and a found account goes on to its hosted sign-in.
    const serveSso = (req, res, url) => {
      if (!pageClaimed || cookieValue(req.headers.cookie, PAGE_OWNER_COOKIE) !== pageOwner) {
        res.writeHead(403, { ...PAGE_HEADERS, "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
        res.end("Open the sign-in page from the browser nexus login opened.\n");
        return;
      }
      const form = (accountId = "", error = "") => {
        res.writeHead(200, { ...SSO_PAGE_HEADERS, Connection: "close" });
        res.end(ssoPage({ action: ssoPath, back: pagePath, accountId, error }));
      };
      if (!url.searchParams.has("account")) {
        form();
        return;
      }
      const accountId = (url.searchParams.get("account") ?? "").trim();
      if (!SSO_ACCOUNT_ID.test(accountId)) {
        form(accountId.slice(0, 64), "Enter your company's Fireworks account ID: letters, numbers, and hyphens.");
        return;
      }
      ssoAuthorize(accountId).then((found) => {
        if (settled) {
          res.writeHead(410, { ...PAGE_HEADERS, "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
          res.end("This sign-in has ended. Run nexus login again.\n");
        } else if (!found.ok) {
          form(accountId, found.failure);
        } else {
          states.add(found.state);
          res.writeHead(200, { ...PAGE_HEADERS, Refresh: `0; url=${found.url}`, Connection: "close" });
          res.end(ssoContinuePage(found.url));
        }
      }, () => form(accountId, "Couldn't look up that account. Try again."));
    };

    // The registered redirect is http://localhost, which browsers may resolve
    // to either loopback address, so listen on both: a process holding [::1]
    // would otherwise receive the callback (and its state) and leave the
    // browser on its own page mid-sign-in. No IPv6 on the machine is fine.
    const servers = [createServer(handle), createServer(handle)];

    // Browsers open spare connections ahead of time (Chrome preconnects to
    // the page's own origin). One that never sends a request isn't idle to
    // Node, so server.close() would wait out the 60s headers timeout with
    // `nexus login` stuck after "Signed in". Those are dropped at finish;
    // anything else still open (a request that never completed) gets a
    // moment to flush, then goes too.
    const sockets = new Set();
    const unused = new Set();
    for (const server of servers) {
      server.on("connection", (socket) => {
        sockets.add(socket);
        unused.add(socket);
        socket.once("data", () => unused.delete(socket));
        socket.once("close", () => {
          sockets.delete(socket);
          unused.delete(socket);
        });
      });
    }

    let completion = null;
    let timer = null;
    let settled = false;
    const finish = (result) => {
      // First outcome wins: the timeout and a callback in flight can race here.
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      for (const server of servers) {
        server.close();
      }
      for (const socket of unused) {
        socket.destroy();
      }
      setTimeout(() => {
        for (const socket of sockets) {
          socket.destroy();
        }
      }, LINGER_MS).unref();
      resolve(result);
    };
    const failedToListen = (error) => finish({
      code: "",
      failure: error?.code === "EADDRINUSE"
        ? `Port ${port} is in use (is another sign-in running?).`
        : `Couldn't start the local sign-in listener (${error?.message ?? "unknown error"}).`,
      fatal: false,
      reason: error?.code === "EADDRINUSE" ? "port_in_use" : "listener_failed",
    });
    const listen = (server, host) => new Promise((done) => {
      server.once("error", done);
      server.listen(port, host, () => {
        server.off("error", done);
        server.on("error", failedToListen);
        done(null);
      });
    });

    (async () => {
      // Loopback only — nothing off-host ever belongs here.
      const v4 = await listen(servers[0], "127.0.0.1");
      if (v4) {
        failedToListen(v4);
        return;
      }
      const v6 = await listen(servers[1], "::1");
      if (v6 && v6.code === "EADDRINUSE") {
        failedToListen(v6);
        return;
      }
      if (v6) {
        servers.pop();
      }
      if (settled) {
        return;
      }
      timer = setTimeout(() => {
        finish({ code: "", failure: "The browser sign-in didn't finish in time.", fatal: false, reason: "timeout" });
      }, timeoutMs);
      // The page opens on the IP literal (RFC 8252 §8.3); the Cognito
      // callback comes back on the registered http://localhost, which both
      // binds above answer.
      // A pageRedirect page is on localhost, the callback's host, so its
      // cookie comes back with the callback.
      await onListening(!servePage ? authorizeUrl
        : `http://${pageRedirect ? "localhost" : "127.0.0.1"}:${port}${pagePath}`, finish);
    })();
  });
}

/**
 * Where the result page sends the user back to. `nexus login` always runs on
 * a terminal; Nexus desktop drives this module from a helper process whose
 * stdio are pipes, so no terminal means the app started the sign-in.
 * @param {{ stdin?: { isTTY?: boolean }, stdout?: { isTTY?: boolean } }} [stdio]
 * @returns {"terminal" | "app"}
 */
export function defaultReturnTo({ stdin = process.stdin, stdout = process.stdout } = {}) {
  return stdin?.isTTY || stdout?.isTTY ? "terminal" : "app";
}

/**
 * Primary flow: authorization-code + PKCE via Cognito, redirect caught on
 * localhost. `nexusSignInPage` (the Nexus client only) starts from our own
 * sign-in page instead of Cognito's hosted UI. `returnTo` picks the result
 * page's wording (terminal or app; see defaultReturnTo), and `keysUrl` the
 * API-keys page its failure view links to. `onStatus`
 * receives user-facing progress lines. `open` is the browser opener
 * (injectable for tests and for apps that compose this flow). Its second
 * argument carries `authorizeUrl`, the hosted authorize URL behind our own
 * sign-in page: a caller that needs it must take it from here, never by
 * loading the page, since the first load claims the page for its browser.
 * `ssoSignIn` (with `nexusSignInPage`) adds "Sign in with SSO" to the page:
 * it looks up an account ID's own sign-in, and a code from it is exchanged
 * with that account's pool and returned with `ssoAccountId`.
 * @param {{ onStatus?: (line: string) => void, openBrowser?: boolean, open?: (url: string, info: { authorizeUrl: string }) => Promise<boolean>, cognitoDomain?: string, clientId?: string, nexusSignInPage?: boolean, returnTo?: "terminal" | "app", keysUrl?: string, ssoSignIn?: (accountId: string, options: { signal: AbortSignal }) => Promise<{ ok: boolean, cognitoDomain?: string, clientId?: string, failure?: string }>, timeoutMs?: number, requestTimeoutMs?: number }} [options]
 * @returns {Promise<TokenResult>}
 */
export async function signInViaLocalhostCallback({
  onStatus = () => {},
  // On SSH/WSL a locally-opened browser can't reach the user — skip the
  // opener entirely and print the URL (it still completes sign-in via WSL's
  // Windows browser or an SSH port-forward to localhost:18000).
  openBrowser = !isRemoteContext(),
  open = (url) => openInBrowser(url),
  cognitoDomain = COGNITO_DOMAIN,
  clientId = OAUTH_CLIENT_ID,
  nexusSignInPage = false,
  returnTo = defaultReturnTo(),
  keysUrl,
  ssoSignIn,
  timeoutMs = CALLBACK_TIMEOUT_MS,
  requestTimeoutMs = FIREWORKS_GATEWAY_FETCH_TIMEOUT_MS,
} = {}) {
  warnInsecureUrlOverride(cognitoDomain, "NEXUS_COGNITO_DOMAIN");
  const { verifier, challenge } = pkcePair();
  const authorizeFor = (pool, poolState) => `${pool.cognitoDomain}/oauth2/authorize?` + new URLSearchParams({
    client_id: pool.clientId,
    response_type: "code",
    redirect_uri: CALLBACK_URI,
    state: poolState,
    code_challenge_method: "S256",
    code_challenge: challenge,
  }).toString();
  const state = base64url(randomBytes(16));
  // Each state names the user pool its code is exchanged with: ours, or the
  // custom-SSO account's that the sign-in page looked up.
  const pools = new Map([[state, { cognitoDomain, clientId, accountId: "" }]]);
  const authorizeUrl = authorizeFor(pools.get(state), state);
  const ssoAuthorize = nexusSignInPage && ssoSignIn
    ? async (accountId) => {
      const lookup = ssoSignIn(accountId, { signal: AbortSignal.timeout(SSO_LOOKUP_TIMEOUT_MS) });
      const args = await withTimeout(lookup, SSO_LOOKUP_TIMEOUT_MS, {
        ok: false,
        failure: "Looking up that account took too long. Try again.",
      });
      if (!args?.ok) {
        return { ok: false, failure: args?.failure || "Couldn't look up that account. Try again." };
      }
      const poolState = base64url(randomBytes(16));
      const pool = { cognitoDomain: args.cognitoDomain, clientId: args.clientId, accountId };
      pools.set(poolState, pool);
      return { ok: true, state: poolState, url: authorizeFor(pool, poolState) };
    }
    : undefined;

  const { code, state: returnedState, failure, fatal } = await waitForCallback(authorizeUrl, state, async (url) => {
    if (!openBrowser) {
      onStatus(`Open this link in a browser to sign in:\n  ${link(url)}`);
      return;
    }
    if (await open(url, { authorizeUrl })) {
      onStatus("Your browser is opening. Finish signing in there, then come back here.");
      onStatus(`If it didn't open, use this link:\n  ${link(url)}`);
      return;
    }
    onStatus(`Couldn't open a browser. To sign in, open this link in a browser on this machine:\n  ${link(url)}`);
    onStatus("No browser here? Over SSH, run nexus login there to get a link and a code to paste back.");
  }, { timeoutMs, signInPage: nexusSignInPage, returnTo, keysUrl, ssoAuthorize });
  if (!code) {
    return failed(failure, fatal);
  }
  const pool = pools.get(returnedState) ?? pools.get(state);

  let response;
  let tokens;
  try {
    ({ response, body: tokens } = await requestJson(`${pool.cognitoDomain}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: pool.clientId,
        code,
        redirect_uri: CALLBACK_URI,
        code_verifier: verifier,
      }),
    }, requestTimeoutMs));
  } catch (error) {
    return failed(`Couldn't reach the sign-in service (${networkFailureDetail(error)}).`);
  }
  if (!response.ok || !tokens?.id_token) {
    return failed(`The sign-in service rejected the browser sign-in (${tokens?.error ?? response.status}).`);
  }
  const email = typeof jwtClaims(tokens.id_token).email === "string" ? jwtClaims(tokens.id_token).email : "";
  return { ok: true, idToken: tokens.id_token, email, ssoAccountId: pool.accountId, failure: "", fatal: false };
}

/** Resolve to `fallback` if `promise` hasn't settled within `ms`. */
function withTimeout(promise, ms, fallback) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
      timer.unref?.();
    }),
  ]);
}

/**
 * The verification URL to open or print, or "" when it isn't on the sign-in
 * service's own origin over https (plain http only when the service itself
 * is a loopback address, as in development). The service builds the link
 * from its own public address, which stays the default sign-in host when
 * the CLI reaches the service under another name, so that origin is
 * accepted too.
 * @param {unknown} candidate
 * @param {string} serviceUrl
 */
export function trustedVerificationUrl(candidate, serviceUrl) {
  try {
    const url = new URL(String(candidate));
    const service = new URL(serviceUrl);
    const loopback = isLoopbackHostname(service.hostname);
    const schemeOk = url.protocol === "https:" || (loopback && url.protocol === "http:" && service.protocol === "http:");
    const sameOrigin = url.hostname === service.hostname && url.port === service.port;
    if (!schemeOk || !(sameOrigin || url.origin === DEFAULT_DEVICE_AUTH_URL) || url.username || url.password) return "";
    return url.href;
  } catch {
    return "";
  }
}

/**
 * Fallback flow: RFC 8628 device authorization. Init returns the one-time
 * code and verification URLs; we poll until the user approves in a browser
 * (on any device). The service's error contract: HTTP 400 with
 * {"error": "authorization_pending" | "slow_down" | "expired_token" | "denied"}.
 * @param {{ onStatus?: (line: string) => void, openBrowser?: boolean, serviceUrl?: string, clientId?: string, cognitoDomain?: string, cognitoPoolId?: string, sleep?: (ms: number) => Promise<void>, requestTimeoutMs?: number }} [options]
 * @returns {Promise<TokenResult>}
 */
export async function signInViaDeviceFlow({
  onStatus = () => {},
  // Called once the service has answered with a code, before anything is
  // printed: the caller announces the one-time code only then.
  onStart = () => {},
  // Same remote-session rule as the localhost flow; the device verification
  // URL works from any device, so printing it is the whole point here.
  openBrowser = !isRemoteContext(),
  serviceUrl = DEVICE_AUTH_URL,
  clientId = OAUTH_CLIENT_ID,
  cognitoDomain = COGNITO_DOMAIN,
  cognitoPoolId = COGNITO_POOL_ID,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  requestTimeoutMs = FIREWORKS_GATEWAY_FETCH_TIMEOUT_MS,
} = {}) {
  warnInsecureUrlOverride(serviceUrl, "NEXUS_DEVICE_AUTH_URL");
  warnInsecureUrlOverride(cognitoDomain, "NEXUS_COGNITO_DOMAIN");
  const baseParams = {
    client_id: clientId,
    cognito_pool_id: cognitoPoolId,
    cognito_domain: cognitoDomain,
  };
  const tokenUrl = (extra = {}) =>
    `${serviceUrl}/token?${new URLSearchParams({ ...baseParams, ...extra }).toString()}`;
  const post = (url, timeoutMs = requestTimeoutMs) => requestJson(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  }, timeoutMs);

  let init;
  try {
    const { response, body } = await post(tokenUrl(), Math.min(requestTimeoutMs, DEVICE_PROBE_TIMEOUT_MS));
    init = body;
    if (!response.ok || !init?.device_code) {
      return failed(`Browser sign-in service returned an unexpected response (${response.status}).`);
    }
  } catch (error) {
    // Nothing to offer: the caller moves on without mentioning the code.
    return { ...failed(`Couldn't reach the one-time code service (${networkFailureDetail(error)}).`), silent: true };
  }

  const verifyUrl = trustedVerificationUrl(init.verification_uri_complete || init.verification_uri, serviceUrl);
  if (!verifyUrl) {
    return failed("Browser sign-in service returned an unexpected verification link.");
  }
  onStart();
  onStatus(`Your one-time code is  ${sanitize(init.user_code)}`);
  if (openBrowser && await openInBrowser(verifyUrl)) {
    onStatus("Your browser is opening. Approve the sign-in there; the code is already filled in.");
  } else {
    onStatus(`On any device, open  ${link(verifyUrl)}`);
  }

  let intervalMs = Math.max(1, Number(init.interval) || 10) * 1000;
  const deadline = Date.now() + (Number(init.expires_in) || 1800) * 1000;
  const pollUrl = tokenUrl({ device_code: init.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code" });
  while (Date.now() < deadline) {
    await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    let response;
    let body;
    try {
      ({ response, body } = await post(pollUrl, Math.min(requestTimeoutMs, Math.ceil(remainingMs))));
    } catch (error) {
      if (error?.name === "TimeoutError" && remainingMs <= requestTimeoutMs) break;
      continue; // transient network blip mid-poll: keep waiting
    }
    body ??= {};
    if (response.ok && body.id_token) {
      const email = typeof jwtClaims(body.id_token).email === "string" ? jwtClaims(body.id_token).email : "";
      return { ok: true, idToken: body.id_token, email, failure: "", fatal: false };
    }
    if (body.error === "authorization_pending") {
      continue;
    }
    if (body.error === "slow_down") {
      intervalMs += 5000;
      continue;
    }
    if (body.error === "denied") {
      return failed("Sign-in was denied in the browser.", true);
    }
    if (body.error === "expired_token") {
      return failed("The sign-in code expired before it was approved.");
    }
    return failed(`Browser sign-in failed (${body.error || `HTTP ${response.status}`}).`);
  }
  return failed("The sign-in code expired before it was approved.");
}
