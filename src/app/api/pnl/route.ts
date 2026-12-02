// Monthly P&L for strongstandard.com/tools/pnl (GitHub Pages). Data lives in Neon.
//
// A month (period "YYYY-MM", the month worked) is a list of charges, each in a section.
// Payroll sections fill themselves from approved slips (payroll_ledger):
//   Services/Employees: base salaries (all roles) + admin team totals
//   Sales Personnel:    closer and setter commission + retention + extras
//   Coaches Payroll:    coach commission + retention + extras
// A month can only be closed when every active team member's slip is approved, Net Earnings
// is entered and the admin confirms all charges. Closing freezes the payroll lines (snapshot).
//
// GET  ?period=YYYY-MM          -> everything the page needs for that month (+ list of months)
// POST { action, period, ... }  -> set_month, add_charges, update_charge, delete_charge,
//                                  move_charge (up/down inside its section),
//                                  add_section, delete_section, copy_last_month,
//                                  close_month, reopen_month, sync_sheet
// Only payroll admins (payroll_admins table).

import { NextResponse } from "next/server";
import { corsHeaders, checkAdmin, db } from "@/lib/payrollDb";
import { getSheetTabs, batchUpdateSheet, clearValues, updateValues, getValuesRW } from "@/lib/googleSheets";

export const maxDuration = 30;

const PAYROLL_SHEET = "133Md4lY1fZeNCNQ5PGLy62y4NbZsObmXvvtrzBvXgJo"; // Strong Standard Payroll
const SHEET_MARKER = "Strong Standard P&L (made by the P&L tool, edits here are overwritten on the next sync)";
const MAX_BODY_BYTES = 512 * 1024;
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const ROLE_OF: Record<string, string> = { coach: "Coach", closer: "Closer", setter: "Setter", admin: "Admin" };

type Sql = ReturnType<typeof db>;
type Line = { concept: string; amount: number; note: string };
type Payroll = { services: Line[]; sales: Line[]; coaches: Line[] };
type Split = { name: string; pct: number }[];

const round = (v: number) => Math.round(v * 100) / 100;
const num = (v: unknown) => (v === null || v === undefined || v === "" ? 0 : Number(v));
const str = (v: unknown, max: number) => String(v ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, max);

function monthLabel(period: string) {
  const [y, m] = period.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}
function defaultPeriod() {
  const d = new Date();
  const p = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)); // last month (paid this month)
  return `${p.getUTCFullYear()}-${String(p.getUTCMonth() + 1).padStart(2, "0")}`;
}

async function log(sql: Sql, period: string | null, action: string, detail: unknown, email: string) {
  await sql`insert into pnl_history (period, action, detail, changed_by) values (${period}, ${action}, ${JSON.stringify(detail ?? {})}::jsonb, ${email})`;
}

async function getMonth(sql: Sql, period: string) {
  const rows = await sql`select * from pnl_months where period = ${period}`;
  const m = rows[0];
  return {
    exists: !!m,
    net_earnings: m && m.net_earnings !== null ? Number(m.net_earnings) : null,
    split: ((m && m.split) || [{ name: "Joey", pct: 80 }, { name: "Bernardo", pct: 20 }]) as Split,
    charges_confirmed: !!(m && m.charges_confirmed),
    status: (m && m.status) || "open",
    snapshot: (m && m.snapshot) || null,
    closed_at: m ? m.closed_at : null,
    closed_by: m ? m.closed_by : null,
    updated_at: m ? m.updated_at : null,
    updated_by: m ? m.updated_by : null,
  };
}
async function ensureMonth(sql: Sql, period: string, email: string) {
  await sql`insert into pnl_months (period, updated_by) values (${period}, ${email}) on conflict (period) do nothing`;
}

async function payrollLines(sql: Sql, period: string): Promise<Payroll> {
  const rows = await sql`select role, person, base, commission, retention, extras from payroll_ledger where period = ${period} order by person`;
  const out: Payroll = { services: [], sales: [], coaches: [] };
  for (const r of rows) {
    const base = num(r.base), perf = round(num(r.commission) + num(r.retention) + num(r.extras));
    if (r.role === "Admin") { out.services.push({ concept: r.person, amount: round(base + perf), note: "Admin team" }); continue; }
    if (base) out.services.push({ concept: r.person, amount: base, note: `${r.role} base salary` });
    if (r.role === "Coach") out.coaches.push({ concept: r.person, amount: perf, note: "Coaching, retention and extras" });
    else out.sales.push({ concept: r.person, amount: perf, note: `${r.role} commission and extras` });
  }
  return out;
}

async function checklist(sql: Sql, period: string, month: Awaited<ReturnType<typeof getMonth>>) {
  const [rosterRows, ledger] = await Promise.all([
    sql`select value from payroll_settings where key = 'team_roster'`,
    sql`select role, person from payroll_ledger where period = ${period}`,
  ]);
  const roster = rosterRows[0]?.value as Record<string, boolean> | undefined;
  const have = new Set(ledger.map((r) => `${r.role}|${r.person}`.toLowerCase()));
  const pending: { role: string; person: string }[] = [];
  if (roster) {
    for (const k of Object.keys(roster)) {
      const i = k.indexOf(":");
      const role = ROLE_OF[k.slice(0, i)], person = k.slice(i + 1);
      if (role && !have.has(`${role}|${person}`.toLowerCase())) pending.push({ role, person });
    }
  }
  const items = [
    {
      key: "slips",
      ok: !!roster && pending.length === 0,
      label: !roster
        ? "Open the Payroll once so the team list is saved."
        : pending.length
          ? `Approve every slip in the Payroll. Missing: ${pending.map((p) => `${p.person} (${p.role})`).join(", ")}.`
          : "Every active team member's slip is approved.",
      pending,
    },
    { key: "net", ok: month.net_earnings !== null, label: month.net_earnings !== null ? "Net Earnings (from Stripe) entered." : "Enter Net Earnings (from Stripe)." },
    { key: "confirmed", ok: month.charges_confirmed, label: month.charges_confirmed ? "All charges confirmed as complete and correct." : "Confirm that all charges are complete and correct." },
  ];
  return { items, canClose: items.every((i) => i.ok) };
}

async function sectionsList(sql: Sql) {
  return (await sql`select name, sort, auto from pnl_sections order by sort, name`) as { name: string; sort: number; auto: string | null }[];
}
async function chargesOf(sql: Sql, period: string) {
  const rows = await sql`select id::text as id, section, concept, amount, note, source, recurring, updated_at, updated_by
                         from pnl_charges where period = ${period} order by section, coalesce(sort, pnl_charges.id * 10), pnl_charges.id`;
  return rows.map((r) => ({
    id: r.id as string, section: r.section as string, concept: r.concept as string, amount: num(r.amount),
    note: (r.note as string | null) || "", source: r.source as string, recurring: !!r.recurring,
    updated_at: r.updated_at as string, updated_by: r.updated_by as string | null,
  }));
}

// Totals per section, expenses, net and the owners' split. Same math as the page.
function computeTotals(
  sections: { name: string; auto: string | null }[],
  charges: { section: string; amount: number }[],
  payroll: Payroll,
  net: number | null,
  split: Split
) {
  const bySection: Record<string, number> = {};
  for (const s of sections) {
    const manual = charges.filter((c) => c.section === s.name).reduce((a, c) => a + c.amount, 0);
    const auto = s.auto ? (payroll[s.auto as keyof Payroll] || []).reduce((a, l) => a + l.amount, 0) : 0;
    bySection[s.name] = round(manual + auto);
  }
  const expenses = round(Object.values(bySection).reduce((a, v) => a + v, 0));
  const netForMonth = net === null ? null : round(net - expenses);
  const shares = split.map((s) => ({ name: s.name, pct: s.pct, amount: netForMonth === null ? null : round((netForMonth * s.pct) / 100) }));
  return { bySection, expenses, net, netForMonth, shares };
}

async function loadAll(sql: Sql, period: string) {
  const [month, sections, charges] = await Promise.all([getMonth(sql, period), sectionsList(sql), chargesOf(sql, period)]);
  const closed = month.status === "closed" && month.snapshot;
  const payroll: Payroll = closed ? month.snapshot.payroll : await payrollLines(sql, period);
  const totals = computeTotals(sections, charges, payroll, month.net_earnings, month.split);
  return { month, sections, charges, payroll, totals };
}

export async function OPTIONS(request: Request) {
  return new NextResponse(null, { status: 204, headers: corsHeaders(request) });
}

export async function GET(request: Request) {
  const headers = corsHeaders(request);
  try {
    const user = await checkAdmin(request);
    if (!user.email) return NextResponse.json({ error: user.error, notAdmin: !!user.notAdmin }, { status: user.status, headers });
    const sql = db();
    const period = new URL(request.url).searchParams.get("period") || defaultPeriod();
    if (!PERIOD_RE.test(period)) return NextResponse.json({ error: "Period must be YYYY-MM." }, { status: 400, headers });

    const [all, periodRows, history] = await Promise.all([
      loadAll(sql, period),
      sql`select period from pnl_months union select period from payroll_ledger union select period from pnl_charges order by period desc`,
      sql`select action, detail, changed_at, changed_by from pnl_history where period = ${period} order by id desc limit 15`,
    ]);
    const { month } = all;
    const check = month.status === "closed" ? null : await checklist(sql, period, month);
    const periods = Array.from(new Set([period, ...periodRows.map((r) => r.period as string)])).sort().reverse();
    delete (month as { snapshot?: unknown }).snapshot;
    return NextResponse.json(
      { email: user.email, period, label: monthLabel(period), ...all, month, checklist: check, periods, history },
      { headers }
    );
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Couldn't load the P&L." }, { status: 500, headers });
  }
}

function validCharge(c: unknown, sectionNames: Set<string>, autoNames: Set<string> = new Set()): { ok: true; v: { section: string; concept: string; amount: number; note: string; recurring: boolean } } | { ok: false; error: string } {
  if (!c || typeof c !== "object") return { ok: false, error: "Invalid charge." };
  const o = c as Record<string, unknown>;
  const section = str(o.section, 60), concept = str(o.concept, 200), note = str(o.note, 500);
  const amount = Number(typeof o.amount === "string" ? o.amount.replace(/[$,\s]/g, "") : o.amount);
  if (!sectionNames.has(section)) return { ok: false, error: `Unknown section "${section}".` };
  if (autoNames.has(section)) return { ok: false, error: `"${section}" fills itself from approved Payroll slips. Put extra payments in the person's slip (Custom Items) instead.` };
  if (!concept) return { ok: false, error: "Every charge needs a concept." };
  if (!Number.isFinite(amount) || Math.abs(amount) >= 10_000_000) return { ok: false, error: `Invalid amount for "${concept}".` };
  return { ok: true, v: { section, concept, amount: round(amount), note, recurring: o.recurring === true } };
}

export async function POST(request: Request) {
  const headers = corsHeaders(request);
  const fail = (status: number, error: string, extra: Record<string, unknown> = {}) => NextResponse.json({ error, ...extra }, { status, headers });
  if (Number(request.headers.get("content-length") || 0) > MAX_BODY_BYTES) return fail(413, "Request too large.");

  try {
    const user = await checkAdmin(request);
    if (!user.email) return fail(user.status || 401, user.error || "Not signed in.", { notAdmin: !!user.notAdmin });
    const email = user.email;
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return fail(413, "Request too large.");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let b: any;
    try { b = JSON.parse(text); } catch { return fail(400, "Invalid JSON."); }
    if (!b || typeof b !== "object") return fail(400, "Invalid body.");
    const sql = db();
    const action = String(b.action || "");

    // ---- Sections (shared by all months) ----
    if (action === "add_section") {
      const name = str(b.name, 60);
      if (!name) return fail(400, "Section name is required.");
      const [{ max }] = await sql`select coalesce(max(sort), 0)::int as max from pnl_sections`;
      const rows = await sql`insert into pnl_sections (name, sort) values (${name}, ${max + 10}) on conflict (name) do nothing returning name`;
      if (!rows.length) return fail(400, `There is already a section called "${name}".`);
      await log(sql, null, "add_section", { name }, email);
      return NextResponse.json({ ok: true, sections: await sectionsList(sql) }, { headers });
    }
    if (action === "delete_section") {
      const name = str(b.name, 60);
      const [sec] = await sql`select auto from pnl_sections where name = ${name}`;
      if (!sec) return fail(404, "Section not found.");
      if (sec.auto) return fail(400, "Payroll sections can't be deleted.");
      const [{ n }] = await sql`select count(*)::int as n from pnl_charges where section = ${name}`;
      if (n) return fail(400, `"${name}" has ${n} charge${n === 1 ? "" : "s"} (in some month). Move or delete them first.`);
      await sql`delete from pnl_sections where name = ${name}`;
      await log(sql, null, "delete_section", { name }, email);
      return NextResponse.json({ ok: true, sections: await sectionsList(sql) }, { headers });
    }

    // ---- Month actions ----
    const period = str(b.period, 7);
    if (!PERIOD_RE.test(period)) return fail(400, "Period must be YYYY-MM.");
    const month = await getMonth(sql, period);
    const isClosed = month.status === "closed";
    const needOpen = () => (isClosed ? fail(409, `${monthLabel(period)} is closed. Reopen it to make changes.`) : null);

    if (action === "set_month") {
      const closedErr = needOpen(); if (closedErr) return closedErr;
      await ensureMonth(sql, period, email);
      const changes: Record<string, unknown> = {};
      if ("net_earnings" in b) {
        const v = b.net_earnings === null || b.net_earnings === "" ? null : Number(String(b.net_earnings).replace(/[$,\s]/g, ""));
        if (v !== null && (!Number.isFinite(v) || Math.abs(v) >= 100_000_000)) return fail(400, "Invalid Net Earnings.");
        await sql`update pnl_months set net_earnings = ${v === null ? null : round(v)} where period = ${period}`;
        changes.net_earnings = v;
      }
      if ("split" in b) {
        const split = Array.isArray(b.split) ? b.split.map((s: { name?: unknown; pct?: unknown }) => ({ name: str(s?.name, 40), pct: Number(s?.pct) })) : [];
        if (!split.length || split.some((s: { name: string; pct: number }) => !s.name || !Number.isFinite(s.pct) || s.pct < 0))
          return fail(400, "Each owner needs a name and a percent.");
        const total = round(split.reduce((a: number, s: { pct: number }) => a + s.pct, 0));
        if (total !== 100) return fail(400, `The split must add up to 100% (now ${total}%).`);
        await sql`update pnl_months set split = ${JSON.stringify(split)}::jsonb where period = ${period}`;
        changes.split = split;
      }
      if ("charges_confirmed" in b) {
        await sql`update pnl_months set charges_confirmed = ${!!b.charges_confirmed} where period = ${period}`;
        changes.charges_confirmed = !!b.charges_confirmed;
      }
      await sql`update pnl_months set updated_at = now(), updated_by = ${email} where period = ${period}`;
      await log(sql, period, "set_month", changes, email);
      return NextResponse.json({ ok: true }, { headers });
    }

    if (action === "add_charges") {
      const closedErr = needOpen(); if (closedErr) return closedErr;
      const list = Array.isArray(b.charges) ? b.charges : [];
      if (!list.length) return fail(400, "No charges to add.");
      if (list.length > 500) return fail(400, "Add at most 500 charges at a time.");
      const secs = await sectionsList(sql);
      const names = new Set(secs.map((s) => s.name)), autoNames = new Set(secs.filter((s) => s.auto).map((s) => s.name));
      const clean = [];
      for (const c of list) { const r = validCharge(c, names, autoNames); if (!r.ok) return fail(400, r.error); clean.push(r.v); }
      const source = ["manual", "statement", "copy"].includes(b.source) ? b.source : "manual";
      await ensureMonth(sql, period, email);
      await sql.transaction(clean.map((c) => sql`
        insert into pnl_charges (period, section, concept, amount, note, source, recurring, created_by, updated_by)
        values (${period}, ${c.section}, ${c.concept}, ${c.amount}, ${c.note || null}, ${source}, ${c.recurring}, ${email}, ${email})`));
      await log(sql, period, "add_charges", { count: clean.length, source, total: round(clean.reduce((a, c) => a + c.amount, 0)) }, email);
      return NextResponse.json({ ok: true, added: clean.length }, { headers });
    }

    if (action === "update_charge" || action === "delete_charge") {
      const closedErr = needOpen(); if (closedErr) return closedErr;
      const id = String(b.id || "");
      if (!/^\d+$/.test(id)) return fail(400, "Invalid charge id.");
      const [cur] = await sql`select * from pnl_charges where id = ${id} and period = ${period}`;
      if (!cur) return fail(404, "Charge not found in this month.");
      if (action === "delete_charge") {
        await sql`delete from pnl_charges where id = ${id}`;
        await log(sql, period, "delete_charge", { concept: cur.concept, section: cur.section, amount: num(cur.amount) }, email);
        return NextResponse.json({ ok: true }, { headers });
      }
      const secs = await sectionsList(sql);
      const names = new Set(secs.map((s) => s.name)), autoNames = new Set(secs.filter((s) => s.auto).map((s) => s.name));
      const merged = {
        section: "section" in b ? b.section : cur.section,
        concept: "concept" in b ? b.concept : cur.concept,
        amount: "amount" in b ? b.amount : num(cur.amount),
        note: "note" in b ? b.note : cur.note,
        recurring: "recurring" in b ? b.recurring === true : cur.recurring,
      };
      const r = validCharge(merged, names, autoNames);
      if (!r.ok) return fail(400, r.error);
      const v = r.v;
      await sql`update pnl_charges set section = ${v.section}, concept = ${v.concept}, amount = ${v.amount}, note = ${v.note || null},
                recurring = ${v.recurring}, updated_at = now(), updated_by = ${email} where id = ${id}`;
      await log(sql, period, "update_charge", { id, before: { concept: cur.concept, section: cur.section, amount: num(cur.amount) }, after: v }, email);
      return NextResponse.json({ ok: true }, { headers });
    }

    if (action === "move_charge") {
      const closedErr = needOpen(); if (closedErr) return closedErr;
      const id = String(b.id || "");
      if (!/^\d+$/.test(id)) return fail(400, "Invalid charge id.");
      const [cur] = await sql`select section from pnl_charges where id = ${id} and period = ${period}`;
      if (!cur) return fail(404, "Charge not found in this month.");
      const rows = await sql`select id::text as id from pnl_charges where period = ${period} and section = ${cur.section}
                             order by coalesce(sort, id * 10), id`;
      const ids = rows.map((r) => r.id as string);
      const i = ids.indexOf(id), j = b.dir === "up" ? i - 1 : i + 1;
      if (j < 0 || j >= ids.length) return NextResponse.json({ ok: true, moved: false }, { headers });
      [ids[i], ids[j]] = [ids[j], ids[i]];
      await sql.transaction(ids.map((cid, k) => sql`update pnl_charges set sort = ${(k + 1) * 10} where id = ${cid}`));
      return NextResponse.json({ ok: true, moved: true }, { headers });
    }

    if (action === "copy_last_month") {
      const closedErr = needOpen(); if (closedErr) return closedErr;
      const [prev] = await sql`select period from pnl_charges where period < ${period} and recurring group by period order by period desc limit 1`;
      if (!prev) return fail(404, "No earlier month has charges marked as monthly.");
      await ensureMonth(sql, period, email);
      const rows = await sql`
        insert into pnl_charges (period, section, concept, amount, note, source, recurring, sort, created_by, updated_by)
        select ${period}, p.section, p.concept, p.amount, p.note, 'copy', true, coalesce(p.sort, p.id * 10), ${email}, ${email}
        from pnl_charges p
        where p.period = ${prev.period} and p.recurring
          and p.section not in (select name from pnl_sections where auto is not null)
          and not exists (select 1 from pnl_charges c where c.period = ${period} and c.section = p.section and lower(c.concept) = lower(p.concept))
        returning id`;
      await log(sql, period, "copy_last_month", { from: prev.period, count: rows.length }, email);
      return NextResponse.json({ ok: true, from: prev.period, fromLabel: monthLabel(prev.period), added: rows.length }, { headers });
    }

    if (action === "close_month") {
      if (isClosed) return fail(409, `${monthLabel(period)} is already closed.`);
      const check = await checklist(sql, period, month);
      if (!check.canClose) return fail(409, "This month can't be closed yet.", { checklist: check });
      const all = await loadAll(sql, period);
      const snapshot = { payroll: all.payroll, totals: all.totals, closed_at: new Date().toISOString() };
      await sql`update pnl_months set status = 'closed', snapshot = ${JSON.stringify(snapshot)}::jsonb, closed_at = now(), closed_by = ${email},
                updated_at = now(), updated_by = ${email} where period = ${period}`;
      await log(sql, period, "close_month", { totals: all.totals }, email);
      return NextResponse.json({ ok: true }, { headers });
    }

    if (action === "reopen_month") {
      if (!isClosed) return fail(409, `${monthLabel(period)} is not closed.`);
      await sql`update pnl_months set status = 'open', snapshot = null, charges_confirmed = false, closed_at = null, closed_by = null,
                updated_at = now(), updated_by = ${email} where period = ${period}`;
      await log(sql, period, "reopen_month", { reason: str(b.reason, 300) }, email);
      return NextResponse.json({ ok: true }, { headers });
    }

    if (action === "sync_sheet") {
      const all = await loadAll(sql, period);
      const title = monthLabel(period);
      const q = `'${title.replace(/'/g, "''")}'`;
      const tabs = await getSheetTabs(PAYROLL_SHEET);
      let tab = tabs.find((t) => t.title === title);
      if (tab) {
        // Only overwrite a tab this tool made (old marker in A1, or the tag in the status line).
        const top = (await getValuesRW(PAYROLL_SHEET, `${q}!A1:B1`))[0] || [];
        if (top[0] !== SHEET_MARKER && !String(top[1] || "").includes(TOOL_TAG))
          return fail(409, `The Payroll sheet already has a tab called "${title}" that the P&L tool didn't make. Rename it and sync again.`);
      } else {
        const res = await batchUpdateSheet(PAYROLL_SHEET, [{ addSheet: { properties: { title, gridProperties: { rowCount: GRID_ROWS, columnCount: 8 } } } }]);
        tab = { sheetId: res.replies[0].addSheet.properties.sheetId, title };
      }
      const sheetId = tab.sheetId;
      const layout = buildLayout(all, title, email);
      const whole = { sheetId, startRowIndex: 0, endRowIndex: GRID_ROWS, startColumnIndex: 0, endColumnIndex: 8 };
      await batchUpdateSheet(PAYROLL_SHEET, [
        { unmergeCells: { range: whole } },
        { repeatCell: { range: whole, cell: { userEnteredFormat: {} }, fields: "userEnteredFormat" } },
        { updateBorders: { range: whole, top: { style: "NONE" }, bottom: { style: "NONE" }, left: { style: "NONE" }, right: { style: "NONE" }, innerHorizontal: { style: "NONE" }, innerVertical: { style: "NONE" } } },
      ]);
      await clearValues(PAYROLL_SHEET, `${q}!A1:H${GRID_ROWS}`);
      await updateValues(PAYROLL_SHEET, `${q}!A1`, layout.values);
      await batchUpdateSheet(PAYROLL_SHEET, layout.requests(sheetId));
      await log(sql, period, "sync_sheet", { tab: title, rows: layout.values.length }, email);
      return NextResponse.json({ ok: true, tab: title, url: `https://docs.google.com/spreadsheets/d/${PAYROLL_SHEET}/edit#gid=${sheetId}` }, { headers });
    }

    return fail(400, `Unknown action "${action}".`);
  } catch (err) {
    return fail(500, err instanceof Error ? err.message : "Couldn't save the P&L.");
  }
}

// ── Google Sheet tab: same layout and colors as the "Monthly PnL (1 Month)" tab ──
const GRID_ROWS = 300;
const TOOL_TAG = "Made by the P&L tool, edits here are overwritten on the next sync";
type SecStyle = { label?: string; header?: string; total: string; aColor?: string; aWhite?: boolean; color: string };
const SECTION_STYLES: Record<string, SecStyle> = {
  "Software": { header: "Software", total: "Total Software", color: "#ead1dc" },
  "Services/Employees": { label: "Services/ employees", header: "Services/ employees", total: "Total Services/employees", aColor: "#cfe2f3", color: "#cfe2f3" },
  "Contractors": { label: "Contractors", total: "Total Contractors", aColor: "#434343", aWhite: true, color: "#f4cccc" },
  "Sales Personnel": { label: "Sales Per (Automatic)", header: "Sales Personnel", total: "Total Sales personnel", aColor: "#b7e1cd", color: "#d9ead3" },
  "Coaches Payroll": { label: "Coach Pay (Automatic)", header: "Coaches Payroll", total: "Total coach payroll", aColor: "#fff2cc", color: "#fff2cc" },
  "Merch New Clients": { label: "Merch new Clients", total: "Total New client merch", aColor: "#38761d", aWhite: true, color: "#f4cccc" },
  "Client Giveaway": { label: "Client Giveaway", total: "Total Client Giveaway", aColor: "#674ea7", aWhite: true, color: "#f4cccc" },
  "Additional Expenses": { label: "Additional Expenses", total: "Total Additional Expenses", aColor: "#1d364b", aWhite: true, color: "#f4cccc" },
  "Travel": { label: "Travel", total: "Total Travel", aColor: "#134f5c", aWhite: true, color: "#f4cccc" },
  "Ad Spend": { label: "Ad Spend", total: "Total Ad Expenses", aColor: "#e69138", aWhite: true, color: "#f4cccc" },
};
const rgb = (hex: string) => ({ red: parseInt(hex.slice(1, 3), 16) / 255, green: parseInt(hex.slice(3, 5), 16) / 255, blue: parseInt(hex.slice(5, 7), 16) / 255 });

function buildLayout(all: Awaited<ReturnType<typeof loadAll>>, title: string, email: string) {
  const { month, sections, charges, payroll } = all;
  const grid: (string | number)[][] = [];
  const set = (r: number, c: number, v: string | number) => {
    while (grid.length <= r) grid.push([]);
    while (grid[r].length < c) grid[r].push("");
    grid[r][c] = v;
  };
  const A = 0, B = 1, C = 2, E = 4, F = 5;
  const when = new Date().toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/New_York" });
  set(0, B, `${month.status === "closed" ? "Closed, final" : "Open, not final"} · Synced ${when} ET by ${email} · ${TOOL_TAG}`);
  set(1, B, "'" + title); // leading quote keeps it as text (not a date)
  set(2, B, "Expenses");
  set(2, E, "Income");

  // Expenses: one block per section (Ad Spend always last), starting on row 4.
  const ordered = [...sections.filter((s) => s.name !== "Ad Spend"), ...sections.filter((s) => s.name === "Ad Spend")];
  type Block = { style: SecStyle; start: number; header: number | null; totalRow: number; payrollRows: number[] };
  const blocks: Block[] = [];
  let r = 3;
  for (const s of ordered) {
    const style = SECTION_STYLES[s.name] || { label: s.name, total: `Total ${s.name}`, aColor: "#666666", aWhite: true, color: "#f4cccc" };
    const start = r;
    if (style.label) set(r, A, style.label);
    let header: number | null = null;
    if (style.header) { set(r, B, style.header); header = r; r++; }
    const auto = s.auto ? payroll[s.auto as keyof Payroll] || [] : [];
    const manual = charges.filter((c) => c.section === s.name);
    const first = r;
    const payrollRows: number[] = [];
    for (const l of auto) { set(r, B, l.concept); set(r, C, l.amount); payrollRows.push(r); r++; }
    for (const c of manual) { set(r, B, c.concept); set(r, C, c.amount); r++; }
    if (r === first) r++; // keep one empty row so the section still shows
    set(r, B, style.total);
    set(r, C, `=SUM(C${first + 1}:C${r})`);
    blocks.push({ style, start, header, totalRow: r, payrollRows });
    r++;
  }
  const grandRow = r;
  set(grandRow, B, "Total");
  set(grandRow, C, "=" + blocks.map((b) => `C${b.totalRow + 1}`).join("+"));

  // Income block (top right), same rows as the original tab.
  set(3, E, `${title} PnL`);
  set(4, E, "Category");
  set(4, F, "Total");
  set(5, E, "Net Earnings (pre expenses)");
  set(5, F, month.net_earnings ?? "");
  set(6, E, "Total Expenses");
  set(6, F, `=C${grandRow + 1}`);
  set(7, E, "Net earnings (total for month)");
  set(7, F, `=IF(F6="","",F6-F7)`);
  let ir = 9;
  for (const s of month.split) {
    set(ir, E, `${s.name} Earnings`);
    set(ir, F, `=IF(F8="","",ROUND(F8*${Number(s.pct)}/100,2))`);
    ir++;
  }
  const incomeEnd = ir - 1;

  const requests = (sheetId: number) => {
    const rng = (r1: number, r2: number, c1: number, c2: number) => ({ sheetId, startRowIndex: r1, endRowIndex: r2 + 1, startColumnIndex: c1, endColumnIndex: c2 + 1 });
    const fmt = (range: object, f: Record<string, unknown>, fields: string) => ({ repeatCell: { range, cell: { userEnteredFormat: f }, fields: `userEnteredFormat(${fields})` } });
    const merge = (range: object) => ({ mergeCells: { range, mergeType: "MERGE_ALL" } });
    const solid = { style: "SOLID", color: rgb("#000000") };
    const box = (range: object) => ({ updateBorders: { range, top: solid, bottom: solid, left: solid, right: solid, innerHorizontal: solid, innerVertical: solid } });
    const out: unknown[] = [];
    [100, 165, 74, 15, 178, 104].forEach((px, i) =>
      out.push({ updateDimensionProperties: { range: { sheetId, dimension: "COLUMNS", startIndex: i, endIndex: i + 1 }, properties: { pixelSize: px }, fields: "pixelSize" } }));
    // Status line (small, gray), title and the Expenses / Income headers.
    out.push(merge(rng(0, 0, B, F)), fmt(rng(0, 0, B, F), { textFormat: { fontSize: 8, italic: true, foregroundColor: rgb("#888888") } }, "textFormat"));
    out.push(merge(rng(1, 1, B, F)), fmt(rng(1, 1, B, F), { horizontalAlignment: "CENTER", textFormat: { bold: true, fontSize: 12 } }, "horizontalAlignment,textFormat"));
    out.push(merge(rng(2, 2, B, C)), merge(rng(2, 2, E, F)), merge(rng(3, 3, E, F)));
    out.push(fmt(rng(2, 2, B, F), { horizontalAlignment: "CENTER", textFormat: { bold: true } }, "horizontalAlignment,textFormat"));
    out.push(fmt(rng(3, 3, E, F), { horizontalAlignment: "CENTER", textFormat: { bold: true } }, "horizontalAlignment,textFormat"));
    out.push(fmt(rng(4, 4, E, F), { textFormat: { bold: true } }, "textFormat"));
    // Borders like the original.
    out.push(box(rng(2, grandRow, B, C)), box(rng(2, incomeEnd, E, F)));
    // Money formats; Net Earnings cell in yellow.
    const money = { numberFormat: { type: "CURRENCY", pattern: "$#,##0.00" } };
    out.push(fmt(rng(3, grandRow, C, C), money, "numberFormat"), fmt(rng(5, incomeEnd, F, F), money, "numberFormat"));
    out.push(fmt(rng(5, 5, F, F), { backgroundColorStyle: { rgbColor: rgb("#ffff00") } }, "backgroundColorStyle"));
    // Sections: colored label in column A, header row, payroll cells in light green, colored total row.
    for (const b of blocks) {
      if (b.style.label) {
        out.push(merge(rng(b.start, b.totalRow, A, A)));
        out.push(fmt(rng(b.start, b.totalRow, A, A), {
          backgroundColorStyle: { rgbColor: rgb(b.style.aColor || b.style.color) }, verticalAlignment: "MIDDLE", horizontalAlignment: "CENTER", wrapStrategy: "WRAP",
          textFormat: { bold: true, foregroundColor: rgb(b.style.aWhite ? "#ffffff" : "#000000") },
        }, "backgroundColorStyle,verticalAlignment,horizontalAlignment,wrapStrategy,textFormat"));
      }
      if (b.header !== null) {
        out.push(merge(rng(b.header, b.header, B, C)));
        out.push(fmt(rng(b.header, b.header, B, C), { backgroundColorStyle: { rgbColor: rgb(b.style.color) }, textFormat: { bold: true } }, "backgroundColorStyle,textFormat"));
      }
      for (const pr of b.payrollRows) out.push(fmt(rng(pr, pr, C, C), { backgroundColorStyle: { rgbColor: rgb("#e0f4ea") } }, "backgroundColorStyle"));
      out.push(fmt(rng(b.totalRow, b.totalRow, B, C), { backgroundColorStyle: { rgbColor: rgb(b.style.color) }, textFormat: { bold: true } }, "backgroundColorStyle,textFormat"));
    }
    out.push(fmt(rng(grandRow, grandRow, B, C), { textFormat: { bold: true } }, "textFormat"));
    return out;
  };
  return { values: grid, requests };
}
