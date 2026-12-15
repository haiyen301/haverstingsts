import { NextResponse } from "next/server";

import { getStsApiUrlCandidates } from "@/shared/api/stsLogin";
import { resolveStsBearerFromRequest } from "@/shared/server/stsAuthBearer";
import { isTrustedSameOriginRequest } from "@/shared/server/csrfOrigin";
import { maintenanceGraceHeadersFromRequest } from "@/shared/server/stsMaintenanceGrace";
import { fetchWithBaseUrlFallback } from "@/shared/server/stsUpstreamFetch";

function isSafeProxyPath(segments: string[] | undefined): segments is string[] {
  if (!segments?.length) return false;
  return segments.every(
    (seg) =>
      Boolean(seg) &&
      seg !== "." &&
      seg !== ".." &&
      !seg.includes("..") &&
      !seg.includes("\\") &&
      !/[\r\n\0]/.test(seg),
  );
}

function upstreamFetchErrorMessage(err: unknown): string {
  const e = err as { cause?: { code?: string; message?: string }; message?: string };
  const code = e?.cause?.code;
  const msg = e?.cause?.message ?? e?.message ?? String(err);
  if (code === "EHOSTUNREACH" || /EHOSTUNREACH/i.test(msg)) {
    return "Cannot reach API server (host unreachable). Check NEXT_PUBLIC_STS_API_BASE_URLS (or NEXT_PUBLIC_STS_API_BASE_URL), VPN, and that the STSPortal host is on the same network.";
  }
  if (code === "ECONNREFUSED" || /ECONNREFUSED/i.test(msg)) {
    return "Connection refused by API server. Is STSPortal running and the port correct?";
  }
  if (code === "ETIMEDOUT" || /ETIMEDOUT/i.test(msg)) {
    return "API request timed out. Check network and firewall.";
  }
  return `Upstream request failed: ${msg}`;
}

/** When upstream is not JSON (e.g. PHP var_dump, HTML error), help debug in dev. */
function invalidUpstreamJsonPayload(
  upstreamRes: Response,
  rawBody: string,
): Record<string, unknown> {
  const ct = upstreamRes.headers.get("content-type") ?? "";
  const looksLikePhpDump =
    /^\s*object\s*\(/i.test(rawBody) ||
    /^\s*array\s*\(/i.test(rawBody) ||
    /\b(?:var_dump|print_r)\s*\(/i.test(rawBody);

  let message = "Invalid upstream JSON.";
  if (looksLikePhpDump) {
    message =
      "Invalid upstream JSON: body looks like PHP var_dump/print_r. Remove debug output in STSPortal and return JSON via respond() only.";
  } else if (ct.includes("text/html")) {
    message =
      "Invalid upstream JSON: body is HTML (not JSON). Check PHP fatal errors or wrong route.";
  }

  const base: Record<string, unknown> = {
    success: false,
    message,
    upstreamStatus: upstreamRes.status,
  };
  if (process.env.NODE_ENV === "development") {
    base.upstreamContentType = ct;
    base.upstreamBodyPreview = rawBody.slice(0, 4000);
    /** One string per line — easier to read in DevTools than a single escaped \\n string. */
    base.upstreamBodyLines = rawBody
      .split(/\r?\n/)
      .slice(0, 150)
      .map((line) => line.slice(0, 600));
  }
  return base;
}

function tryParseScalarLikeBody(rawBody: string): unknown | undefined {
  const text = rawBody.trim();
  if (!text) return undefined;

  // First try regular JSON (object/array/scalar).
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Continue with tolerant scalar parsing.
  }

  const dumpString = text.match(/^string\(\d+\)\s*"([\s\S]*)"\s*$/i);
  if (dumpString) return dumpString[1];

  const dumpInt = text.match(/^int\(([-+]?\d+)\)\s*$/i);
  if (dumpInt) return Number(dumpInt[1]);

  const dumpFloat = text.match(
    /^float\(([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\)\s*$/i,
  );
  if (dumpFloat) return Number(dumpFloat[1]);

  const dumpBool = text.match(/^bool\((true|false)\)\s*$/i);
  if (dumpBool) return dumpBool[1].toLowerCase() === "true";

  if (/^null$/i.test(text)) return null;
  if (/^[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?$/.test(text)) {
    return Number(text);
  }

  return undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractEmailFromBearer(authHeader: string | null | undefined): string {
  const raw = String(authHeader ?? "").trim();
  if (!raw.toLowerCase().startsWith("bearer ")) return "";
  const token = raw.slice(7).trim();
  const parts = token.split(".");
  if (parts.length < 2) return "";
  try {
    const payloadRaw = Buffer.from(parts[1], "base64url").toString("utf8");
    const payload = JSON.parse(payloadRaw) as Record<string, unknown>;
    const nested = payload.data as Record<string, unknown> | undefined;
    const email =
      (typeof nested?.email === "string" ? nested.email : "") ||
      (typeof payload.email === "string" ? payload.email : "");
    return email.trim();
  } catch {
    return "";
  }
}

export async function GET(
  req: Request,
  context: { params: Promise<{ path: string[] }> },
) {
  const { path } = await context.params;
  if (!isSafeProxyPath(path)) {
    return NextResponse.json(
      { success: false, message: "Invalid path." },
      { status: 400 },
    );
  }

  const upstreamPath = `/api/${path.join("/")}`;
  const upstreamCandidates = getStsApiUrlCandidates(upstreamPath);
  if (!upstreamCandidates.length) {
    return NextResponse.json(
      {
        success: false,
        message:
          "Missing env NEXT_PUBLIC_STS_API_BASE_URLS (or NEXT_PUBLIC_STS_API_BASE_URL).",
      },
      { status: 500 },
    );
  }

  const search = new URL(req.url).search;
  const upstreamUrls = upstreamCandidates.map((base) => `${base}${search}`);

  const auth = await resolveStsBearerFromRequest(req);
  if (!auth?.startsWith("Bearer ")) {
    return NextResponse.json(
      { success: false, message: "Authorization required." },
      { status: 401 },
    );
  }

  let upstreamRes: Response;
  try {
    const result = await fetchWithBaseUrlFallback(upstreamUrls, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: auth,
        ...maintenanceGraceHeadersFromRequest(req),
      },
    });
    upstreamRes = result.response;
  } catch (err) {
    return NextResponse.json(
      {
        success: false,
        message: upstreamFetchErrorMessage(err),
        ...(process.env.NODE_ENV === "development"
          ? { upstreamUrl: upstreamUrls[0] }
          : {}),
      },
      { status: 502 },
    );
  }

  const text = await upstreamRes.text();
  const parsed = tryParseScalarLikeBody(text);
  if (!isPlainObject(parsed)) {
    return NextResponse.json(
      {
        ...invalidUpstreamJsonPayload(upstreamRes, text),
        message:
          "Invalid upstream JSON: expected JSON object, got scalar/text.",
        ...(process.env.NODE_ENV === "development"
          ? { upstreamRawText: text.slice(0, 4000) }
          : {}),
      },
      {
        status: 502,
      },
    );
  }
  const data = parsed;
  if (!data) {
    return NextResponse.json(invalidUpstreamJsonPayload(upstreamRes, text), {
      status: 502,
    });
  }

  // STSPortal often returns HTTP 404 with `{ success: true, data: [] }` for empty list pages
  // (e.g. Harvesting::index page beyond last page). Normalize to 200 so clients/DevTools
  // treat it as a successful empty result, not a failed request.
  const upstreamStatus = upstreamRes.status;
  const body = data as Record<string, unknown>;
  const upstreamSucceeded =
    body.success === true || body.success === 1 || body.success === "1";
  const clientStatus =
    upstreamStatus === 404 && upstreamSucceeded ? 200 : upstreamStatus;

  const res = NextResponse.json(data, { status: clientStatus });
  if (process.env.NODE_ENV === "development") {
    const authEmail = extractEmailFromBearer(auth);
    if (authEmail) {
      res.headers.set("x-sts-auth-email", authEmail);
    }
    res.headers.set("x-sts-upstream-status", String(upstreamStatus));
  }
  return res;
}

export async function POST(
  req: Request,
  context: { params: Promise<{ path: string[] }> },
) {
  if (!isTrustedSameOriginRequest(req)) {
    return NextResponse.json(
      { success: false, message: "Blocked by CSRF protection (origin mismatch)." },
      { status: 403 },
    );
  }

  const { path } = await context.params;
  if (!isSafeProxyPath(path)) {
    return NextResponse.json(
      { success: false, message: "Invalid path." },
      { status: 400 },
    );
  }

  const upstreamUrls = getStsApiUrlCandidates(`/api/${path.join("/")}`);
  if (!upstreamUrls.length) {
    return NextResponse.json(
      {
        success: false,
        message:
          "Missing env NEXT_PUBLIC_STS_API_BASE_URLS (or NEXT_PUBLIC_STS_API_BASE_URL).",
      },
      { status: 500 },
    );
  }

  const auth = await resolveStsBearerFromRequest(req);
  if (!auth?.startsWith("Bearer ")) {
    return NextResponse.json(
      { success: false, message: "Authorization required." },
      { status: 401 },
    );
  }

  const contentType = req.headers.get("content-type") ?? "";
  const isJson = contentType.includes("application/json");
  const body = isJson ? await req.text() : await req.formData();

  let upstreamRes: Response;
  try {
    const graceHeaders = maintenanceGraceHeadersFromRequest(req);
    const result = await fetchWithBaseUrlFallback(upstreamUrls, {
      method: "POST",
      headers: isJson
        ? {
            Authorization: auth,
            "Content-Type": "application/json",
            ...graceHeaders,
          }
        : {
            Authorization: auth,
            ...graceHeaders,
          },
      body,
    });
    upstreamRes = result.response;
  } catch (err) {
    return NextResponse.json(
      {
        success: false,
        message: upstreamFetchErrorMessage(err),
        ...(process.env.NODE_ENV === "development"
          ? { upstreamUrl: upstreamUrls[0] }
          : {}),
      },
      { status: 502 },
    );
  }

  const text = await upstreamRes.text();
  const parsed = tryParseScalarLikeBody(text);
  if (!isPlainObject(parsed)) {
    return NextResponse.json(
      {
        ...invalidUpstreamJsonPayload(upstreamRes, text),
        message:
          "Invalid upstream JSON: expected JSON object, got scalar/text.",
        ...(process.env.NODE_ENV === "development"
          ? { upstreamRawText: text.slice(0, 4000) }
          : {}),
      },
      {
        status: 502,
      },
    );
  }
  const data = parsed;
  if (!data) {
    return NextResponse.json(invalidUpstreamJsonPayload(upstreamRes, text), {
      status: 502,
    });
  }

  return NextResponse.json(data, { status: upstreamRes.status });
}
