// Reads fuel pump / dashboard photos or service receipts with Claude and
// returns the numbers as JSON so Maintr can fill in its forms.
//
// POST /api/read-photos
//   headers: Authorization: Bearer <Maintr user access token>
//   body:    { kind: "fuel" | "receipt", images: [{ media_type, data /* base64 */ }] }
//
// Needs the ANTHROPIC_API_KEY environment variable in Vercel.

const SUPABASE_URL = "https://riorzxpoxxtmrukvrqsy.supabase.co";
const MODEL = process.env.MAINTR_VISION_MODEL || "claude-haiku-5-5";
const MAX_IMAGES = 4;

const PROMPTS = {
  fuel: `These photos were taken at a gas pump during a fill-up: the pump display, the price sign, and/or the vehicle's instrument cluster.
Read the values exactly as displayed. Pump displays use 7-segment digits; read carefully.
- total: the "This Sale" dollar amount
- gallons: gallons pumped (usually 3 decimals)
- price_per_gallon: price per gallon (usually 3 decimals)
- odometer: the vehicle odometer in miles (whole number; ignore trip meters and range)
- date: only if a date is actually visible in a photo (YYYY-MM-DD)
- station: brand/name of the station if visible
- fuel_grade: e.g. "87", "Diesel", if visible
Use null for anything not visible. Do not guess or compute values that are not shown; Maintr does the math.`,
  receipt: `These photos are a receipt or invoice for maintenance, repair, or a purchase for a vehicle or a home appliance/system.
Extract:
- vendor: the business name
- date: the service or purchase date (YYYY-MM-DD)
- total: the final total actually paid, including tax
- odometer: vehicle mileage if printed on the receipt, else null
- service: a short label for the main work, 2-5 words (e.g. "Oil Change", "Furnace Filter", "Tire Rotation", "Water Heater Flush")
- category: one of "preventative" (scheduled maintenance), "consumable" (filters, fluids, wipers, tires and other wear items), "repair" (fixing something broken)
- notes: one short line summarizing the key items/parts (e.g. "5qt 0W-20 synthetic, filter PF63E")
Use null for anything you cannot read.`,
};

const TOOL = {
  name: "record_values",
  description: "Record the values read from the photos.",
  input_schema: {
    type: "object",
    properties: {
      total:            { type: ["number", "null"] },
      gallons:          { type: ["number", "null"] },
      price_per_gallon: { type: ["number", "null"] },
      odometer:         { type: ["integer", "null"] },
      date:             { type: ["string", "null"], description: "YYYY-MM-DD" },
      station:          { type: ["string", "null"] },
      fuel_grade:       { type: ["string", "null"] },
      vendor:           { type: ["string", "null"] },
      service:          { type: ["string", "null"] },
      category:         { type: ["string", "null"] },
      notes:            { type: ["string", "null"] },
      confidence:       { type: "string", enum: ["high", "medium", "low"], description: "How clearly the key numbers could be read" },
    },
    required: ["confidence"],
  },
};

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(503).json({ error: "Photo reading isn't set up yet: add ANTHROPIC_API_KEY in Vercel → Settings → Environment Variables, then redeploy." });
  }

  // Only signed-in Maintr users may use this (it spends API credits)
  const auth = req.headers.authorization || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  if (!token) return res.status(401).json({ error: "Not signed in" });
  try {
    const anon = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY;
    const u = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { Authorization: `Bearer ${token}`, ...(anon ? { apikey: anon } : {}) },
    });
    if (!u.ok) return res.status(401).json({ error: "Session expired. Sign in again." });
  } catch {
    return res.status(502).json({ error: "Couldn't verify your sign-in." });
  }

  const { kind, images } = req.body || {};
  if (!PROMPTS[kind]) return res.status(400).json({ error: "kind must be fuel or receipt" });
  if (!Array.isArray(images) || images.length === 0) return res.status(400).json({ error: "No photos" });

  const content = images.slice(0, MAX_IMAGES).map(img => ({
    type: "image",
    source: { type: "base64", media_type: img.media_type || "image/jpeg", data: img.data },
  }));
  content.push({ type: "text", text: PROMPTS[kind] });

  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 600,
        tools: [TOOL],
        tool_choice: { type: "tool", name: TOOL.name },
        messages: [{ role: "user", content }],
      }),
    });
    const data = await r.json();
    if (!r.ok) {
      console.error("Anthropic error", r.status, JSON.stringify(data).slice(0, 500));
      return res.status(502).json({ error: data?.error?.message || `Photo reading failed (${r.status})` });
    }
    const block = (data.content || []).find(b => b.type === "tool_use");
    if (!block) return res.status(502).json({ error: "Couldn't read the photos." });
    return res.status(200).json({ ok: true, values: block.input });
  } catch (e) {
    console.error("read-photos error", e);
    return res.status(500).json({ error: "Photo reading failed. Try again." });
  }
}
