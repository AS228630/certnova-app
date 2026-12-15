import { NextRequest, NextResponse } from 'next/server';
import { createHash, timingSafeEqual } from 'crypto';
import { getSupabaseAdmin } from '@/lib/admin/requireAdmin';
import { logAudit } from '@/lib/admin/audit';

/**
 * Narrow, revocable machine endpoint (same token as /api/agent/share-links:
 * env AGENT_SHARE_LINK_TOKEN, >= 32 chars; delete the env var to revoke) that lets
 * the owner's assistant maintain the PUBLIC candidate profile texts WITHOUT an
 * admin login.
 *
 * - GET  -> current profile + experiences/projects/education/certifications/skills (with ids)
 * - POST -> { table, action: 'update' | 'insert' | 'delete', id?, values? }
 *   Only whitelisted tables and columns. No documents, no files, no share links,
 *   no users, no payments. 'profile' supports update only. Every change is audit-logged.
 */

const TABLES: Record<string, { table: string; columns: string[]; insert: boolean; del: boolean }> = {
  profile: {
    table: 'candidate_profiles',
    columns: ['display_name', 'professional_title', 'bio', 'location', 'availability', 'work_mode', 'email', 'linkedin_url', 'github_url', 'website_url', 'desired_positions'],
    insert: false, del: false,
  },
  experiences: {
    table: 'candidate_experiences',
    columns: ['role_title', 'company_name', 'location', 'start_date', 'end_date', 'description', 'is_public', 'sort_order', 'company_logo_url', 'company_website_url'],
    insert: true, del: true,
  },
  projects: {
    table: 'candidate_projects',
    columns: ['title', 'description', 'technologies', 'project_url', 'repo_url', 'sort_order', 'is_public'],
    insert: true, del: true,
  },
  education: {
    table: 'candidate_education',
    columns: ['institution_name', 'degree', 'field_of_study', 'graduation_date', 'logo_url', 'website_url', 'is_public', 'sort_order'],
    insert: true, del: true,
  },
  certifications: {
    table: 'candidate_certifications',
    columns: ['issuer', 'name', 'credential_id', 'issue_date', 'expiry_date', 'verification_url', 'logo_url', 'is_public', 'sort_order'],
    insert: true, del: true,
  },
  skills: {
    table: 'candidate_skills',
    columns: ['category', 'name', 'level', 'is_public', 'sort_order'],
    insert: true, del: true,
  },
};

function tokenOk(header: string | null): { ok: true } | { ok: false; status: number; error: string } {
  const secret = process.env.AGENT_SHARE_LINK_TOKEN ?? '';
  if (secret.length < 32) return { ok: false, status: 503, error: 'agent_endpoint_not_configured' };
  const given = header?.replace(/^Bearer\s+/i, '') ?? '';
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(secret).digest();
  if (!given || !timingSafeEqual(a, b)) return { ok: false, status: 401, error: 'not_authenticated' };
  return { ok: true };
}

export async function GET(req: NextRequest) {
  const auth = tokenOk(req.headers.get('authorization'));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const supabase = getSupabaseAdmin();
  const { data: profile } = await supabase.from('candidate_profiles').select('*').limit(1).maybeSingle();
  if (!profile) return NextResponse.json({ error: 'CANDIDATE_PROFILE_NOT_FOUND' }, { status: 500 });
  const out: Record<string, unknown> = { profile };
  for (const [key, def] of Object.entries(TABLES)) {
    if (key === 'profile') continue;
    const { data } = await supabase.from(def.table).select('*').eq('candidate_id', profile.id).order('sort_order');
    out[key] = data ?? [];
  }
  return NextResponse.json(out);
}

export async function POST(req: NextRequest) {
  const auth = tokenOk(req.headers.get('authorization'));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const body = await req.json().catch(() => null);
  const def = typeof body?.table === 'string' ? TABLES[body.table] : undefined;
  const action = body?.action;
  if (!def || !['update', 'insert', 'delete'].includes(action)) {
    return NextResponse.json({ error: 'TABLE_OR_ACTION_INVALID' }, { status: 400 });
  }

  const supabase = getSupabaseAdmin();
  const { data: profile } = await supabase.from('candidate_profiles').select('id').limit(1).maybeSingle();
  if (!profile) return NextResponse.json({ error: 'CANDIDATE_PROFILE_NOT_FOUND' }, { status: 500 });

  const values: Record<string, unknown> = {};
  if (body.values && typeof body.values === 'object') {
    for (const c of def.columns) if (body.values[c] !== undefined) values[c] = body.values[c];
  }

  const isProfile = body.table === 'profile';
  const id = isProfile ? profile.id : (typeof body.id === 'string' ? body.id : null);
  let result: unknown = null;

  if (action === 'insert') {
    if (!def.insert) return NextResponse.json({ error: 'INSERT_NOT_ALLOWED' }, { status: 400 });
    if (Object.keys(values).length === 0) return NextResponse.json({ error: 'VALUES_REQUIRED' }, { status: 400 });
    const { data, error } = await supabase.from(def.table).insert({ ...values, candidate_id: profile.id }).select().single();
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    result = data;
  } else if (action === 'update') {
    if (!id || Object.keys(values).length === 0) return NextResponse.json({ error: 'ID_AND_VALUES_REQUIRED' }, { status: 400 });
    const q = supabase.from(def.table).update({ ...values, updated_at: new Date().toISOString() }).eq('id', id);
    const { data, error } = await (isProfile ? q : q.eq('candidate_id', profile.id)).select().single();
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    result = data;
  } else {
    if (!def.del || !id) return NextResponse.json({ error: 'DELETE_NOT_ALLOWED_OR_ID_MISSING' }, { status: 400 });
    const { error } = await supabase.from(def.table).delete().eq('id', id).eq('candidate_id', profile.id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    result = { deleted: true };
  }

  await logAudit({
    actorId: null,
    actorEmail: 'agent-token',
    action: `AGENT_CANDIDATE_${String(action).toUpperCase()}`,
    resourceType: def.table,
    resourceId: id ?? undefined,
    metadata: { table: body.table, fields: Object.keys(values) },
  } as Parameters<typeof logAudit>[0]);

  return NextResponse.json({ ok: true, result });
}
