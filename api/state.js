const globalStore = globalThis.__LUCK_VAULT_STORE__ || {
    config: {
        secretNumbers: [7, 24, 42],
        roundId: 1,
        rewardAmount: 50000,
        adminPin: "771848484mm",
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
const ENV_ADMIN_PIN = process.env.ADMIN_PIN ? String(process.env.ADMIN_PIN).trim() : null;
const STORE_KEY = "luck_vault_state_v1";

function getEffectivePin(current) {
    return String(ENV_ADMIN_PIN || current.config.adminPin || "771848484mm").replace(/\s+/g, "").trim();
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
            rewardAmount: Number(current.config.rewardAmount || 50000),
            adminWhatsapp: current.config.adminWhatsapp,
            hasWinnerInCurrentRound: Boolean(current.config.hasWinnerInCurrentRound),
            lastWinnerText: current.config.lastWinnerText,
            pinUpdatedAt: current.config.pinUpdatedAt || 0
        };
        return res.status(200).json({
            ok: true,
            persistent: Boolean(REDIS_URL && REDIS_TOKEN),
            config: safeConfig,
            phone,
            credits,
            winners: current.winners.slice(0, 20)
        });
    }

    if (req.method === "POST") {
        try {
            const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
            const action = body.action;
            const effectivePin = getEffectivePin(current);

            if (action === "verify_pin") {
                const pin = String(body.pin || "").replace(/\s+/g, "").trim();
                const valid = pin.length > 0 && pin === effectivePin;
                if (!valid) {
                    return res.status(401).json({ ok: false, valid: false, error: "رمز الدخول غير صحيح" });
                }
                return res.status(200).json({
                    ok: true,
                    valid: true,
                    adminData: {
                        secretNumbers: current.config.secretNumbers,
                        roundId: Number(current.config.roundId || 1),
                        rewardAmount: Number(current.config.rewardAmount || 50000),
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
                await writePersistentState(current);
                return res.status(200).json({ ok: true, deposit: item });
            }

            if (action === "activate_by_phone") {
                const pin = String(body.pin || "").trim();
                if (pin !== effectivePin) {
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

                await writePersistentState(current);
                return res.status(200).json({ ok: true, phone, credits: nextTotal });
            }

            if (action === "handle_deposit") {
                const pin = String(body.pin || "").trim();
                if (pin !== effectivePin) {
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
                await writePersistentState(current);
                return res.status(200).json({ ok: true, phone: target.phone, status, credits });
            }

            if (action === "verify_guess") {
                const phone = sanitizePhone(body.phone);
                if (!phone) {
                    return res.status(400).json({ ok: false, error: "رقم الهاتف غير صحيح" });
                }
                const prev = Number(current.phoneCredits[phone] || 0);
                if (prev <= 0) {
                    return res.status(400).json({ ok: false, error: "لا توجد محاولات متبقية", credits: 0 });
                }
                const guesses = Array.isArray(body.guesses) ? body.guesses.map((n) => parseInt(n, 10)) : [];
                if (guesses.length !== 3 || guesses.some((n) => Number.isNaN(n) || n < 1 || n > 50)) {
                    return res.status(400).json({ ok: false, error: "أدخل 3 أرقام صحيحة بين 1 و 50" });
                }

                const nextCredits = prev - 1;
                current.phoneCredits[phone] = nextCredits;

                const unlocked = [0, 1, 2].map((i) => guesses[i] === current.config.secretNumbers[i]);
                const won = unlocked.every(Boolean);
                let lastWinnerText = current.config.lastWinnerText;

                if (won) {
                    const rewardAmount = Number(current.config.rewardAmount || 50000);
                    const formattedReward = rewardAmount.toLocaleString("en-US");
                    const masked = `${phone.slice(0, 3)}***${phone.slice(-3)}`;
                    lastWinnerText = `🎉 مبروك! فاز صاحب الرقم (${masked}) بمبلغ ${formattedReward} ريال يمني في الجولة #${current.config.roundId}!`;
                    // لا نغيّر roundId أو أي إعداد تلقائياً عند الفوز؛ تبقى الإعدادات كما حفظها المدير
                    current.config.hasWinnerInCurrentRound = true;
                    current.config.lastWinnerText = lastWinnerText;
                    current.winners.unshift({
                        id: `win_${Date.now()}`,
                        phone,
                        roundId: current.config.roundId,
                        rewardAmount,
                        numbers: current.config.secretNumbers.join(" - "),
                        timestamp: Date.now()
                    });
                    current.winners = current.winners.slice(0, 50);
                }

                await writePersistentState(current);
                return res.status(200).json({
                    ok: true,
                    credits: nextCredits,
                    unlocked,
                    won,
                    roundId: current.config.roundId,
                    lastWinnerText
                });
            }

            if (action === "save_settings") {
                const pin = String(body.pin || "").trim();
                if (pin !== effectivePin) {
                    return res.status(401).json({ ok: false, error: "رمز الدخول غير صحيح" });
                }

                // تحديث الأرقام السرية فقط إذا أرسلها المدير صراحة، دون تغيير roundId أو أرصدة المحاولات
                const nums = Array.isArray(body.secretNumbers) ? body.secretNumbers.map((n) => parseInt(n, 10)) : null;
                if (nums && nums.length === 3 && nums.every((n) => !Number.isNaN(n) && n >= 1 && n <= 50)) {
                    current.config.secretNumbers = nums;
                }

                // تغيير رقم الجولة يتم فقط إذا أرسل المدير roundId صريحاً بموافقته
                if (body.roundId !== undefined && body.roundId !== null && body.roundId !== "") {
                    const explicitRound = parseInt(body.roundId, 10);
                    if (!Number.isNaN(explicitRound) && explicitRound >= 1 && explicitRound <= 1000000) {
                        current.config.roundId = explicitRound;
                    }
                }

                if (body.rewardAmount !== undefined && body.rewardAmount !== null && body.rewardAmount !== "") {
                    const reward = Number(body.rewardAmount);
                    if (!Number.isNaN(reward) && reward >= 100 && reward <= 100000000) {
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
                await writePersistentState(current);
                return res.status(200).json({
                    ok: true,
                    persistent: Boolean(REDIS_URL && REDIS_TOKEN),
                    envPinLocked: Boolean(ENV_ADMIN_PIN),
                    config: {
                        roundId: Number(current.config.roundId || 1),
                        rewardAmount: Number(current.config.rewardAmount || 50000),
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
