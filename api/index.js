import crypto from "crypto";

const BOT_TOKEN = process.env.BOT_TOKEN;
const SUPABASE_URL = process.env.SUPABASE_URL.replace(/\/+$/, "");
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const ADMIN_IDS = (process.env.ADMIN_IDS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

function sbHeaders(extra = {}) {
  return {
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
    "Content-Type": "application/json",
    ...extra,
  };
}

export function verifyTelegramInitData(initDataRaw) {
  if (!initDataRaw || !BOT_TOKEN) return null;
  const params = new URLSearchParams(initDataRaw);
  const hash = params.get("hash");
  if (!hash) return null;

  const authDate = Number(params.get("auth_date") || 0);
  const nowSec = Math.floor(Date.now() / 1000);
  // 24 hours max age
  if (!authDate || nowSec - authDate > 86400) return null;

  params.delete("hash");
  const checkString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

  const secretKey = crypto
    .createHmac("sha256", "WebAppData")
    .update(BOT_TOKEN)
    .digest();

  const computedHash = crypto
    .createHmac("sha256", secretKey)
    .update(checkString)
    .digest("hex");

  if (computedHash !== hash) return null;

  let user = null;
  try {
    user = JSON.parse(params.get("user") || "null");
  } catch {
    return null;
  }
  if (!user || !user.id) return null;
  return user;
}

async function isBanned(userId) {
  if (ADMIN_IDS.includes(String(userId))) return false;
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/banned_users?user_id=eq.${encodeURIComponent(String(userId))}&select=user_id`,
    { headers: sbHeaders() }
  );
  const rows = await res.json();
  return Array.isArray(rows) && rows.length > 0;
}

async function hasActiveSubscription(userId, episodeId) {
  if (ADMIN_IDS.includes(String(userId))) return true;

  const subRes = await fetch(
    `${SUPABASE_URL}/rest/v1/user_subscriptions?user_id=eq.${encodeURIComponent(String(userId))}&select=anime_name,expires_at`,
    { headers: sbHeaders() }
  );
  const subs = await subRes.json();
  if (!Array.isArray(subs) || subs.length === 0) return false;

  const now = Date.now();
  const activeNames = [];
  for (const s of subs) {
    const exp = Date.parse(s.expires_at);
    const anime = String(s.anime_name || "").trim().toLowerCase().replace(/\s+/g, " ");
    if (exp && !Number.isNaN(exp) && exp > now && anime) {
      if (anime === "all") return true;
      activeNames.push(anime);
    }
  }
  if (!activeNames.length) return false;

  const epRes = await fetch(
    `${SUPABASE_URL}/rest/v1/episodes?id=eq.${encodeURIComponent(String(episodeId))}&select=anime_name`,
    { headers: sbHeaders() }
  );
  const eps = await epRes.json();
  if (!Array.isArray(eps) || !eps.length) return false;

  const epAnime = String(eps[0].anime_name || "").trim().toLowerCase().replace(/\s+/g, " ");
  return activeNames.some(
    (a) => a === epAnime || epAnime.includes(a) || a.includes(epAnime)
  );
}

async function notifyAdminsLeakStrike(user, episodeId, reason) {
  const uid = String(user?.id || "unknown");
  const fullName = [user?.first_name, user?.last_name].filter(Boolean).join(" ") || "Unknown";
  const handle = user?.username ? `@${user.username}` : "no_username";
  const text =
    `🚨 *Security / Leak Alert*\n\n` +
    `• *User:* ${fullName} (${handle})\n` +
    `• *User ID:* \`${uid}\`\n` +
    `• *Episode:* \`${episodeId || "N/A"}\`\n` +
    `• *Reason:* ${reason}`;

  for (const adminId of ADMIN_IDS) {
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: adminId,
        text,
        parse_mode: "Markdown",
        disable_web_page_preview: true,
      }),
    }).catch(() => {});
  }
}

export async function handleGetWatchToken(req, res) {
  try {
    const initData = req.headers["x-telegram-init-data"] || "";
    const tgUser = verifyTelegramInitData(initData);
    const requestedUid = String(req.query.userId || "").trim();
    const episodeId = String(req.query.episodeId || "").trim();

    if (!tgUser || !episodeId) {
      return res.status(401).json({ success: false, error: "Invalid Mini App session" });
    }
    if (requestedUid && requestedUid !== String(tgUser.id)) {
      await notifyAdminsLeakStrike(tgUser, episodeId, "User ID mismatch during token request");
      return res.status(403).json({ success: false, error: "User mismatch" });
    }

    const uid = String(tgUser.id);
    if (await isBanned(uid)) {
      return res.status(403).json({ success: false, error: "User is banned" });
    }
    if (!(await hasActiveSubscription(uid, episodeId))) {
      return res.status(403).json({ success: false, error: "No active premium access" });
    }

    const token = crypto.randomBytes(24).toString("hex");
    const expiresAt = new Date(Date.now() + 2 * 60 * 1000).toISOString();

    const ins = await fetch(`${SUPABASE_URL}/rest/v1/episode_tokens`, {
      method: "POST",
      headers: sbHeaders({ Prefer: "return=minimal" }),
      body: JSON.stringify({
        token,
        episode_id: episodeId,
        user_id: uid,
        uses: 0,
        expires_at: expiresAt,
      }),
    });

    if (!ins.ok) {
      return res.status(500).json({ success: false, error: "Token create failed" });
    }

    return res.status(200).json({ success: true, token });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleConsumeWatchToken(req, res) {
  try {
    const initData = req.headers["x-telegram-init-data"] || "";
    const tgUser = verifyTelegramInitData(initData);
    const { token, episodeId } = req.body || {};

    if (!tgUser || !token) {
      return res.status(401).json({ valid: false, error: "Unauthorized" });
    }

    const uid = String(tgUser.id);
    if (await isBanned(uid)) {
      return res.status(403).json({ valid: false, error: "Banned" });
    }

    // Fetch token record first to inspect reuse / owner mismatch
    const lookupRes = await fetch(
      `${SUPABASE_URL}/rest/v1/episode_tokens?token=eq.${encodeURIComponent(token)}&select=id,user_id,episode_id,uses,expires_at`,
      { headers: sbHeaders() }
    );
    const rows = await lookupRes.json();
    const record = Array.isArray(rows) ? rows[0] : null;

    if (!record) {
      return res.status(404).json({ valid: false, error: "Token not found" });
    }

    if (String(record.user_id) !== uid) {
      await notifyAdminsLeakStrike(tgUser, record.episode_id || episodeId, "Forwarded/shared token used by another user");
      return res.status(403).json({ valid: false, error: "Token belongs to another user" });
    }

    const nowIso = new Date().toISOString();
    // Atomic conditional update: only succeeds if uses == 0 and expires_at > now
    const claimRes = await fetch(
      `${SUPABASE_URL}/rest/v1/episode_tokens?id=eq.${record.id}&uses=eq.0&expires_at=gt.${encodeURIComponent(nowIso)}`,
      {
        method: "PATCH",
        headers: sbHeaders({ Prefer: "return=representation" }),
        body: JSON.stringify({ uses: 1 }),
      }
    );
    const claimed = await claimRes.json();

    if (!Array.isArray(claimed) || claimed.length === 0) {
      // Token already used or expired -> record repeat attempt & alert admin
      await fetch(`${SUPABASE_URL}/rest/v1/episode_tokens?id=eq.${record.id}`, {
        method: "PATCH",
        headers: sbHeaders({ Prefer: "return=minimal" }),
        body: JSON.stringify({ uses: Number(record.uses || 1) + 1 }),
      });
      await notifyAdminsLeakStrike(tgUser, record.episode_id, "Reused or expired token attempt");
      return res.status(409).json({ valid: false, error: "Token already used or expired" });
    }

    const epRes = await fetch(
      `${SUPABASE_URL}/rest/v1/episodes?id=eq.${encodeURIComponent(record.episode_id)}&select=video_url,title,episode_number`,
      { headers: sbHeaders() }
    );
    const epRows = await epRes.json();
    const ep = Array.isArray(epRows) ? epRows[0] : null;

    if (!ep || !ep.video_url) {
      return res.status(404).json({ valid: false, error: "Episode stream missing" });
    }

    return res.status(200).json({
      valid: true,
      videoUrl: ep.video_url,
      user: {
        id: uid,
        name: [tgUser.first_name, tgUser.last_name].filter(Boolean).join(" ") || "Viewer",
        username: tgUser.username ? `@${tgUser.username}` : "",
      },
    });
  } catch (err) {
    return res.status(500).json({ valid: false, error: err.message });
  }
}
