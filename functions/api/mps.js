// Cloudflare Pages Function
// Returns all synced MPs with contribution counts aggregated from Supabase.
// The frontend calls this; credentials never leave the server.

export async function onRequest(context) {
  const { SUPABASE_URL, SUPABASE_KEY } = context.env;

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return jsonResponse({ error: 'SUPABASE_URL and SUPABASE_KEY must be set in Cloudflare environment variables.' }, 500);
  }

  const headers = {
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
  };

  async function sbGet(path) {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Supabase GET /${path}: ${res.status} — ${text}`);
    }
    return res.json();
  }

  // Fetch MPs, contributions, and votes in parallel — 3 queries total.
  const [mps, contributions, votes] = await Promise.all([
    sbGet('mps?select=id,name,constituency,party,parliament_id&order=name'),
    sbGet('contributions?select=mp_id,type'),
    sbGet('votes?select=mp_id'),
  ]);

  // Build a fast lookup map: mp_id → { spoken, written_question, edm } counts
  const contribCounts = {};
  for (const { mp_id, type } of contributions) {
    if (!contribCounts[mp_id]) contribCounts[mp_id] = { spoken: 0, written_question: 0, edm: 0 };
    if (contribCounts[mp_id][type] !== undefined) contribCounts[mp_id][type]++;
  }

  const voteCounts = {};
  for (const { mp_id } of votes) {
    voteCounts[mp_id] = (voteCounts[mp_id] ?? 0) + 1;
  }

  const result = mps.map(mp => ({
    ...mp,
    vote_count: voteCounts[mp.id] ?? 0,
    spoken_count: contribCounts[mp.id]?.spoken ?? 0,
    written_question_count: contribCounts[mp.id]?.written_question ?? 0,
    edm_count: contribCounts[mp.id]?.edm ?? 0,
  }));

  return jsonResponse(result);
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
