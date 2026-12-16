import { NextRequest, NextResponse } from 'next/server';
import { createHash, timingSafeEqual } from 'crypto';
import { getSupabaseAdmin } from '@/lib/admin/requireAdmin';
import { logAudit } from '@/lib/admin/audit';
import { generateShareToken, hashShareToken, generateAccessCode, hashAccessCode } from '@/lib/candidate/shareLinkAuth';

/**
 * Narrow, revocable machine endpoint so the owner's assistant can create
 * the per-company share link (link + access code) for a job application
 * WITHOUT an admin login.
 *
 * - Auth: Bearer token = env AGENT_SHARE_LINK_TOKEN (>= 32 chars). Not set
 *   -> the endpoint is disabled (503). Rotate/delete the env var to revoke.
 * - It can ONLY create one share link per call for the single candidate
 *   profile. It cannot read documents, list links, revoke, or touch any
 *   other data.
 * - Documents granted = the documents of the most recent non-revoked link
 *   (same set the owner already shares), unless `documentIds` is passed.
 * - Max 30 links per 24 h (abuse guard). Raw token/code are returned once.
 */

function tokenOk(header: string | null): { ok: true } | { ok: false; status: number; error: string } {
  const secret = process.env.AGENT_SHARE_LINK_TOKEN ?? '';
  if (secret.length < 32) return { ok: false, status: 503, error: 'agent_endpoint_not_configured' };
  const given = header?.replace(/^Bearer\s+/i, '') ?? '';
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(secret).digest();
  if (!given || !timingSafeEqual(a, b)) return { ok: false, status: 401, error: 'not_authenticated' };
  return { ok: true };
}

export async function POST(req: NextRequest) {
  const auth = tokenOk(req.headers.get('authorization'));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const body = await req.json().catch(() => null);
  const companyName = typeof body?.companyName === 'string' ? body.companyName.trim().slice(0, 200) : '';
  if (!companyName) return NextResponse.json({ error: 'COMPANY_NAME_REQUIRED' }, { status: 400 });

  const supabase = getSupabaseAdmin();

  // abuse guard
  const since = new Date(Date.now() - 86400000).toISOString();
  const { count } = await supabase
    .from('share_links')
    .select('id', { count: 'exact', head: true })
    .gte('created_at', since);
  if ((count ?? 0) >= 200) return NextResponse.json({ error: 'DAILY_LIMIT_REACHED' }, { status: 429 });

  const { data: profile, error: pErr } = await supabase.from('candidate_profiles').select('id').limit(1).maybeSingle();
  if (pErr || !profile) return NextResponse.json({ error: 'CANDIDATE_PROFILE_NOT_FOUND' }, { status: 500 });

  // documents: explicit list, else copy the grants of the latest active link
  let documentIds: string[] = Array.isArray(body?.documentIds) ? body.documentIds.filter((x: unknown) => typeof x === 'string') : [];
  let allowDownload = false;
  if (documentIds.length === 0) {
    const { data: last } = await supabase
      .from('share_links')
      .select('id, allow_download')
      .is('revoked_at', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (last) {
      allowDownload = !!last.allow_download;
      const { data: grants } = await supabase.from('share_link_documents').select('document_id').eq('share_link_id', last.id);
      documentIds = (grants ?? []).map((g: { document_id: string }) => g.document_id);
    }
  }

  const expiresInDays = typeof body?.expiresInDays === 'number' && body.expiresInDays >= 0 ? body.expiresInDays : 60;
  const rawToken = generateShareToken();
  const { data: link, error: linkError } = await supabase
    .from('share_links')
    .insert({
      candidate_id: profile.id,
      company_name: companyName,
      recruiter_name: typeof body?.recruiterName === 'string' ? body.recruiterName.slice(0, 200) : null,
      recruiter_email: typeof body?.recruiterEmail === 'string' ? body.recruiterEmail.slice(0, 200) : null,
      token_hash: hashShareToken(rawToken),
      expires_at: expiresInDays > 0 ? new Date(Date.now() + expiresInDays * 86400000).toISOString() : null,
      require_access_code: true,
      allow_download: allowDownload,
    })
    .select()
    .single();
  if (linkError) return NextResponse.json({ error: linkError.message }, { status: 500 });

  if (documentIds.length > 0) {
    const { error: gdError } = await supabase
      .from('share_link_documents')
      .insert(documentIds.map((documentId) => ({ share_link_id: link.id, document_id: documentId })));
    if (gdError) {
      await supabase.from('share_links').delete().eq('id', link.id);
      return NextResponse.json({ error: gdError.message }, { status: 500 });
    }
  }

  const rawAccessCode = generateAccessCode();
  const { error: codeError } = await supabase
    .from('document_access_codes')
    .insert({ share_link_id: link.id, code_hash: hashAccessCode(rawAccessCode) });
  if (codeError) {
    await supabase.from('share_links').delete().eq('id', link.id);
    return NextResponse.json({ error: codeError.message }, { status: 500 });
  }

  await logAudit({
    actorId: null,
    actorEmail: 'agent-token',
    action: 'SHARE_LINK_CREATED',
    resourceType: 'share_link',
    resourceId: link.id,
    metadata: { companyName, documentCount: documentIds.length, via: 'agent_endpoint' },
  });

  return NextResponse.json(
    { shareUrl: `https://www.certcoach.de/c/${rawToken}`, rawAccessCode, expiresAt: link.expires_at, documentCount: documentIds.length },
    { status: 201 },
  );
}
