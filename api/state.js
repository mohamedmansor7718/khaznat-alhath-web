const globalStore = globalThis.__LUCK_VAULT_STORE__ || {
    config: {
        secretNumbers: [7, 24, 42],
        roundId: 1,
        adminPin: "1234",
        adminWhatsapp: "967771848484",
        hasWinnerInCurrentRound: false,
        lastWinnerText: "مرحباً بكم في خزنة الحظ! خمّن الأرقام الـ 3 من 1 إلى 50 واربح 50,000 ريال يمني فوراً 💰"
    },
    phoneCredits: {},
    deposits: [],
    winners: []
};
globalThis.__LUCK_VAULT_STORE__ = globalStore;

const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const STORE_KEY = "luck_vault_state_v1";

async function readPersistentState() {
    if (!REDIS_URL || !REDIS_TOKEN) return globalStore;
    try {
        const res = await fetch(`${REDIS_URL}/get/${encodeURIComponent(STORE_KEY)}`, {
            headers: { Authorization: `Bearer ${REDIS_TOKEN}` }
        });
        if (!res.ok) return globalStore;
        const data = await res.json();
        if (data && data.result) {
            const parsed = JSON.parse(data.result);
            return {
                config: { ...globalStore.config, ...(parsed.config || {}) },
                phoneCredits: parsed.phoneCredits || {},
                deposits: Array.isArray(parsed.deposits) ? parsed.deposits : [],
                winners: Array.isArray(parsed.winners) ? parsed.winners : []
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

    if (!REDIS_URL || !REDIS_TOKEN) return;
    try {
        await fetch(`${REDIS_URL}/set/${encodeURIComponent(STORE_KEY)}`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${REDIS_TOKEN}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify(nextState)
        });
    } catch (err) {
        console.error("Redis write error:", err);
    }
}

function sanitizePhone(phone) {
    const clean = String(phone || "").replace(/[^0-9]/g, "").slice(0, 9);
    return /^\d{9}$/.test(clean) ? clean : null;
}

export default async function handler(req, res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        return res.status(200).end();
    }

    const current = await readPersistentState();

    if (req.method === "GET") {
        const phone = sanitizePhone(req.query?.phone);
        const credits = phone ? Number(current.phoneCredits[phone] || 0) : 0;
        return res.status(200).json({
            ok: true,
            persistent: Boolean(REDIS_URL && REDIS_TOKEN),
            config: current.config,
            phone,
            credits,
            phoneCredits: current.phoneCredits,
            deposits: current.deposits,
            winners: current.winners.slice(0, 20)
        });
    }

    if (req.method === "POST") {
        try {
            const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
            const action = body.action;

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
                await writePersistentState(current);
                return res.status(200).json({ ok: true, deposit: item });
            }

            if (action === "activate_by_phone") {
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

                await writePersistentState(current);
                return res.status(200).json({ ok: true, phone, credits: nextTotal });
            }

            if (action === "handle_deposit") {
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
                await writePersistentState(current);
                return res.status(200).json({ ok: true, phone: target.phone, status, credits });
            }

            if (action === "consume_attempt") {
                const phone = sanitizePhone(body.phone);
                if (!phone) {
                    return res.status(400).json({ ok: false, error: "رقم الهاتف غير صحيح" });
                }
                const prev = Number(current.phoneCredits[phone] || 0);
                if (prev <= 0) {
                    return res.status(400).json({ ok: false, error: "لا توجد محاولات متبقية", credits: 0 });
                }
                const next = prev - 1;
                current.phoneCredits[phone] = next;
                await writePersistentState(current);
                return res.status(200).json({ ok: true, phone, credits: next });
            }

            if (action === "save_settings") {
                const nums = Array.isArray(body.secretNumbers) ? body.secretNumbers.map((n) => parseInt(n, 10)) : null;
                if (nums && nums.length === 3 && nums.every((n) => !Number.isNaN(n) && n >= 1 && n <= 50)) {
                    current.config.secretNumbers = nums;
                    current.config.roundId = Number(current.config.roundId || 1) + 1;
                    current.config.hasWinnerInCurrentRound = false;
                }
                if (typeof body.adminPin === "string" && body.adminPin.trim().length >= 4) {
                    current.config.adminPin = body.adminPin.trim();
                }
                if (typeof body.adminWhatsapp === "string" && body.adminWhatsapp.trim().length >= 9) {
                    current.config.adminWhatsapp = body.adminWhatsapp.trim();
                }
                await writePersistentState(current);
                return res.status(200).json({ ok: true, config: current.config });
            }

            if (action === "record_winner") {
                const phone = sanitizePhone(body.phone);
                if (!phone) {
                    return res.status(400).json({ ok: false, error: "رقم الهاتف غير صحيح" });
                }
                const masked = `${phone.slice(0, 3)}***${phone.slice(-3)}`;
                const winText = `🎉 مبروك! فاز صاحب الرقم (${masked}) بمبلغ 50,000 ريال يمني في الجولة #${current.config.roundId}!`;
                current.config.hasWinnerInCurrentRound = true;
                current.config.lastWinnerText = winText;
                current.winners.unshift({
                    id: `win_${Date.now()}`,
                    phone,
                    roundId: current.config.roundId,
                    numbers: current.config.secretNumbers.join(" - "),
                    timestamp: Date.now()
                });
                current.winners = current.winners.slice(0, 50);
                await writePersistentState(current);
                return res.status(200).json({ ok: true, lastWinnerText: winText });
            }

            return res.status(400).json({ ok: false, error: "إجراء غير معروف" });
        } catch (err) {
            console.error("API POST error:", err);
            return res.status(500).json({ ok: false, error: "خطأ في الخادم" });
        }
    }

    return res.status(405).json({ ok: false, error: "Method not allowed" });
}
