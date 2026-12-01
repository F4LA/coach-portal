// Shared helpers for the Payroll / P&L bridge routes used by strongstandard.com tools:
// CORS for the GitHub Pages site, Supabase login check, Neon connection, payroll admin check.
import { createClient } from "@supabase/supabase-js";
import { neon } from "@neondatabase/serverless";

const ALLOWED_ORIGINS = new Set(["https://strongstandard.com", "https://www.strongstandard.com"]);
const COMPANY_DOMAIN = "@strongstandard.com";

export function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("origin") || "";
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "600",
    "Cache-Control": "no-store",
    Vary: "Origin",
  };
  if (ALLOWED_ORIGINS.has(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

export type AuthResult = { email?: string; status?: number; error?: string; notAdmin?: boolean };

// Signed in with a @strongstandard.com Google account (same Supabase project as the Coach Portal).
export async function checkUser(request: Request): Promise<AuthResult> {
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return { status: 401, error: "Not signed in." };
  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } }
  );
  const { data, error } = await supabase.auth.getUser(token);
  const email = (data?.user?.email || "").toLowerCase();
  if (error || !email) return { status: 401, error: "Session expired. Please sign in again." };
  if (!email.endsWith(COMPANY_DOMAIN)) return { status: 403, error: "Only @strongstandard.com accounts can use this." };
  return { email };
}

export function db() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set on the server.");
  return neon(url);
}

// Signed in + listed in payroll_admins.
export async function checkAdmin(request: Request): Promise<AuthResult> {
  const user = await checkUser(request);
  if (!user.email) return user;
  const rows = await db()`select 1 from payroll_admins where email = ${user.email}`;
  if (!rows.length) {
    return {
      status: 403,
      notAdmin: true,
      error: `${user.email} is not a Payroll admin. Ask a Payroll admin to add you in the Payroll's Settings > Payroll Admins.`,
    };
  }
  return { email: user.email };
}
