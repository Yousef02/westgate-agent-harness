import { signInPage } from "./ui";

// Shared-secret auth for the prototype. Secrets come from the environment and
// are compared in constant time.
//
// Sign-in is optional. With no ADMIN_TOKEN configured the app runs as an open
// demo: anyone with the address can use the page. That is acceptable only
// because the data is fake and nothing is really sent. Set ADMIN_TOKEN to
// require sign-in.

const COOKIE = "ah_session";
const SESSION_MS = 12 * 3_600_000;
const encoder = new TextEncoder();

async function safeEqual(a: string, b: string): Promise<boolean> {
  // Hash both sides so the buffers are the same length whatever was supplied.
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(left, right);
}

// A session is "<expiry>.<HMAC of the expiry>", keyed by ADMIN_TOKEN. Nothing is
// stored server-side, and changing the token signs everyone out.
async function sign(adminToken: string, expiry: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(adminToken), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`session.${expiry}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function validSession(request: Request, adminToken: string): Promise<boolean> {
  const cookies = (request.headers.get("Cookie") ?? "").split(";").map((part) => part.trim());
  const value = cookies.find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  if (!value) return false;
  const dot = value.indexOf(".");
  const expiry = Number(value.slice(0, dot));
  if (dot < 1 || !Number.isSafeInteger(expiry) || expiry <= Date.now()) return false;
  return safeEqual(value.slice(dot + 1), await sign(adminToken, expiry));
}

async function validBasic(request: Request, adminToken: string): Promise<boolean> {
  const header = request.headers.get("Authorization") ?? "";
  if (!header.startsWith("Basic ")) return false;
  try {
    const decoded = atob(header.slice(6));
    return await safeEqual(decoded.slice(decoded.indexOf(":") + 1), adminToken);
  } catch {
    return false;
  }
}

// CSRF: a browser sends cookies and Basic credentials on cross-site form posts
// too, so state-changing requests must come from this origin.
function crossSite(request: Request): boolean {
  if (request.method === "GET" || request.method === "HEAD") return false;
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) return true;
  return request.headers.get("Sec-Fetch-Site") === "cross-site";
}

const refused = () => new Response("Cross-site request refused.", { status: 403 });

function cookie(request: Request, value: string, maxAgeSeconds: number): string {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}${secure}`;
}

// The approval page. A person signs in with ADMIN_TOKEN and gets a session
// cookie. Scripts can send the token as the password of HTTP Basic auth instead.
export async function requireAdmin(request: Request, adminToken: string | undefined): Promise<Response | null> {
  if (crossSite(request)) return refused();
  if (!adminToken) return null; // open demo
  if ((await validSession(request, adminToken)) || (await validBasic(request, adminToken))) return null;
  if (request.method === "GET") return signInPage(null);
  return new Response("Sign in to continue.", { status: 401 });
}

// POST /login
export async function signIn(request: Request, adminToken: string | undefined): Promise<Response> {
  if (!adminToken) return new Response(null, { status: 303, headers: { Location: "/" } });
  if (crossSite(request)) return refused();
  const form = await request.formData().catch(() => null);
  const supplied = form?.get("token");
  if (typeof supplied !== "string" || !(await safeEqual(supplied.trim(), adminToken))) {
    return signInPage("That token didn’t match. Try again.");
  }
  const expiry = Date.now() + SESSION_MS;
  return new Response(null, {
    status: 303,
    headers: { Location: "/", "Set-Cookie": cookie(request, `${expiry}.${await sign(adminToken, expiry)}`, SESSION_MS / 1000) },
  });
}

// POST /logout
export function signOut(request: Request): Response {
  return new Response(null, { status: 303, headers: { Location: "/", "Set-Cookie": cookie(request, "", 0) } });
}

// POST /inbound: bearer token. In the open demo (no ADMIN_TOKEN either) it is
// open too, since the page's test email form already lets anyone send one.
export async function requireInbound(request: Request, inboundToken: string | undefined, adminToken: string | undefined): Promise<Response | null> {
  if (!inboundToken) return adminToken ? new Response("INBOUND_TOKEN is not configured.", { status: 503 }) : null;
  const header = request.headers.get("Authorization") ?? "";
  if (!header.startsWith("Bearer ") || !(await safeEqual(header.slice(7), inboundToken))) {
    return new Response("Unauthorized.", { status: 401 });
  }
  return null;
}
