const express = require('express');
const crypto = require('crypto');

const app = express();
app.use(express.json());

const SUPABASE_URL = (process.env.SUPABASE_URL || "https://knefbynsdhgjuhlklyvu.supabase.co").replace(/\/+$/, "");
const SUPABASE_KEY = process.env.SUPABASE_KEY || "sb_publishable_tZxPCR45AXkjm73Fq81YAQ_VHEsGZVJ";
const BOT_TOKEN = process.env.BOT_TOKEN || "8934334004:AAESWVI3LqraM8eztb9tJldPOkzXGn0tI2c";
const ADMIN_TELEGRAM_IDS = (process.env.ADMIN_TELEGRAM_IDS || "6144546817,8528056660")
    .split(',')
    .map(id => id.trim())
    .filter(Boolean);

const MAX_TOKEN_USES = 1;
const TOKEN_EXPIRY_MS = 2 * 60 * 1000; // 2 minutes strict window
const MAX_INIT_DATA_AGE_SECONDS = 5 * 60; // 5 minutes
const AUTO_BAN_ON_LEAK = true; // Leak / forward / tamper attempt par auto-ban

function getSupabaseHeaders(withJson = false) {
    const h = {
        "apikey": SUPABASE_KEY,
        "Authorization": `Bearer ${SUPABASE_KEY}`
    };
    if (withJson) {
        h["Content-Type"] = "application/json";
    }
    return h;
}

function normalizeServersList(videoUrlInput, serversInput) {
    let rawList = [];

    if (Array.isArray(serversInput)) {
        rawList = serversInput;
    } else if (Array.isArray(videoUrlInput)) {
        rawList = videoUrlInput;
    } else if (typeof videoUrlInput === 'string') {
        const trimmed = videoUrlInput.trim();
        if (trimmed.startsWith('[')) {
            try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) rawList = parsed;
            } catch (_) {
                rawList = [trimmed];
            }
        } else if (trimmed) {
            rawList = [trimmed];
        }
    }

    return rawList
        .map((item, idx) => {
            if (typeof item === 'string') {
                const url = item.trim();
                return url ? { name: `Server ${idx + 1}`, url } : null;
            }
            if (item && typeof item === 'object') {
                const url = (item.url || '').toString().trim();
                const name = (item.name || `Server ${idx + 1}`).toString().trim();
                return url ? { name, url } : null;
            }
            return null;
        })
        .filter(Boolean);
}

function parseInitDataUser(initDataHeader) {
    if (!initDataHeader) return null;
    try {
        const params = new URLSearchParams(initDataHeader);
        const userRaw = params.get("user");
        if (!userRaw) return null;
        const parsedUser = JSON.parse(userRaw);
        if (!parsedUser || !parsedUser.id) return null;
        return {
            id: String(parsedUser.id).trim(),
            firstName: (parsedUser.first_name || "").toString().trim(),
            lastName: (parsedUser.last_name || "").toString().trim(),
            username: (parsedUser.username || "").toString().trim()
        };
    } catch (_) {
        return null;
    }
}

function verifyTelegramInitDataSignature(initDataHeader, botToken) {
    if (!initDataHeader || !botToken) return false;
    try {
        const params = new URLSearchParams(initDataHeader);
        const hash = params.get("hash");
        if (!hash) return false;

        params.delete("hash");
        const pairs = [];
        for (const [key, value] of params.entries()) {
            pairs.push(`${key}=${value}`);
        }
        pairs.sort();
        const dataCheckString = pairs.join("\n");

        const secretKey = crypto
            .createHmac("sha256", "WebAppData")
            .update(botToken)
            .digest();

        const computedHash = crypto
            .createHmac("sha256", secretKey)
            .update(dataCheckString)
            .digest("hex");

        const a = Buffer.from(computedHash, "hex");
        const b = Buffer.from(hash, "hex");
        if (a.length !== b.length) return false;
        return crypto.timingSafeEqual(a, b);
    } catch (_) {
        return false;
    }
}

function isInitDataFresh(initDataHeader, maxAgeSec = MAX_INIT_DATA_AGE_SECONDS) {
    try {
        const params = new URLSearchParams(initDataHeader);
        const authDateRaw = Number(params.get("auth_date") || 0);
        if (!Number.isFinite(authDateRaw) || authDateRaw <= 0) return false;
        const nowSec = Math.floor(Date.now() / 1000);
        return (nowSec - authDateRaw) <= maxAgeSec;
    } catch (_) {
        return false;
    }
}

function extractUserIdFromInitData(initDataHeader) {
    const u = parseInitDataUser(initDataHeader);
    return u ? u.id : "";
}

function isAdminRequest(req) {
    const headerAdminId = (req.headers["x-admin-id"] || "").toString().trim();
    const initDataRaw = (req.headers["x-telegram-init-data"] || "").toString().trim();
    const initDataUserId = extractUserIdFromInitData(initDataRaw);
    const candidateId = initDataUserId || headerAdminId;
    return Boolean(candidateId && ADMIN_TELEGRAM_IDS.includes(candidateId));
}

function buildFullRequestUrl(req) {
    const proto = (req.headers["x-forwarded-proto"] || req.protocol || "https").toString().split(",")[0].trim();
    const host = (req.headers["x-forwarded-host"] || req.get("host") || "").toString().trim();
    const rawPath = (req.originalUrl || req.url || "").toString().trim();
    if (host && rawPath) {
        return `${proto}://${host}${rawPath}`;
    }
    return rawPath || "Unknown Link";
}

async function autoBanUserIfEnabled(userId) {
    if (!AUTO_BAN_ON_LEAK || !userId || ADMIN_TELEGRAM_IDS.includes(String(userId))) return false;
    try {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/banned_users`, {
            method: 'POST',
            headers: {
                ...getSupabaseHeaders(true),
                "Prefer": "resolution=ignore-duplicates,return=minimal"
            },
            body: JSON.stringify({ user_id: String(userId) })
        });
        return res.ok;
    } catch (_) {
        return false;
    }
}

async function fetchTelegramUserDisplay(userId, fallbackUserObj = null) {
    const uid = String(userId || "").trim();
    if (!uid) return "Unknown User";

    if (fallbackUserObj && String(fallbackUserObj.id || "").trim() === uid) {
        const fullName = [fallbackUserObj.firstName, fallbackUserObj.lastName].filter(Boolean).join(" ").trim();
        const uname = fallbackUserObj.username ? `@${fallbackUserObj.username}` : "";
        if (fullName && uname) return `${fullName} (${uname})`;
        if (fullName) return fullName;
        if (uname) return uname;
    }

    try {
        const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getChat?chat_id=${encodeURIComponent(uid)}`);
        const data = await res.json();
        if (data && data.ok && data.result) {
            const u = data.result;
            const fullName = [u.first_name, u.last_name].filter(Boolean).join(" ").trim();
            const uname = u.username ? `@${u.username}` : "";
            if (fullName && uname) return `${fullName} (${uname})`;
            if (fullName) return fullName;
            if (uname) return uname;
        }
    } catch (_) {}

    return `User ${uid}`;
}

async function notifyAdmins(text) {
    for (const adminId of ADMIN_TELEGRAM_IDS) {
        try {
            await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
                method: 'POST',
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    chat_id: adminId,
                    text,
                    parse_mode: "Markdown",
                    disable_web_page_preview: true
                })
            });
        } catch (err) {
            console.log("Admin notify error:", err);
        }
    }
}

app.get('/api', (req, res) => {
    res.json({ status: "ok", message: "Vercel Backend & Stream API is Active!" });
});

app.get('/api/episodes', async (req, res) => {
    try {
        const response = await fetch(`${SUPABASE_URL}/rest/v1/episodes?select=*&order=created_at.desc`, {
            headers: getSupabaseHeaders(false)
        });
        const data = await response.json().catch(() => []);
        res.status(response.ok ? 200 : 500).json(data);
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/episodes', async (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ success: false, error: "Unauthorized admin access." });
    }

    try {
        const { animeName, episodeNumber, title, videoUrl, servers, adLink } = req.body;
        const epId = "ep_" + Date.now();

        const serverList = normalizeServersList(videoUrl, servers);
        if (serverList.length === 0) {
            return res.status(400).json({ success: false, error: "At least one valid video URL is required." });
        }

        const storedVideoValue = serverList.length > 1
            ? JSON.stringify(serverList.map(s => s.url))
            : serverList[0].url;

        const payload = {
            id: epId,
            anime_name: animeName,
            episode_number: episodeNumber,
            title: title || null,
            video_url: storedVideoValue,
            ad_link: adLink || null
        };

        const response = await fetch(`${SUPABASE_URL}/rest/v1/episodes`, {
            method: 'POST',
            headers: { ...getSupabaseHeaders(true), "Prefer": "return=minimal" },
            body: JSON.stringify(payload)
        });

        if (response.ok) {
            res.json({ success: true, id: epId, servers: serverList, message: "Episode published successfully!" });
        } else {
            const err = await response.text();
            res.status(500).json({ success: false, error: err });
        }
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.put('/api/episodes/:id', async (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ success: false, error: "Unauthorized admin access." });
    }

    try {
        const episodeId = req.params.id;
        const { animeName, episodeNumber, title, videoUrl, servers, adLink } = req.body;

        const serverList = normalizeServersList(videoUrl, servers);
        if (serverList.length === 0) {
            return res.status(400).json({ success: false, error: "At least one valid video URL is required." });
        }

        const storedVideoValue = serverList.length > 1
            ? JSON.stringify(serverList.map(s => s.url))
            : serverList[0].url;

        const updatePayload = {
            anime_name: animeName,
            episode_number: episodeNumber,
            title: title || null,
            video_url: storedVideoValue
        };
        if (adLink !== undefined) {
            updatePayload.ad_link = adLink;
        }

        const response = await fetch(`${SUPABASE_URL}/rest/v1/episodes?id=eq.${encodeURIComponent(episodeId)}`, {
            method: 'PATCH',
            headers: { ...getSupabaseHeaders(true), "Prefer": "return=minimal" },
            body: JSON.stringify(updatePayload)
        });

        if (response.ok) {
            res.json({ success: true, servers: serverList, message: "Episode updated successfully!" });
        } else {
            const err = await response.text();
            res.status(500).json({ success: false, error: err });
        }
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.delete('/api/episodes/:id', async (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ success: false, error: "Unauthorized admin access." });
    }

    try {
        const episodeId = req.params.id;
        const response = await fetch(`${SUPABASE_URL}/rest/v1/episodes?id=eq.${encodeURIComponent(episodeId)}`, {
            method: 'DELETE',
            headers: { ...getSupabaseHeaders(false), "Prefer": "return=minimal" }
        });

        if (response.ok || response.status === 204) {
            res.json({ success: true, message: "Episode deleted successfully!" });
        } else {
            const err = await response.text();
            res.status(500).json({ success: false, error: err });
        }
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Token Generate Endpoint
app.get('/api/get-watch-token', async (req, res) => {
    try {
        const episodeId = (req.query.episodeId || "").toString().trim();
        const userId = (req.query.userId || "").toString().trim();

        if (!episodeId || !userId) {
            return res.status(400).json({ success: false, message: "Missing parameters" });
        }

        if (!ADMIN_TELEGRAM_IDS.includes(userId)) {
            const banRes = await fetch(
                `${SUPABASE_URL}/rest/v1/banned_users?user_id=eq.${encodeURIComponent(userId)}&select=user_id`,
                { headers: getSupabaseHeaders(false) }
            );
            if (banRes.ok) {
                const banList = await banRes.json().catch(() => []);
                if (Array.isArray(banList) && banList.length > 0) {
                    return res.status(403).json({ success: false, message: "User is banned" });
                }
            }
        }

        const epCheckRes = await fetch(
            `${SUPABASE_URL}/rest/v1/episodes?id=eq.${encodeURIComponent(episodeId)}&select=id`,
            { headers: getSupabaseHeaders(false) }
        );
        if (epCheckRes.ok) {
            const epList = await epCheckRes.json().catch(() => []);
            if (!Array.isArray(epList) || epList.length === 0) {
                return res.status(404).json({ success: false, message: "Episode not found" });
            }
        }

        const token = crypto.randomBytes(20).toString('hex');
        const expiresAt = new Date(Date.now() + TOKEN_EXPIRY_MS).toISOString();

        const payload = {
            token,
            episode_id: episodeId,
            user_id: userId,
            uses: 0,
            expires_at: expiresAt
        };

        const response = await fetch(`${SUPABASE_URL}/rest/v1/episode_tokens`, {
            method: 'POST',
            headers: { ...getSupabaseHeaders(true), "Prefer": "return=minimal" },
            body: JSON.stringify(payload)
        });

        if (response.ok) {
            return res.json({
                success: true,
                token,
                expiresInSeconds: Math.floor(TOKEN_EXPIRY_MS / 1000),
                maxUses: MAX_TOKEN_USES
            });
        } else {
            const errText = await response.text();
            return res.status(500).json({ success: false, message: "Database error: " + errText });
        }
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

// Token Verify Endpoint (Atomic Consumption + auth_date + Auto-Ban + Owner/Opener/Link Leak Alert)
app.get('/api/verify-token', async (req, res) => {
    try {
        const token = (req.query.token || "").toString().trim();
        const queryUserId = (req.query.userId || "").toString().trim();
        const initDataHeader = (req.headers["x-telegram-init-data"] || "").toString().trim();
        const parsedInitUser = parseInitDataUser(initDataHeader);
        const verifiedTgUserId = parsedInitUser ? parsedInitUser.id : "";
        const openedLinkUrl = buildFullRequestUrl(req);

        if (!token) {
            return res.status(400).json({ success: false, message: "Token missing" });
        }

        const headers = getSupabaseHeaders(false);

        const tokenLookupRes = await fetch(
            `${SUPABASE_URL}/rest/v1/episode_tokens?token=eq.${encodeURIComponent(token)}&select=*`,
            { headers }
        );
        const tokenRows = await tokenLookupRes.json().catch(() => []);
        const tokenData = (Array.isArray(tokenRows) && tokenRows.length > 0) ? tokenRows[0] : null;
        const originalUserId = tokenData ? String(tokenData.user_id || "").trim() : "";

        let epLabel = tokenData ? tokenData.episode_id : "Unknown Episode";
        let epRow = {};
        if (tokenData && tokenData.episode_id) {
            const epLookupRes = await fetch(
                `${SUPABASE_URL}/rest/v1/episodes?id=eq.${encodeURIComponent(tokenData.episode_id)}&select=video_url,anime_name,episode_number`,
                { headers }
            );
            const epRows = await epLookupRes.json().catch(() => []);
            if (Array.isArray(epRows) && epRows.length > 0) {
                epRow = epRows[0];
                epLabel = epRow.anime_name
                    ? `${epRow.anime_name}${epRow.episode_number ? ` (Ep ${epRow.episode_number})` : ""}`
                    : tokenData.episode_id;
            }
        }

        const ownerDisplay = originalUserId
            ? await fetchTelegramUserDisplay(originalUserId, null)
            : "Unknown Owner";

        if (!initDataHeader || !verifiedTgUserId) {
            await notifyAdmins(
                `🚨 *FORWARDED / EXTERNAL LINK OPEN (ID NOT DETECTED)!*\n\n` +
                `💎 *Premium Owner:* **${ownerDisplay}**\n` +
                `🆔 *Premium Owner ID:* \`${originalUserId || "Not Found"}\`\n\n` +
                `🕵️ *Opener ID:* \`Not Detected (External / Missing initData)\`\n` +
                `🔗 *Opened Link:* \`${openedLinkUrl}\`\n` +
                `🎬 *Episode:* *${epLabel}* (\`${tokenData ? tokenData.episode_id : "N/A"}\`)\n` +
                `🕒 *Time (UTC):* \`${new Date().toISOString().slice(0, 19)}\``
            );

            return res.status(403).json({
                success: false,
                message: "Chrome ya external browser mein open nahi hoga! Yeh sirf Telegram Mini App ke andar chalega."
            });
        }

        const isValidSig = verifyTelegramInitDataSignature(initDataHeader, BOT_TOKEN);
        if (!isValidSig) {
            const openerDisplay = await fetchTelegramUserDisplay(verifiedTgUserId, parsedInitUser);
            const wasBanned = await autoBanUserIfEnabled(verifiedTgUserId);

            await notifyAdmins(
                `🚨 *FORGED / INVALID SIGNATURE LINK OPEN!*\n\n` +
                `💎 *Premium Owner:* **${ownerDisplay}**\n` +
                `🆔 *Premium Owner ID:* \`${originalUserId || "Not Found"}\`\n\n` +
                `🕵️ *Link Open Karne Wala:* **${openerDisplay}**\n` +
                `🆔 *Opener ID:* \`${verifiedTgUserId}\`\n` +
                `🔨 *Auto-Ban Status:* ${wasBanned ? "Banned ✅" : "Skipped / Admin"}\n\n` +
                `🔗 *Opened Link:* \`${openedLinkUrl}\`\n` +
                `🎬 *Episode:* *${epLabel}*`
            );

            return res.status(403).json({
                success: false,
                message: "Telegram Mini App signature verify nahi ho paayi."
            });
        }

        if (!isInitDataFresh(initDataHeader)) {
            return res.status(403).json({
                success: false,
                message: "Mini App session expire ho chuka hai. Kripya bot se link dobara open karein."
            });
        }

        if (!tokenData) {
            return res.status(400).json({ success: false, message: "Invalid or expired token!" });
        }

        const uses = Number(tokenData.uses || 0);
        const expiresAt = new Date(tokenData.expires_at);

        if (verifiedTgUserId !== originalUserId) {
            const [openerDisplay, wasBanned] = await Promise.all([
                fetchTelegramUserDisplay(verifiedTgUserId, parsedInitUser),
                autoBanUserIfEnabled(verifiedTgUserId)
            ]);

            await notifyAdmins(
                `🚨 *LEAK / FORWARDED LINK OPENED!*\n\n` +
                `💎 *Premium Owner:* **${ownerDisplay}**\n` +
                `🆔 *Premium Owner ID:* \`${originalUserId}\`\n\n` +
                `🕵️ *Link Open Karne Wala:* **${openerDisplay}**\n` +
                `🆔 *Opener ID:* \`${verifiedTgUserId}\`\n` +
                `🔨 *Auto-Ban Status:* ${wasBanned ? "Banned ✅" : "Skipped / Admin"}\n\n` +
                `🔗 *Opened Link:* \`${openedLinkUrl}\`\n` +
                `🎬 *Episode:* *${epLabel}* (\`${tokenData.episode_id}\`)\n` +
                `🕒 *Time (UTC):* \`${new Date().toISOString().slice(0, 19)}\``
            );

            return res.status(403).json({
                success: false,
                message: "Yeh link kisi aur premium user ke naam par locked hai! Aapka access block/ban kar diya gaya hai aur admin ko alert bhej diya gaya hai."
            });
        }

        if (queryUserId && queryUserId !== verifiedTgUserId) {
            const [openerDisplay, wasBanned] = await Promise.all([
                fetchTelegramUserDisplay(verifiedTgUserId, parsedInitUser),
                autoBanUserIfEnabled(verifiedTgUserId)
            ]);

            await notifyAdmins(
                `⚠️ *URL USERID TAMPER ATTEMPT!*\n\n` +
                `💎 *Premium Owner:* **${ownerDisplay}**\n` +
                `🆔 *Premium Owner ID:* \`${originalUserId}\`\n\n` +
                `🕵️ *Link Open Karne Wala:* **${openerDisplay}**\n` +
                `🆔 *Opener ID:* \`${verifiedTgUserId}\`\n` +
                `🔨 *Auto-Ban Status:* ${wasBanned ? "Banned ✅" : "Skipped / Admin"}\n\n` +
                `🔗 *Opened Link:* \`${openedLinkUrl}\`\n` +
                `🎬 *Episode:* *${epLabel}*`
            );

            return res.status(403).json({
                success: false,
                message: "Link parameter mismatch detected!"
            });
        }

        if (new Date() > expiresAt) {
            return res.status(400).json({
                success: false,
                message: "Link expire ho chuki hai! (2 minute ke andar open karna zaroori tha)."
            });
        }

        if (uses >= MAX_TOKEN_USES) {
            const openerDisplay = await fetchTelegramUserDisplay(verifiedTgUserId, parsedInitUser);
            await notifyAdmins(
                `⚠️ *REPEATED TOKEN OPEN ATTEMPT*\n\n` +
                `💎 *Premium Owner:* **${ownerDisplay}**\n` +
                `🆔 *Premium Owner ID:* \`${originalUserId}\`\n` +
                `🕵️ *Opener:* **${openerDisplay}** (\`${verifiedTgUserId}\`)\n` +
                `🔗 *Opened Link:* \`${openedLinkUrl}\`\n` +
                `🎬 *Episode:* *${epLabel}* (\`${tokenData.episode_id}\`)\n` +
                `🔁 Max Use (\`${MAX_TOKEN_USES}\`) already reached.`
            );

            return res.status(400).json({
                success: false,
                message: "Yeh link sirf 1 baar use ho sakti thi aur ab expire ho chuki hai!"
            });
        }

        const nextUses = uses + 1;
        const consumeRes = await fetch(
            `${SUPABASE_URL}/rest/v1/episode_tokens?token=eq.${encodeURIComponent(token)}&uses=lt.${MAX_TOKEN_USES}`,
            {
                method: 'PATCH',
                headers: {
                    ...getSupabaseHeaders(true),
                    "Prefer": "return=representation"
                },
                body: JSON.stringify({ uses: nextUses })
            }
        );
        const consumedRows = await consumeRes.json().catch(() => []);

        if (!consumeRes.ok || !Array.isArray(consumedRows) || consumedRows.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Yeh link pehle hi use ho chuki hai ya expire ho chuki hai!"
            });
        }

        const servers = normalizeServersList(epRow.video_url || "", null);
        const videoUrl = servers.length > 0 ? servers[0].url : "";

        return res.json({
            success: true,
            episodeId: tokenData.episode_id,
            userId: originalUserId,
            uses: nextUses,
            remainingUses: Math.max(0, MAX_TOKEN_USES - nextUses),
            videoUrl,
            servers
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = app;
