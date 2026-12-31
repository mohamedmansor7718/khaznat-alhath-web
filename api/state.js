const globalStore = globalThis.__LUCK_VAULT_STORE__ || {
    config: {
        secretNumbers: [5, 12, 19],
        roundId: 1,
        rewardAmount: 200,
        adminPin: "771848484mm",
        adminWhatsapp: "967771848484",
        hasWinnerInCurrentRound: false,
        lastWinnerText: "أنت الرابح التالي! الجائزة الحالية 200$ فوراً.",
        pinUpdatedAt: 0
    },
    phoneCredits: {},
    deposits: [],
    winners: [],
    updatedAt: Date.now()
};
globalThis.__LUCK_VAULT_STORE__ = globalStore;

const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const ENV_ADMIN_PIN = process.env.ADMIN_PIN ? String(process.env.ADMIN_PIN).trim() : null;
const STORE_KEY = "luck_vault_state_v1";

function normalizePin(val) {
    return String(val || "").replace(/\s+/g, "").trim();
}

function isAuthorizedPin(enteredPin, current) {
    const cleanEntered = normalizePin(enteredPin);
    if (!cleanEntered) return false;
    const storedPin = normalizePin(current.config.adminPin);
    const envPin = ENV_ADMIN_PIN ? normalizePin(ENV_ADMIN_PIN) : "";
    return cleanEntered === storedPin || (envPin && cleanEntered === envPin);
}

async function readPersistentState() {
    if (!REDIS_URL || !REDIS_TOKEN) return globalStore;
    try {
        const res = await fetch(`${REDIS_URL}/get/${encodeURIComponent(STORE_KEY)}`, {
            headers: { Authorization: `Bearer ${REDIS_TOKEN}` },
            cache: "no-store"
        });
        if (!res.ok) return globalStore;
        const data = await res.json();
        if (data && data.result) {
            const parsed = JSON.parse(data.result);
            return {
                config: { ...globalStore.config, ...(parsed.config || {}) },
                phoneCredits: parsed.phoneCredits && typeof parsed.phoneCredits === "object" ? parsed.phoneCredits : {},
                deposits: Array.isArray(parsed.deposits) ? parsed.deposits : [],
                winners: Array.isArray(parsed.winners) ? parsed.winners : [],
                updatedAt: Number(parsed.updatedAt || globalStore.updatedAt || Date.now())
            };
        }
    } catch (err) {
        console.error("Redis read error:", err);
    }
    return globalStore;
}

async function writePersistentState(nextState) {
    globalStore.config = nextState.config;
    globalStore.phoneCredits = nextState.phoneCredits;
    globalStore.deposits = nextState.deposits;
    globalStore.winners = nextState.winners;
    globalStore.updatedAt = Number(nextState.updatedAt || Date.now());

    if (!REDIS_URL || !REDIS_TOKEN) return false;
    try {
        const res = await fetch(`${REDIS_URL}/pipeline`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${REDIS_TOKEN}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify([["SET", STORE_KEY, JSON.stringify(nextState)]])
        });
        if (!res.ok) {
            console.error("Redis pipeline write failed:", res.status);
            return false;
        }
        return true;
    } catch (err) {
        console.error("Redis write error:", err);
        return false;
    }
}

function sanitizePhone(phone) {
    const clean = String(phone || "").replace(/[^0-9]/g, "").trim();
    return clean.length >= 6 && clean.length <= 15 ? clean : null;
}

export default async function handler(req, res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Cache-Control", "no-store");

    if (req.method === "OPTIONS") {
        return res.status(200).end();
    }

    const current = await readPersistentState();

    if (req.method === "GET") {
        const phone = sanitizePhone(req.query?.phone);
        const credits = phone ? Number(current.phoneCredits[phone] || 0) : 0;
        const safeConfig = {
            roundId: Number(current.config.roundId || 1),
            rewardAmount: Number(current.config.rewardAmount || 200),
            adminWhatsapp: current.config.adminWhatsapp,
            hasWinnerInCurrentRound: Boolean(current.config.hasWinnerInCurrentRound),
            lastWinnerText: current.config.lastWinnerText,
            pinUpdatedAt: current.config.pinUpdatedAt || 0
        };
        return res.status(200).json({
            ok: true,
            persistent: Boolean(REDIS_URL && REDIS_TOKEN),
            config: safeConfig,
            phoneCredits: current.phoneCredits,
            updatedAt: Number(current.updatedAt || Date.now()),
            phone,
            credits,
            winners: current.winners.slice(0, 20)
        });
    }

    if (req.method === "POST") {
        try {
            const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
            const action = body.action;

            if (action === "verify_pin") {
                const valid = isAuthorizedPin(body.pin, current);
                if (!valid) {
                    return res.status(401).json({ ok: false, valid: false, error: "رمز الدخول غير صحيح" });
                }
                return res.status(200).json({
                    ok: true,
                    valid: true,
                    adminData: {
                        secretNumbers: current.config.secretNumbers,
                        roundId: Number(current.config.roundId || 1),
                        rewardAmount: Number(current.config.rewardAmount || 200),
                        adminWhatsapp: current.config.adminWhatsapp,
                        phoneCredits: current.phoneCredits,
                        deposits: current.deposits,
                        winners: current.winners.slice(0, 30)
                    }
                });
            }

            if (action === "deposit") {
                const phone = sanitizePhone(body.phone);
                if (!phone) {
                    return res.status(400).json({ ok: false, error: "رقم الهاتف غير صحيح" });
                }
                const item = {
                    id: `dep_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                    phone,
                    status: "pending",
                    attemptsCount: 3,
                    timestamp: Date.now()
                };
                current.deposits.unshift(item);
                current.deposits = current.deposits.slice(0, 100);
                current.updatedAt = Date.now();
                const saved = await writePersistentState(current);
                return res.status(200).json({ ok: true, persistentSaved: saved, deposit: item });
            }

            if (action === "activate_by_phone") {
                if (!isAuthorizedPin(body.pin, current)) {
                    return res.status(401).json({ ok: false, error: "غير مصرح لك بالتفعيل" });
                }
                const phone = sanitizePhone(body.phone);
                const count = Math.max(1, Math.min(50, parseInt(body.count, 10) || 3));
                if (!phone) {
                    return res.status(400).json({ ok: false, error: "رقم الهاتف غير صحيح" });
                }
                const nextTotal = Number(current.phoneCredits[phone] || 0) + count;
                current.phoneCredits[phone] = nextTotal;

                current.deposits.forEach((d) => {
                    if (d.phone === phone && d.status === "pending") {
                        d.status = "approved";
                        d.attemptsCount = count;
                    }
                });

                current.updatedAt = Date.now();
                const saved = await writePersistentState(current);
                return res.status(200).json({ ok: true, persistentSaved: saved, phone, credits: nextTotal });
            }

            if (action === "handle_deposit") {
                if (!isAuthorizedPin(body.pin, current)) {
                    return res.status(401).json({ ok: false, error: "غير مصرح لك بمعالجة الطلبات" });
                }
                const id = String(body.id || "");
                const status = body.status === "approved" ? "approved" : "rejected";
                const target = current.deposits.find((d) => d.id === id);
                if (!target) {
                    return res.status(404).json({ ok: false, error: "الطلب غير موجود" });
                }
                target.status = status;
                let credits = Number(current.phoneCredits[target.phone] || 0);
                if (status === "approved") {
                    const addCount = Number(target.attemptsCount || 3);
                    credits += addCount;
                    current.phoneCredits[target.phone] = credits;
                }
                current.updatedAt = Date.now();
                const saved = await writePersistentState(current);
                return res.status(200).json({ ok: true, persistentSaved: saved, phone: target.phone, status, credits });
            }

            if (action === "sync_state") {
                if (!isAuthorizedPin(body.pin, current)) {
                    return res.status(401).json({ ok: false, error: "غير مصرح بالمزامنة" });
                }
                if (body.config && typeof body.config === "object") {
                    const nums = Array.isArray(body.config.secretNumbers) ? body.config.secretNumbers.map((n) => parseInt(n, 10)) : null;
                    if (nums && nums.length === 3 && nums.every((n) => !Number.isNaN(n) && n >= 1 && n <= 50)) {
                        current.config.secretNumbers = nums;
                    }
                    if (body.config.roundId !== undefined) {
                        const r = parseInt(body.config.roundId, 10);
                        if (!Number.isNaN(r) && r >= 1) current.config.roundId = r;
                    }
                    if (body.config.rewardAmount !== undefined) {
                        const rw = Number(body.config.rewardAmount);
                        if (!Number.isNaN(rw) && rw >= 0) current.config.rewardAmount = rw;
                    }
                    if (typeof body.config.adminWhatsapp === "string" && body.config.adminWhatsapp.trim().length >= 9) {
                        current.config.adminWhatsapp = body.config.adminWhatsapp.trim();
                    }
                    if (typeof body.config.adminPin === "string" && body.config.adminPin.trim().length >= 4) {
                        current.config.adminPin = body.config.adminPin.trim();
                        current.config.pinUpdatedAt = Date.now();
                    }
                }
                if (body.phoneCredits && typeof body.phoneCredits === "object") {
                    Object.entries(body.phoneCredits).forEach(([k, v]) => {
                        const cleanPhone = sanitizePhone(k);
                        if (cleanPhone) {
                            current.phoneCredits[cleanPhone] = Math.max(0, Number(v) || 0);
                        }
                    });
                }
                current.updatedAt = Date.now();
                const saved = await writePersistentState(current);
                return res.status(200).json({
                    ok: true,
                    persistent: Boolean(REDIS_URL && REDIS_TOKEN),
                    persistentSaved: saved,
                    updatedAt: current.updatedAt
                });
            }

            if (action === "save_settings") {
                if (!isAuthorizedPin(body.pin, current)) {
                    return res.status(401).json({ ok: false, error: "رمز الدخول غير صحيح" });
                }

                const nums = Array.isArray(body.secretNumbers) ? body.secretNumbers.map((n) => parseInt(n, 10)) : null;
                if (nums && nums.length === 3 && nums.every((n) => !Number.isNaN(n) && n >= 1 && n <= 50)) {
                    current.config.secretNumbers = nums;
                }

                if (body.roundId !== undefined && body.roundId !== null && body.roundId !== "") {
                    const explicitRound = parseInt(body.roundId, 10);
                    if (!Number.isNaN(explicitRound) && explicitRound >= 1 && explicitRound <= 1000000) {
                        current.config.roundId = explicitRound;
                    }
                }

                if (body.rewardAmount !== undefined && body.rewardAmount !== null && body.rewardAmount !== "") {
                    const reward = Number(body.rewardAmount);
                    if (!Number.isNaN(reward) && reward >= 0 && reward <= 100000000) {
                        current.config.rewardAmount = Math.round(reward);
                    }
                }
                if (typeof body.adminPin === "string" && body.adminPin.trim().length >= 4) {
                    current.config.adminPin = body.adminPin.trim();
                    current.config.pinUpdatedAt = Date.now();
                }
                if (typeof body.adminWhatsapp === "string" && body.adminWhatsapp.trim().length >= 9) {
                    current.config.adminWhatsapp = body.adminWhatsapp.trim();
                }
                current.updatedAt = Date.now();
                const saved = await writePersistentState(current);
                return res.status(200).json({
                    ok: true,
                    persistent: Boolean(REDIS_URL && REDIS_TOKEN),
                    persistentSaved: saved,
                    config: {
                        roundId: Number(current.config.roundId || 1),
                        rewardAmount: Number(current.config.rewardAmount || 200),
                        adminWhatsapp: current.config.adminWhatsapp,
                        hasWinnerInCurrentRound: Boolean(current.config.hasWinnerInCurrentRound),
                        lastWinnerText: current.config.lastWinnerText,
                        pinUpdatedAt: current.config.pinUpdatedAt || 0
                    }
                });
            }

            return res.status(400).json({ ok: false, error: "إجراء غير معروف" });
        } catch (err) {
            console.error("API POST error:", err);
            return res.status(500).json({ ok: false, error: "خطأ في الخادم" });
        }
    }

    return res.status(405).json({ ok: false, error: "Method not allowed" });
}
