// Server-only data assembly for each report.
// Receives an authenticated supabase client (RLS as the caller).
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ReportFilters } from "./types";

// Todos los reportes son de UN programa: sin programa válido no se regresa nada (nunca "todos").
const programOf = (f: { program_id?: string | null }) =>
  f.program_id && f.program_id !== "all" ? f.program_id : "00000000-0000-0000-0000-000000000000";

function dateOrNull(v: any) { return v && typeof v === "string" ? v : null; }
function truncate(s: string | null | undefined, n: number) {
  if (!s) return "";
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

export type ReportResult = { rows: any[]; kpis?: Array<{ label: string; value: string }> };

export async function queryCartera(supabase: SupabaseClient, filters: ReportFilters): Promise<ReportResult> {
  let q = supabase.from("policies").select(`
      folio, start_date, end_date, sum_insured, status,
      programs(code, name),
      companies(legal_name, group_type),
      clients(first_name, last_name, curp)
    `).order("start_date", { ascending: false }).limit(5000);
  q = q.eq("program_id", programOf(filters));
  if (filters.status && filters.status !== "all") q = q.eq("status", filters.status);
  const from = dateOrNull(filters.date_from); const to = dateOrNull(filters.date_to);
  if (from) q = q.gte("start_date", from);
  if (to) q = q.lte("start_date", to);
  const { data, error } = await q;
  if (error) throw error;
  const rows = (data ?? []).map((r: any) => ({
    client_name: `${r.clients?.first_name ?? ""} ${r.clients?.last_name ?? ""}`.trim(),
    curp: r.clients?.curp ?? "",
    program_code: r.programs?.code ?? "",
    group_name: r.companies?.legal_name ? `${r.companies.group_type ? "Torneo" : "Empresa"}: ${r.companies.legal_name}` : "Individual",
    folio: r.folio,
    start_date: r.start_date,
    end_date: r.end_date,
    sum_insured: Number(r.sum_insured ?? 0),
    status: r.status,
  }));
  return { rows };
}

export async function queryCobranza(supabase: SupabaseClient, filters: ReportFilters): Promise<ReportResult> {
  // Misma fuente que el dashboard: clientes, mensualidades de empresa y torneos/equipos.
  let q = (supabase.from as any)("v_cobranza")
    .select("kind, debtor_name, group_name, folio, period, insured_count, amount, paid_amount, due_date, paid_at, method, status")
    .order("due_date", { ascending: false })
    .limit(5000);
  q = q.eq("program_id", programOf(filters));
  if (filters.status && filters.status !== "all") q = q.eq("status", filters.status);
  const from = dateOrNull(filters.date_from); const to = dateOrNull(filters.date_to);
  if (from) q = q.gte("due_date", from);
  if (to) q = q.lte("due_date", to);
  const { data, error } = await q;
  if (error) throw error;
  const today = new Date().toISOString().slice(0, 10);
  const concept = (r: any) =>
    r.kind === "empresa" ? `Empresa · mensualidad ${String(r.period ?? "").slice(0, 7)} (${r.insured_count ?? 0} asegurados)`
    : r.kind === "torneo" ? `Torneo · cobro grupal${r.insured_count ? ` (${r.insured_count} jugadores)` : ""}`
    : r.kind === "torneo_jugador" ? `${r.folio ?? ""} · ${r.group_name ?? "Torneo"}`
    : r.folio ?? "";
  const rows = ((data ?? []) as any[]).map((r: any) => {
    const days = r.status === "paid" || !r.due_date ? 0
      : Math.max(0, Math.floor((Date.parse(today) - Date.parse(r.due_date)) / 86400000));
    return {
      client_name: r.debtor_name ?? "",
      folio: concept(r),
      amount: Number(r.paid_amount ?? r.amount ?? 0),
      due_date: r.due_date,
      paid_at: r.paid_at ? String(r.paid_at).slice(0, 10) : null,
      method: r.method ?? "",
      status: r.status,
      days_overdue: days,
    };
  });
  return { rows };
}

export async function querySiniestralidad(supabase: SupabaseClient, filters: ReportFilters): Promise<ReportResult> {
  let q = supabase.from("incidents").select(`
      id, accident_date, description, hospital, status,
      policies!inner(folio, program_id, sum_insured, clients(first_name, last_name)),
      medical_passes(id)
    `).order("accident_date", { ascending: false }).limit(5000);
  q = q.eq("policies.program_id", programOf(filters));
  if (filters.status && filters.status !== "all") q = q.eq("status", filters.status);
  const from = dateOrNull(filters.date_from); const to = dateOrNull(filters.date_to);
  if (from) q = q.gte("accident_date", from);
  if (to) q = q.lte("accident_date", to);
  if (filters.hospital) q = q.ilike("hospital", `%${filters.hospital}%`);
  const { data, error } = await q;
  if (error) throw error;

  const rows = (data ?? []).map((r: any) => ({
    incident_folio: r.id?.slice(0, 8) ?? "",
    client_name: `${r.policies?.clients?.first_name ?? ""} ${r.policies?.clients?.last_name ?? ""}`.trim(),
    folio: r.policies?.folio ?? "",
    accident_date: r.accident_date,
    description: truncate(r.description, 80),
    hospital: r.hospital ?? "",
    status: r.status,
    passes_count: (r.medical_passes ?? []).length,
    sum_insured: Number(r.policies?.sum_insured ?? 0),
  }));

  // KPIs: total / approved (pass_issued+closed+in_treatment) / rejected / exposed amount + claim rate
  const total = rows.length;
  const approved = rows.filter(r => ["pass_issued","in_treatment","closed","pass_expired"].includes(r.status)).length;
  const rejected = rows.filter(r => r.status === "rejected").length;
  const exposed = rows.reduce((s, r) => s + r.sum_insured, 0);
  // Active policies for the same filter scope
  let polQ = supabase.from("policies").select("id", { count: "exact", head: true }).eq("status", "active");
  polQ = polQ.eq("program_id", programOf(filters));
  const { count: activePolCount } = await polQ;
  const rate = activePolCount && activePolCount > 0 ? (total / activePolCount) * 100 : 0;

  return {
    rows,
    kpis: [
      { label: "Total incidentes", value: String(total) },
      { label: "Aprobados", value: String(approved) },
      { label: "Rechazados", value: String(rejected) },
      { label: "Certificados activos", value: String(activePolCount ?? 0) },
      { label: "Tasa siniestralidad", value: `${rate.toFixed(2)}%` },
      { label: "Monto expuesto", value: exposed.toLocaleString("es-MX", { style: "currency", currency: "MXN", maximumFractionDigits: 0 }) },
    ],
  };
}

export async function queryRenovaciones(supabase: SupabaseClient, filters: ReportFilters): Promise<ReportResult> {
  const win = Number(filters.window_days ?? 30);
  const today = new Date();
  const future = new Date(); future.setDate(today.getDate() + win);
  const todayStr = today.toISOString().slice(0, 10);
  const futureStr = future.toISOString().slice(0, 10);
  // include policies already expired up to 30 days ago
  const past = new Date(); past.setDate(today.getDate() - 30);
  const pastStr = past.toISOString().slice(0, 10);

  let q = supabase.from("policies").select(`
      id, folio, end_date, premium, status,
      programs(code), clients(first_name, last_name),
      renewal_contacts(id, contacted_at),
      replaced:policies!renewed_from_id(id, folio)
    `).gte("end_date", pastStr).lte("end_date", futureStr)
     .in("status", ["active","expired"]).order("end_date", { ascending: true }).limit(5000);
  q = q.eq("program_id", programOf(filters));
  const { data, error } = await q;
  if (error) throw error;

  const today0 = Date.parse(todayStr);
  let rows = (data ?? []).map((r: any) => {
    const days = Math.floor((Date.parse(r.end_date) - today0) / 86400000);
    const wasContacted = (r.renewal_contacts ?? []).length > 0;
    const wasRenewed = (r.replaced ?? []).length > 0;
    const rstatus = wasRenewed ? "renewed" : wasContacted ? "contacted" : "pending";
    return {
      policy_id: r.id,
      client_name: `${r.clients?.first_name ?? ""} ${r.clients?.last_name ?? ""}`.trim(),
      folio: r.folio,
      end_date: r.end_date,
      days_to_expire: days,
      premium: Number(r.premium ?? 0),
      renewal_status: rstatus,
      renewal_status_label: rstatus === "renewed" ? "Renovado" : rstatus === "contacted" ? "Contactado" : "Por contactar",
    };
  });
  if (filters.renewal_status && filters.renewal_status !== "all") {
    rows = rows.filter((r: any) => r.renewal_status === filters.renewal_status);
  }
  return { rows };
}

export async function queryVentas(supabase: SupabaseClient, filters: ReportFilters): Promise<ReportResult> {
  // Get sales reps
  let repsQ = supabase.from("sales_reps").select("id, full_name, referral_source, program_id")
    .or(`program_id.is.null,program_id.eq.${programOf(filters)}`);
  if (Array.isArray(filters.sales_rep_ids) && filters.sales_rep_ids.length > 0) {
    repsQ = repsQ.in("id", filters.sales_rep_ids);
  }
  const { data: reps, error: repsErr } = await repsQ;
  if (repsErr) throw repsErr;
  if (!reps || reps.length === 0) return { rows: [] };

  // For each rep, count clients & their policies in scope
  const fromD = dateOrNull(filters.date_from);
  const toD = dateOrNull(filters.date_to);

  let cliQ = supabase.from("clients").select("id, sales_rep_id, created_at").not("metadata", "cs", '{"role":"group_contact"}');
  if (fromD) cliQ = cliQ.gte("created_at", fromD);
  if (toD) cliQ = cliQ.lte("created_at", toD + "T23:59:59");
  const { data: clients, error: cliErr } = await cliQ;
  if (cliErr) throw cliErr;
  // Solo clientes inscritos en el programa del reporte.
  const { data: cps, error: cpErr } = await supabase.from("client_programs").select("client_id").eq("program_id", programOf(filters));
  if (cpErr) throw cpErr;
  const inProgram = new Set((cps ?? []).map((x: any) => x.client_id));
  const clientsByRep = new Map<string, string[]>();
  (clients ?? []).forEach((c: any) => {
    if (!c.sales_rep_id || !inProgram.has(c.id)) return;
    const arr = clientsByRep.get(c.sales_rep_id) ?? [];
    arr.push(c.id); clientsByRep.set(c.sales_rep_id, arr);
  });

  let polQ = supabase.from("policies").select("id, client_id, premium, status, program_id");
  polQ = polQ.eq("program_id", programOf(filters));
  const { data: pols, error: polErr } = await polQ;
  if (polErr) throw polErr;

  const rows = reps.map((rep: any) => {
    const cids = clientsByRep.get(rep.id) ?? [];
    const cset = new Set(cids);
    const repPols = (pols ?? []).filter((p: any) => cset.has(p.client_id));
    const issued = repPols.length;
    const activeCount = repPols.filter((p: any) => p.status === "active").length;
    const totalPremium = repPols.reduce((s, p: any) => s + Number(p.premium ?? 0), 0);
    const conversion = cids.length > 0 ? (activeCount / cids.length) * 100 : 0;
    return {
      sales_rep_name: rep.full_name,
      source: rep.referral_source ?? "",
      clients_captured: cids.length,
      policies_issued: issued,
      total_premium: totalPremium,
      conversion_rate: Number(conversion.toFixed(1)),
    };
  });
  return { rows };
}

export async function queryActividad(supabase: SupabaseClient, filters: ReportFilters): Promise<ReportResult> {
  // Admin-only enforced at server fn level. RLS on audit_log applies.
  let q = supabase.from("audit_log").select(`
      id, created_at, user_id, action, entity_type, entity_id, program_id, ip_address,
      programs(code)
    `).order("created_at", { ascending: false }).limit(10000);
  q = q.eq("program_id", programOf(filters));
  const fromD = dateOrNull(filters.date_from);
  const toD = dateOrNull(filters.date_to);
  if (fromD) q = q.gte("created_at", fromD);
  if (toD) q = q.lte("created_at", toD + "T23:59:59");
  if (Array.isArray(filters.user_ids) && filters.user_ids.length > 0) q = q.in("user_id", filters.user_ids);
  if (Array.isArray(filters.actions) && filters.actions.length > 0) q = q.in("action", filters.actions);
  if (Array.isArray(filters.entities) && filters.entities.length > 0) q = q.in("entity_type", filters.entities);
  const { data, error } = await q;
  if (error) throw error;

  // Resolve user names
  const userIds = Array.from(new Set((data ?? []).map((r: any) => r.user_id).filter(Boolean))) as string[];
  const nameMap = new Map<string, string>();
  if (userIds.length > 0) {
    const { data: profs } = await supabase.from("profiles").select("id, full_name").in("id", userIds);
    (profs ?? []).forEach((p: any) => nameMap.set(p.id, p.full_name ?? ""));
  }

  const rows = (data ?? []).map((r: any) => ({
    created_at: r.created_at,
    user_name: r.user_id ? (nameMap.get(r.user_id) ?? "Usuario") : "Sistema",
    action: r.action,
    entity_type: r.entity_type,
    entity_id: r.entity_id ?? "",
    program_code: r.programs?.code ?? "",
    ip_address: r.ip_address ?? "",
  }));
  return { rows };
}

export async function queryEmisiones(supabase: SupabaseClient, filters: ReportFilters): Promise<ReportResult> {
  let q = supabase.from("policies").select(`
      id, start_date, premium, sum_insured, renewed_from_id, client_id,
      programs(code)
    `).order("start_date", { ascending: false }).limit(10000);
  q = q.eq("program_id", programOf(filters));
  const from = dateOrNull(filters.date_from); const to = dateOrNull(filters.date_to);
  if (from) q = q.gte("start_date", from);
  if (to) q = q.lte("start_date", to);
  const { data, error } = await q;
  if (error) throw error;

  // First-time client detection: minimum start_date per client_id wins as "new client"
  const minByClient = new Map<string, string>();
  for (const r of (data ?? []) as any[]) {
    if (!r.client_id) continue;
    const cur = minByClient.get(r.client_id);
    if (!cur || r.start_date < cur) minByClient.set(r.client_id, r.start_date);
  }

  type Agg = { issued: number; renewals: number; new_clients: number; total_premium: number; total_sum_insured: number };
  const buckets = new Map<string, Agg>();
  for (const r of (data ?? []) as any[]) {
    const month = (r.start_date ?? "").slice(0, 7); // YYYY-MM
    if (!month) continue;
    const code = r.programs?.code ?? "—";
    const key = `${month}|${code}`;
    const b = buckets.get(key) ?? { issued: 0, renewals: 0, new_clients: 0, total_premium: 0, total_sum_insured: 0 };
    b.issued += 1;
    if (r.renewed_from_id) b.renewals += 1;
    if (r.client_id && minByClient.get(r.client_id) === r.start_date) b.new_clients += 1;
    b.total_premium += Number(r.premium ?? 0);
    b.total_sum_insured += Number(r.sum_insured ?? 0);
    buckets.set(key, b);
  }

  const rows = Array.from(buckets.entries())
    .map(([k, v]) => {
      const [month, program_code] = k.split("|");
      return { month, program_code, ...v };
    })
    .sort((a, b) => (a.month < b.month ? 1 : a.month > b.month ? -1 : a.program_code.localeCompare(b.program_code)));

  return { rows };
}

// ── Nuevos registros ──────────────────────────────────────────────
// Un renglón por cliente inscrito en el programa dentro del periodo (fecha de
// inscripción al programa), con quién lo registró, por qué medio y si ya pagó.
const MX_TZ = "America/Monterrey";
const MX_OFFSET = "-06:00"; // México ya no usa horario de verano

function mxDate(ts: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: MX_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts));
}
function mxTime(ts: string) {
  return new Intl.DateTimeFormat("es-MX", { timeZone: MX_TZ, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ts));
}
function chunk<T>(arr: T[], n = 150): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

function channelOf(c: any): string {
  const m = c.metadata ?? {};
  const origen = String(m.origen ?? "");
  const source = String(m.source ?? "");
  if (origen.startsWith("formulario_web")) return "Formulario web";
  if (source.startsWith("actualizacion_mensual")) return "Actualización mensual de empresa";
  if (source) return `Importación (${source})`;
  if (c.created_by) return "Alta manual en el sistema";
  return "Portal / autoregistro";
}

export async function queryNuevosRegistros(supabase: SupabaseClient, filters: ReportFilters): Promise<ReportResult> {
  const programId = programOf(filters);
  const from = dateOrNull(filters.date_from); const to = dateOrNull(filters.date_to);

  let q = supabase.from("client_programs").select(`
      client_id, enrolled_at, created_at, status,
      clients!inner(id, first_name, last_name, curp, phone, email, created_at, created_by, metadata, company_id,
        sales_reps(full_name), companies!clients_company_id_fkey(legal_name, group_type))
    `).eq("program_id", programId).order("enrolled_at", { ascending: false }).limit(10000);
  if (from) q = q.gte("enrolled_at", `${from}T00:00:00${MX_OFFSET}`);
  if (to) q = q.lte("enrolled_at", `${to}T23:59:59${MX_OFFSET}`);
  const { data: enr, error } = await q;
  if (error) throw error;

  // Los contactos de grupo (encargados de torneo) no son asegurados.
  const list = ((enr ?? []) as any[]).filter((e) => e.clients && e.clients.metadata?.role !== "group_contact");
  const clientIds = Array.from(new Set(list.map((e) => e.client_id)));

  // Certificados del programa con sus pagos.
  const polByClient = new Map<string, any[]>();
  for (const ids of chunk(clientIds)) {
    const { data: pols, error: pErr } = await supabase.from("policies")
      .select("id, client_id, folio, premium, status, created_at, company_id, payments(status, paid_at, amount, paid_amount)")
      .eq("program_id", programId).in("client_id", ids);
    if (pErr) throw pErr;
    for (const p of (pols ?? []) as any[]) {
      const arr = polByClient.get(p.client_id) ?? [];
      arr.push(p); polByClient.set(p.client_id, arr);
    }
  }

  // Pagos hechos por la empresa / torneo (cobro grupal o mensualidad).
  const companyIds = Array.from(new Set(list.map((e) => e.clients.company_id).filter(Boolean))) as string[];
  const companyPaidAt = new Map<string, string>();
  for (const ids of chunk(companyIds)) {
    const [{ data: cp }, { data: cc }] = await Promise.all([
      supabase.from("payments").select("company_id, paid_at").in("company_id", ids).is("policy_id", null).eq("status", "paid"),
      (supabase.from as any)("company_charges").select("company_id, paid_at").in("company_id", ids).eq("program_id", programId).eq("status", "paid"),
    ]);
    for (const r of [...((cp ?? []) as any[]), ...((cc ?? []) as any[])]) {
      const cur = companyPaidAt.get(r.company_id);
      if (!cur || (r.paid_at && r.paid_at < cur)) companyPaidAt.set(r.company_id, r.paid_at ?? cur ?? "");
    }
  }

  // Nombres del personal que dio de alta.
  const staffIds = Array.from(new Set(list.map((e) => e.clients.created_by).filter(Boolean))) as string[];
  const staffName = new Map<string, string>();
  if (staffIds.length > 0) {
    const { data: profs } = await supabase.from("profiles").select("id, full_name").in("id", staffIds);
    (profs ?? []).forEach((p: any) => staffName.set(p.id, p.full_name ?? "Usuario"));
  }

  let rows = list.map((e) => {
    const c = e.clients;
    const regTs: string = e.enrolled_at ?? e.created_at ?? c.created_at;
    const pols = (polByClient.get(c.id) ?? []).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    const pays = pols.flatMap((p) => p.payments ?? []).filter((x: any) => x.status === "paid")
      .sort((a: any, b: any) => String(a.paid_at ?? "").localeCompare(String(b.paid_at ?? "")));
    const firstPay = pays[0];
    const companyPay = c.company_id ? companyPaidAt.get(c.company_id) : undefined;
    const paid = !!firstPay || companyPay !== undefined;
    const paidDate = firstPay?.paid_at ?? companyPay ?? null;

    const channel = channelOf(c);
    const registeredBy = c.created_by
      ? staffName.get(c.created_by) ?? "Usuario del sistema"
      : channel === "Formulario web" ? (c.sales_reps?.full_name ? `Formulario web (${c.sales_reps.full_name})` : "El cliente (formulario web)")
      : channel.startsWith("Importación") ? "Importación de archivo"
      : "El cliente (portal)";

    const group = c.companies?.legal_name ? `${c.companies.group_type ? "Torneo" : "Empresa"}: ${c.companies.legal_name}` : "Individual";
    const pol = pols[pols.length - 1];

    return {
      id: `${c.id}-${regTs}`,
      registered_at: regTs,
      registered_date: mxDate(regTs),
      registered_time: mxTime(regTs),
      client_name: `${c.first_name ?? ""} ${c.last_name ?? ""}`.trim(),
      curp: c.curp ?? "",
      phone: c.phone ?? "",
      email: c.email ?? "",
      group_name: group,
      registered_by: registeredBy,
      channel,
      sales_rep: c.sales_reps?.full_name ?? "",
      folio: pol?.folio ?? "",
      premium: pol?.premium != null ? Number(pol.premium) : null,
      paid,
      paid_label: !paid ? "No" : firstPay ? "Sí" : "Sí (pagó la empresa/torneo)",
      paid_date: paidDate ? mxDate(paidDate) : "",
      paid_amount: pays.reduce((s: number, x: any) => s + Number(x.paid_amount ?? x.amount ?? 0), 0) || null,
    };
  });

  if (filters.paid === "yes") rows = rows.filter((r) => r.paid);
  if (filters.paid === "no") rows = rows.filter((r) => !r.paid);
  rows.sort((a, b) => b.registered_at.localeCompare(a.registered_at));

  const paidN = rows.filter((r) => r.paid).length;
  const collected = rows.reduce((s, r) => s + Number(r.paid_amount ?? 0), 0);
  const byWho = new Map<string, number>();
  rows.forEach((r) => byWho.set(r.registered_by, (byWho.get(r.registered_by) ?? 0) + 1));
  const top = Array.from(byWho.entries()).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${k}: ${v}`).join(" · ");

  return {
    rows,
    kpis: [
      { label: "Nuevos registros", value: String(rows.length) },
      { label: "Pagaron", value: String(paidN) },
      { label: "Sin pago", value: String(rows.length - paidN) },
      { label: "Monto cobrado", value: collected.toLocaleString("es-MX", { style: "currency", currency: "MXN", maximumFractionDigits: 0 }) },
      ...(top ? [{ label: "Quién registró más", value: top }] : []),
    ],
  };
}

export type ReportQueryFn = (s: SupabaseClient, f: ReportFilters) => Promise<ReportResult>;
export const REPORT_QUERIES: Record<string, ReportQueryFn> = {
  cartera: queryCartera,
  cobranza: queryCobranza,
  siniestralidad: querySiniestralidad,
  renovaciones: queryRenovaciones,
  ventas: queryVentas,
  actividad: queryActividad,
  emisiones: queryEmisiones,
  "nuevos-registros": queryNuevosRegistros,
};
