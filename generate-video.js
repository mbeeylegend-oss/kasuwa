// api/generate-video.js
// Runs on Vercel's server. The AI key and the Supabase secret key are read from
// environment variables and are never sent to the visitor's browser.

const PROMPT =
  "Cinematic product advertisement. Smooth slow camera push-in with a gentle orbit around the product, " +
  "soft professional studio lighting, warm highlights, elegant softly blurred background, subtle depth of field. " +
  "Keep the product exactly as in the reference image: same colours, shape, pattern, fabric and details. " +
  "Do not change, add or remove anything on the product. No text, no logos.";

const AI_BASE = "https://api.dev.runwayml.com/v1";
const AI_VERSION = "2024-11-06";

export default async function handler(req, res) {
  try {
    const SB_URL = process.env.SUPABASE_URL;
    const SB_SECRET = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const AI_KEY = process.env.RUNWAY_API_KEY;
    if (!SB_URL || !SB_SECRET || !AI_KEY) {
      return res.status(500).json({ error: "The video service is not configured yet." });
    }

    // 1. The caller must be a logged-in user
    const token = (req.headers.authorization || "").replace("Bearer ", "");
    if (!token) return res.status(401).json({ error: "Please log in first." });
    const who = await fetch(`${SB_URL}/auth/v1/user`, {
      headers: { apikey: SB_SECRET, Authorization: `Bearer ${token}` },
    });
    if (!who.ok) return res.status(401).json({ error: "Please log in again." });
    const user = await who.json();

    const db = (path, init = {}) =>
      fetch(`${SB_URL}/rest/v1/${path}`, {
        ...init,
        headers: {
          apikey: SB_SECRET,
          Authorization: `Bearer ${SB_SECRET}`,
          "Content-Type": "application/json",
          Prefer: "return=representation",
        },
      }).then((r) => r.json());

    // 2. The product must belong to this seller
    const listingId = req.method === "POST" ? (req.body || {}).listingId : req.query.listingId;
    const rows = await db(`listings?id=eq.${encodeURIComponent(listingId || "")}&select=*`);
    const listing = Array.isArray(rows) ? rows[0] : null;
    if (!listing || listing.seller_id !== user.id) {
      return res.status(403).json({ error: "This is not your product." });
    }

    // 3a. Start a new video job from the product photo
    if (req.method === "POST") {
      if (listing.media_type === "video" || !listing.media_url) {
        return res.status(400).json({ error: "Upload a product photo first." });
      }
      const r = await fetch(`${AI_BASE}/image_to_video`, {
        method: "POST",
        headers: { Authorization: `Bearer ${AI_KEY}`, "X-Runway-Version": AI_VERSION, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gen4_turbo",
          promptImage: listing.media_url,
          promptText: PROMPT,
          ratio: "720:1280",
          duration: 5,
        }),
      });
      const job = await r.json();
      if (!r.ok || !job.id) {
        return res.status(502).json({ error: (job && (job.error || job.message)) || "The AI service did not accept the photo." });
      }
      await db(`listings?id=eq.${listing.id}`, {
        method: "PATCH",
        body: JSON.stringify({ ad_status: "PENDING", ad_task_id: job.id }),
      });
      return res.status(200).json({ taskId: job.id });
    }

    // 3b. Check an existing job; when it finishes, save the video in our storage
    const taskId = req.query.taskId;
    if (!taskId || taskId !== listing.ad_task_id) {
      return res.status(400).json({ error: "Unknown video job." });
    }
    const r = await fetch(`${AI_BASE}/tasks/${taskId}`, {
      headers: { Authorization: `Bearer ${AI_KEY}`, "X-Runway-Version": AI_VERSION },
    });
    const task = await r.json();

    if (task.status === "SUCCEEDED" && task.output && task.output[0]) {
      const videoRes = await fetch(task.output[0]);
      const bytes = Buffer.from(await videoRes.arrayBuffer());
      const path = `${user.id}/ads/${listing.id}-${Date.now()}.mp4`;
      const up = await fetch(`${SB_URL}/storage/v1/object/media/${path}`, {
        method: "POST",
        headers: { apikey: SB_SECRET, Authorization: `Bearer ${SB_SECRET}`, "Content-Type": "video/mp4" },
        body: bytes,
      });
      if (!up.ok) return res.status(500).json({ error: "The video was made but could not be saved." });
      const url = `${SB_URL}/storage/v1/object/public/media/${path}`;
      await db(`listings?id=eq.${listing.id}`, {
        method: "PATCH",
        body: JSON.stringify({ ad_status: "SUCCEEDED", ad_video_url: url }),
      });
      return res.status(200).json({ status: "SUCCEEDED", url });
    }

    if (task.status === "FAILED") {
      await db(`listings?id=eq.${listing.id}`, { method: "PATCH", body: JSON.stringify({ ad_status: "FAILED" }) });
      return res.status(200).json({ status: "FAILED" });
    }

    return res.status(200).json({ status: task.status || "PENDING" });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Something went wrong." });
  }
}
