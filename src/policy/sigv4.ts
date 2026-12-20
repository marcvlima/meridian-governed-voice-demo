import { createHash, createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Minimal SigV4 request signing — no SDK dependency. Used to call the real
 * AgentCore Gateway (AWS_IAM authorizer) over MCP.
 */

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/** Env vars first, then ~/.aws/credentials [default] (INI). */
export function loadAwsCredentials(): AwsCredentials | null {
  if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
    return {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      ...(process.env.AWS_SESSION_TOKEN
        ? { sessionToken: process.env.AWS_SESSION_TOKEN }
        : {}),
    };
  }
  const credPath =
    process.env.AWS_SHARED_CREDENTIALS_FILE ?? join(homedir(), ".aws", "credentials");
  if (!existsSync(credPath)) return null;
  const profile = process.env.AWS_PROFILE ?? "default";
  const ini = readFileSync(credPath, "utf8");
  const section = ini.split(/\r?\n\[/).find((s) => s.startsWith(`${profile}]`) || s.startsWith(`[${profile}]`));
  if (!section) return null;
  const get = (k: string) => section.match(new RegExp(`^${k}\\s*=\\s*(.+)$`, "m"))?.[1]?.trim();
  const accessKeyId = get("aws_access_key_id");
  const secretAccessKey = get("aws_secret_access_key");
  if (!accessKeyId || !secretAccessKey) return null;
  const sessionToken = get("aws_session_token");
  return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
}

const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const hmac = (key: string | Buffer, s: string) =>
  createHmac("sha256", key).update(s).digest();
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface SignedRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** Sign an HTTP request for a SigV4-protected AWS endpoint. */
export function signRequest(opts: {
  method: string;
  url: string;
  body: string;
  region: string;
  service: string;
  credentials: AwsCredentials;
  extraHeaders?: Record<string, string>;
}): SignedRequest {
  const { method, url, body, region, service, credentials } = opts;
  const u = new URL(url);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\..+/, "") + "Z";
  const dateStamp = amzDate.slice(0, 8);

  const headers: Record<string, string> = {
    host: u.host,
    "x-amz-date": amzDate,
    ...(credentials.sessionToken ? { "x-amz-security-token": credentials.sessionToken } : {}),
    ...opts.extraHeaders,
  };

  const canonicalUri = u.pathname === "" ? "/" : u.pathname.split("/").map(enc).join("/");
  const params = [...u.searchParams.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  const canonicalQuery = params.map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&");
  const signedHeaders = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const canonicalHeaders = signedHeaders
    .map((h) => `${h}:${h === "host" ? u.host : String(headers[h] ?? headers[Object.keys(headers).find((k) => k.toLowerCase() === h)!]).trim().replace(/\s+/g, " ")}\n`)
    .join("");

  const payloadHash = sha256(body);
  const canonicalRequest = [
    method.toUpperCase(), canonicalUri, canonicalQuery,
    canonicalHeaders, `${signedHeaders.join(";")}`, payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalRequest)].join("\n");

  const kDate = hmac(`AWS4${credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  return {
    url,
    body,
    headers: {
      ...headers,
      authorization:
        `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, ` +
        `SignedHeaders=${signedHeaders.join(";")}, Signature=${signature}`,
    },
  };
}
