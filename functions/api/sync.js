// Cloudflare Pages Function
// Fetches Lib Dem MPs + their parliamentary activity from the UK Parliament API
// and stores it in Supabase. Credentials come from Cloudflare environment variables.

export async function onRequest(context) {
  const { SUPABASE_URL, SUPABASE_KEY } = context.env;

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return jsonResponse({ error: 'SUPABASE_URL and SUPABASE_KEY must be set in Cloudflare environment variables.' }, 500);
  }

  const sb = makeSupabase(SUPABASE_URL, SUPABASE_KEY);
  const log = { mps: 0, votes: 0, contributions: 0, errors: [] };

  // ── 1. Fetch Lib Dem MPs from Parliament Members API (take=5 for testing) ──
  // Party ID 17 = Liberal Democrats
  let members;
  try {
    const res = await fetch(
      'https://members-api.parliament.uk/api/Members/Search?IsCurrentMember=true&PartyId=17&House=Commons&skip=0&take=5'
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    members = body.items ?? [];
  } catch (e) {
    return jsonResponse({ error: `Failed to fetch MPs from Parliament API: ${e.message}` }, 502);
  }

  if (members.length === 0) {
    return jsonResponse({ error: 'No Lib Dem MPs returned — check PartyId or API availability.' }, 502);
  }

  // ── 2. For each MP: upsert into mps, then fetch + store their activity ──
  for (const { value: mp } of members) {
    const parliamentId = mp.id;
    const name = mp.nameDisplayAs;
    const constituency = mp.latestHouseMembership?.membershipFrom ?? '';

    // Upsert the MP record. We check first so we don't need a unique constraint on parliament_id.
    const existing = await sb.get(`mps?parliament_id=eq.${parliamentId}&select=id`);
    let mpId;

    if (existing.length > 0) {
      mpId = existing[0].id;
      await sb.patch(`mps?id=eq.${mpId}`, { name, constituency, party: 'Liberal Democrats' });
    } else {
      const row = await sb.insertReturn('mps', {
        name,
        constituency,
        party: 'Liberal Democrats',
        parliament_id: parliamentId,
      });
      mpId = row.id;
    }
    log.mps++;

    // Clear existing activity so a re-sync doesn't duplicate rows.
    await sb.delete(`votes?mp_id=eq.${mpId}`);
    await sb.delete(`contributions?mp_id=eq.${mpId}`);

    // Fetch all four contribution types in parallel to keep the function fast.
    const [votesResult, wqResult, spokenResult, edmResult] = await Promise.allSettled([
      fetchJson(`https://commonsvotes-api.parliament.uk/data/divisions.json/membervoting?memberId=${parliamentId}&skip=0&take=20`),
      fetchJson(`https://questions-api.parliament.uk/api/writtenquestions/answers?memberId=${parliamentId}&take=10&answered=Any`),
      fetchJson(`https://hansard.parliament.uk/api/membercontributions?memberId=${parliamentId}&take=10`),
      fetchJson(`https://edm.parliament.uk/api/edms?memberId=${parliamentId}&take=10`),
    ]);

    // ── Votes ──
    if (votesResult.status === 'fulfilled' && Array.isArray(votesResult.value)) {
      const rows = votesResult.value.map(v => ({
        mp_id: mpId,
        division_title: v.Title ?? '',
        date: splitDate(v.Date),
        mp_voted: v.MemberVotedAye ? 'aye' : (v.IsAbsent ? 'absent' : 'no'),
        party_line: null,
        with_party: null,
        parliament_reference: String(v.DivisionId),
      }));
      if (rows.length > 0) {
        await sb.insert('votes', rows);
        log.votes += rows.length;
      }
    } else if (votesResult.status === 'rejected') {
      log.errors.push(`votes/${name}: ${votesResult.reason?.message}`);
    }

    // ── Written Questions ──
    if (wqResult.status === 'fulfilled') {
      const questions = wqResult.value?.results ?? [];
      const rows = questions.map(q => ({
        mp_id: mpId,
        type: 'written_question',
        title: (q.value?.questionText ?? '').slice(0, 500),
        date: splitDate(q.value?.dateTabled),
        parliament_reference: `wq_${q.value?.id ?? Math.random()}`,
      }));
      if (rows.length > 0) {
        await sb.insert('contributions', rows);
        log.contributions += rows.length;
      }
    } else {
      log.errors.push(`written_questions/${name}: ${wqResult.reason?.message}`);
    }

    // ── Spoken Contributions (Hansard) ──
    if (spokenResult.status === 'fulfilled') {
      const speeches = spokenResult.value?.Results ?? spokenResult.value?.results ?? [];
      const rows = speeches.map(s => ({
        mp_id: mpId,
        type: 'spoken',
        title: s.DebateTitle ?? s.SectionTitle ?? s.Title ?? '',
        date: splitDate(s.Date ?? s.SittingDate),
        parliament_reference: `spoken_${s.ContributionExtId ?? s.ExternalId ?? Math.random()}`,
      }));
      if (rows.length > 0) {
        await sb.insert('contributions', rows);
        log.contributions += rows.length;
      }
    } else {
      log.errors.push(`spoken/${name}: ${spokenResult.reason?.message}`);
    }

    // ── EDMs ──
    if (edmResult.status === 'fulfilled') {
      const raw = edmResult.value;
      const edms = raw?.results ?? raw?.items ?? (Array.isArray(raw) ? raw : []);
      const rows = edms.map(e => ({
        mp_id: mpId,
        type: 'edm',
        title: e.title ?? e.Title ?? '',
        date: splitDate(e.dateTabled ?? e.dateCreated),
        parliament_reference: `edm_${e.id ?? e.edmId ?? Math.random()}`,
      }));
      if (rows.length > 0) {
        await sb.insert('contributions', rows);
        log.contributions += rows.length;
      }
    } else {
      log.errors.push(`edms/${name}: ${edmResult.reason?.message}`);
    }
  }

  return jsonResponse({ success: true, ...log });
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeSupabase(url, key) {
  const headers = {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
  };

  async function request(path, method, body, extraHeaders = {}) {
    const res = await fetch(`${url}/rest/v1/${path}`, {
      method,
      headers: { ...headers, ...extraHeaders },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Supabase ${method} /${path}: ${res.status} — ${text}`);
    }
    if (method === 'GET') return res.json();
    return null;
  }

  return {
    get: (path) => request(path, 'GET'),
    patch: (path, data) => request(path, 'PATCH', data, { Prefer: 'return=minimal' }),
    delete: (path) => request(path, 'DELETE'),
    insert: (table, data) => request(table, 'POST', data, { Prefer: 'return=minimal' }),
    async insertReturn(table, data) {
      const res = await fetch(`${url}/rest/v1/${table}`, {
        method: 'POST',
        headers: { ...headers, Prefer: 'return=representation' },
        body: JSON.stringify(data),
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`Supabase INSERT /${table}: ${res.status} — ${text}`);
      }
      const rows = await res.json();
      return rows[0];
    },
  };
}

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

function splitDate(str) {
  if (!str) return null;
  return str.split('T')[0] || null;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
