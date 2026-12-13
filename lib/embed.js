// Optional meaning-based search. With no GEMINI_API_KEY set this returns null and search stays keyword-only.
// Every failure also returns null, so a slow or broken embedding service can never break a save or a search.
const MODEL = 'gemini-embedding-001';
export const DIMS = 768;

export async function embed(text, type = 'RETRIEVAL_DOCUMENT') {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:embedContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ content: { parts: [{ text }] }, embedContentConfig: { taskType: type, outputDimensionality: DIMS } }),
      signal: AbortSignal.timeout(2500),
    });
    if (!r.ok) return null;
    const v = (await r.json()).embedding?.values;
    // If the size option is ignored the vector comes back longer; its first 768 values are still a valid shorter embedding.
    return Array.isArray(v) && v.length >= DIMS ? `[${v.slice(0, DIMS).join(',')}]` : null;
  } catch {
    return null;
  }
}
