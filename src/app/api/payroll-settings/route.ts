// Payroll settings store for strongstandard.com/tools/payroll (GitHub Pages).
// Salaries, approvals, custom items, pay date and Slack data live in Neon
// (DATABASE_URL), not in the browser, so clearing the cache loses nothing.
//
// Tables (Neon project "Payroll Tool", branch production):
//   payroll_admins(email)                         who may read/write
//   payroll_settings(key, value, updated_at, updated_by)
//   payroll_settings_history(id, key, value, changed_at, changed_by)  every write
//
// GET                       -> { email, settings: { key: { value, updated_at, updated_by } }, admins: [] }
// GET ?history=<key>        -> { history: [{ id, value, changed_at, changed_by }] } (last 25)
// POST { key, value }       -> replace the whole value
// POST { key, patch }       -> merge into the stored object; a null entry deletes that entry.
//                              Lets two admins edit different people without overwriting each other.
// POST { action: "add_admin" | "remove_admin", email }
// Keys: salaries per role, setter_per_show, approved, custom_items, paydate, slack_*, people_added, people_hidden.
//
// Only signed-in @strongstandard.com accounts listed in payroll_admins.

import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { neon } from "@neondatabase/serverless";

export const maxDuration = 30;

const ALLOWED_ORIGINS = new Set(["https://strongstandard.com", "https://www.strongstandard.com"]);
const COMPANY_DOMAIN = "@strongstandard.com";
const MAX_BODY_BYTES = 256 * 1024;

// Allowed keys and the shape each one must have.
type Kind = "salaries" | "flags" | "lists" | "strings" | "timestamps" | "date";
const KEYS: Record<string, Kind> = {
  coach_salaries: "salaries",
  setter_salaries: "salaries",
  admin_salaries: "salaries",
  closer_salaries: "salaries",
  approved: "flags",
  custom_items: "lists",
  paydate: "date",
  slack_map: "strings",
  slack_templates: "strings",
  slack_sent: "timestamps",
  setter_per_show: "salaries",  // { Name: $ per showed call }
  people_added: "flags",        // { "setter:Name": true } people added by hand in Settings
  people_hidden: "flags",       // { "closer:Name": true } people hidden from the Payroll
  team_roster: "flags",         // { "coach:Brent": true } everyone currently shown in the Payroll (P&L checklist)
};

function corsHeaders(request: Request): Record<string, string> {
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

async function checkUser(request: Request): Promise<{ email?: string; status?: number; error?: string }> {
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

function db() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set on the server.");
  return neon(url);
}

// Signed in + listed in payroll_admins.
async function checkAdmin(request: Request): Promise<{ email?: string; status?: number; error?: string; notAdmin?: boolean }> {
  const user = await checkUser(request);
  if (!user.email) return user;
  const rows = await db()`select 1 from payroll_admins where email = ${user.email}`;
  if (!rows.length) {
    return {
      status: 403,
      notAdmin: true,
      error: `${user.email} is not a Payroll admin. Ask a Payroll admin to add you in Settings > Payroll Admins.`,
    };
  }
  return { email: user.email };
}

export async function OPTIONS(request: Request) {
  return new NextResponse(null, { status: 204, headers: corsHeaders(request) });
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

// Checks one entry of an object-shaped key. null is allowed only in a patch (it deletes the entry).
function badEntry(kind: Kind, k: string, v: unknown, allowNull: boolean): string | null {
  if (v === null) return allowNull ? null : `"${k}" can't be empty.`;
  if (k.length > 200) return "Entry name too long.";
  switch (kind) {
    case "salaries":
      return typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 10_000_000 ? null : `Salary for "${k}" must be a number of 0 or more.`;
    case "flags":
      return v === true ? null : `"${k}" must be true.`;
    case "lists":
      return Array.isArray(v) && v.length <= 200 ? null : `"${k}" must be a list.`;
    case "strings":
      return typeof v === "string" && v.length <= 5000 ? null : `"${k}" must be text.`;
    case "timestamps":
      return typeof v === "number" && Number.isFinite(v) ? null : `"${k}" must be a timestamp.`;
    default:
      return "Invalid entry.";
  }
}

function validate(key: string, value: unknown, isPatch: boolean): string | null {
  const kind = KEYS[key];
  if (kind === "date") {
    if (isPatch) return "paydate can't be patched; send value.";
    return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? null : "Pay date must be YYYY-MM-DD.";
  }
  if (!isObj(value)) return "Value must be an object.";
  const entries = Object.entries(value);
  if (entries.length > 5000) return "Too many entries.";
  for (const [k, v] of entries) {
    const err = badEntry(kind, k, v, isPatch);
    if (err) return err;
  }
  return null;
}

export async function GET(request: Request) {
  const headers = corsHeaders(request);
  try {
    const user = await checkAdmin(request);
    if (!user.email) return NextResponse.json({ error: user.error, notAdmin: !!user.notAdmin }, { status: user.status, headers });
    const sql = db();

    const historyKey = new URL(request.url).searchParams.get("history");
    if (historyKey) {
      if (!KEYS[historyKey] && historyKey !== "_admins") return NextResponse.json({ error: "Unknown key." }, { status: 400, headers });
      const history = await sql`
        select id::text as id, value, changed_at, changed_by
        from payroll_settings_history where key = ${historyKey}
        order by id desc limit 25`;
      return NextResponse.json({ history }, { headers });
    }

    const [rows, admins] = await Promise.all([
      sql`select key, value, updated_at, updated_by from payroll_settings`,
      sql`select email from payroll_admins order by email`,
    ]);
    const settings: Record<string, { value: unknown; updated_at: string; updated_by: string | null }> = {};
    for (const r of rows) settings[r.key] = { value: r.value, updated_at: r.updated_at, updated_by: r.updated_by };
    return NextResponse.json({ email: user.email, settings, admins: admins.map((a) => a.email) }, { headers });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Couldn't read payroll settings." }, { status: 500, headers });
  }
}

export async function POST(request: Request) {
  const headers = corsHeaders(request);
  const fail = (status: number, error: string, extra: Record<string, unknown> = {}) =>
    NextResponse.json({ error, ...extra }, { status, headers });

  if (Number(request.headers.get("content-length") || 0) > MAX_BODY_BYTES) return fail(413, "Request too large.");

  try {
    const user = await checkAdmin(request);
    if (!user.email) return fail(user.status || 401, user.error || "Not signed in.", { notAdmin: !!user.notAdmin });

    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return fail(413, "Request too large.");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let b: any;
    try { b = JSON.parse(text); } catch { return fail(400, "Invalid JSON."); }
    if (!isObj(b)) return fail(400, "Invalid body.");
    const sql = db();

    // ---- Admin list ----
    if (b.action === "add_admin" || b.action === "remove_admin") {
      const email = String(b.email || "").trim().toLowerCase();
      if (!/^[^\s@]+@strongstandard\.com$/.test(email)) return fail(400, "Use a valid @strongstandard.com email.");
      if (b.action === "add_admin") {
        await sql`insert into payroll_admins (email) values (${email}) on conflict do nothing`;
      } else {
        if (email === user.email) return fail(400, "You can't remove yourself. Ask another admin.");
        const [{ n }] = await sql`select count(*)::int as n from payroll_admins`;
        if (n <= 1) return fail(400, "There must be at least one admin.");
        await sql`delete from payroll_admins where email = ${email}`;
      }
      const admins = (await sql`select email from payroll_admins order by email`).map((a) => a.email);
      await sql`insert into payroll_settings_history (key, value, changed_by)
                values ('_admins', ${JSON.stringify({ action: b.action, email, admins })}::jsonb, ${user.email})`;
      return NextResponse.json({ ok: true, admins }, { headers });
    }

    // ---- Settings ----
    const key = String(b.key || "");
    if (!KEYS[key]) return fail(400, `Unknown key "${key}".`);
    const isPatch = b.patch !== undefined;
    if (isPatch === (b.value !== undefined)) return fail(400, "Send either value or patch.");
    const payload = isPatch ? b.patch : b.value;
    const invalid = validate(key, payload, isPatch);
    if (invalid) return fail(400, invalid);

    // One statement = one transaction: upsert the setting and log the new value in history.
    let rows;
    if (isPatch) {
      const removeKeys = Object.entries(payload as Record<string, unknown>).filter(([, v]) => v === null).map(([k]) => k);
      const json = JSON.stringify(payload);
      rows = await sql`
        with up as (
          insert into payroll_settings (key, value, updated_at, updated_by)
          values (${key}, ${json}::jsonb - ${removeKeys}::text[], now(), ${user.email})
          on conflict (key) do update
            set value = (case when jsonb_typeof(payroll_settings.value) = 'object' then payroll_settings.value else '{}'::jsonb end
                         || ${json}::jsonb) - ${removeKeys}::text[],
                updated_at = now(), updated_by = excluded.updated_by
          returning key, value, updated_at, updated_by
        ), h as (
          insert into payroll_settings_history (key, value, changed_by)
          select key, value, updated_by from up
        )
        select * from up`;
    } else {
      rows = await sql`
        with up as (
          insert into payroll_settings (key, value, updated_at, updated_by)
          values (${key}, ${JSON.stringify(payload)}::jsonb, now(), ${user.email})
          on conflict (key) do update
            set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by
          returning key, value, updated_at, updated_by
        ), h as (
          insert into payroll_settings_history (key, value, changed_by)
          select key, value, updated_by from up
        )
        select * from up`;
    }
    const r = rows[0];
    return NextResponse.json({ ok: true, key, value: r.value, updated_at: r.updated_at, updated_by: r.updated_by }, { headers });
  } catch (err) {
    return fail(500, err instanceof Error ? err.message : "Couldn't save payroll settings.");
  }
}
