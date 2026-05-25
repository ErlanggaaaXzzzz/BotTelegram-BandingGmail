require('dotenv').config()

const TelegramBot = require('node-telegram-bot-api');
const fs = require('fs-extra');
const path = require('path');
const nodemailer = require('nodemailer');
const axios = require('axios');
const pino = require('pino');
const Imap = require('node-imap');
const { simpleParser } = require('mailparser');
const { OpenAI } = require('openai');
const { 
    makeWASocket, 
    useMultiFileAuthState, 
    DisconnectReason, 
    fetchLatestBaileysVersion 
} = require('baileys');

// Setup bot & koneksi
const TOKEN = '8954616632:AAEwpeDfGRv7LaI2q361ggqjeou2Er3tGlg';
const bot = new TelegramBot(TOKEN, { polling: true });
const logger = pino({ level: 'silent' });

const OPENAI_API_KEY = process.env.OPENAI_API_KEY

const DB_DIR = path.join(__dirname, 'database');
const SESSIONS_DIR = path.join(__dirname, 'sessions');

fs.ensureDirSync(DB_DIR);
fs.ensureDirSync(SESSIONS_DIR);

const DB_PATHS = {
    users: path.join(DB_DIR, 'users.json'),
    gmail: path.join(DB_DIR, 'gmail.json'),
    template: path.join(DB_DIR, 'template.json'),
    wa_sender: path.join(DB_DIR, 'wa_sender.json'),
    settings: path.join(DB_DIR, 'settings.json')
};

// Init database otomatis kalau file belum ada
Object.values(DB_PATHS).forEach(p => {
    if (!fs.existsSync(p)) fs.writeJsonSync(p, {});
});

const userState = {}; 
const waConnections = {}; 
const rateLimitCache = {};
const activeImapListeners = {}; // Menyimpan instance imap yang sedang berjalan

const SPEED_DELAYS = {
    'superfast': 200,
    'fast': 1000,
    'medium': 2500,
    'slow': 5000
};

// Asset image menu
const THUMBNAIL_URL = 'https://files.catbox.moe/1tlzfa.jpg';

// --- Database Helper ---
function readDB(type) {
    try { return fs.readJsonSync(DB_PATHS[type]); } catch { return {}; }
}

function writeDB(type, data) {
    try { fs.writeJsonSync(DB_PATHS[type], data, { spaces: 2 }); } catch (e) { console.error(`Failed to write DB [${type}]:`, e); }
}

function getUserData(type, userId) {
    const db = readDB(type);
    return db[userId] || [];
}

function saveUserData(type, userId, data) {
    const db = readDB(type);
    db[userId] = data;
    writeDB(type, db);
}

function getUserSpeed(userId) {
    const db = readDB('settings');
    if (!db[userId]) db[userId] = { speed: 'medium' };
    return db[userId].speed || 'medium';
}

// --- Utils & Security ---
function isRateLimited(userId) {
    const now = Date.now();
    if (!rateLimitCache[userId]) rateLimitCache[userId] = [];
    rateLimitCache[userId] = rateLimitCache[userId].filter(t => now - t < 10000);
    
    if (rateLimitCache[userId].length >= 15) return true;
    rateLimitCache[userId].push(now);
    return false;
}

function sanitizeInput(text) {
    if (!text) return '';
    return text.trim().replace(/[<>]/g, '');
}

// --- Fungsi Analisis Menggunakan Metode Cadangan (Fallback Statis) ---
function analisaJawabanLokalStatis(text) {
    const lowerText = text.toLowerCase();
    if (lowerText.includes("telah dibebaskan") || lowerText.includes("unbanned") || lowerText.includes("sistem kami secara tidak sengaja") || lowerText.includes("telah dipulihkan")) {
        return "🟢 <b>BANDING DITERIMA (UNBANNED) - [Statis]</b>";
    } else if (lowerText.includes("tetap diblokir") || lowerText.includes("pelanggaran") || lowerText.includes("tidak akan memulihkan")) {
        return "❌ <b>BANDING DITOLAK (PERMANEN) - [Statis]</b>";
    }
    return "ℹ️ <b>BALASAN BARU (PERLU DICEK MANUAL) - [Statis]</b>";
}

// --- Fungsi Analisis Jawaban WA Menggunakan OpenAI ---
async function analisaJawabanWADenganAI(text, userId) {
    const dbSettings = readDB('settings');
    // Cek key custom dari user, jika tidak ada pakai default milikmu
    const apiKey = dbSettings[userId]?.openai_api_key || DEFAULT_OPENAI_KEY;

    // Jaga-jaga jika key benar-benar kosong atau belum diisi
    if (!apiKey) {
        return analisaJawabanLokalStatis(text);
    }

    try {
        const openai = new OpenAI({ apiKey: apiKey });
        
        const prompt = `Kamu adalah AI asisten untuk bot Telegram unbanned WhatsApp. Tugasmu adalah menganalisis email balasan dari Support WhatsApp di bawah ini dan menentukan status bandingnya.\n\n` +
                       `Klasifikasikan menjadi salah satu dari 3 status ini saja:\n` +
                       `1. "UNBANNED" -> Jika WhatsApp menyatakan akun telah dipulihkan, dibebaskan, atau sistem mereka salah memblokir.\n` +
                       `2. "DITOLAK" -> Jika WhatsApp menyatakan akun tetap diblokir, melanggaran ketentuan, atau keputusan mereka final.\n` +
                       `3. "BUTUH_RESPON" -> Jika WhatsApp meminta informasi tambahan, meminta dokumen, atau meminta kita membalas kembali email tersebut untuk membuka tiket.\n\n` +
                       `Jawab HANYA dengan salah satu kata kunci di atas (UNBANNED / DITOLAK / BUTUH_RESPON). Jangan berikan penjelasan lain.\n\n` +
                       `Isi Email:\n"${text}"`;

        const response = await openai.chat.completions.create({
            model: "gpt-4o-mini",
            messages: [{ role: "user", content: prompt }],
            temperature: 0,
            max_tokens: 10
        });

        const result = response.choices[0].message.content.trim().toUpperCase();

        if (result.includes("UNBANNED")) {
            return "🟢 <b>BANDING DITERIMA (UNBANNED) - [AI Analyzed]</b>";
        } else if (result.includes("DITOLAK")) {
            return "❌ <b>BANDING DITOLAK (PERMANEN) - [AI Analyzed]</b>";
        } else if (result.includes("BUTUH_RESPON")) {
            return "⚠️ <b>WHATSAPP MEMINTA BALASAN LANJUTAN (RESPON SEGERA!) - [AI Analyzed]</b>";
        }
        
        return "ℹ️ <b>BALASAN BARU (PERLU DICEK) - [AI Analyzed]</b>";

    } catch (err) {
        console.error("OpenAI Error:", err.message);
        // Proteksi jika kuota API habis (Error 429), bot dialihkan ke pencocokan kata kunci agar tidak crash
        return analisaJawabanLokalStatis(text);
    }
}

function validateEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function parseBulkNumbers(text) {
    if (!text) return [];
    const rawList = text.split(/[\n,\s]+/);
    const cleanedList = [];
    
    rawList.forEach(num => {
        let cleaned = num.replace(/\D/g, '');
        if (cleaned.length >= 7) {
            if (cleaned.startsWith('0')) cleaned = '62' + cleaned.slice(1);
            if (!cleanedList.includes(cleaned)) cleanedList.push(cleaned);
        }
    });
    return cleanedList;
}

function registerUser(from) {
    const db = readDB('users');
    if (!db[from.id]) {
        db[from.id] = {
            id: from.id,
            username: from.username || '',
            first_name: from.first_name || '',
            joinedAt: new Date().toISOString()
        };
        writeDB('users', db);
    }
}

// Handler hapus dan kirim ulang menu + photo
async function deleteAndSendMessage(chatId, messageId, text, options = {}) {
    if (messageId) {
        try {
            await bot.deleteMessage(chatId, messageId);
        } catch (e) {
            // Mengabaikan error jika pesan lama sudah terhapus manual agar bot tidak macet
        }
    }
    const photoOptions = {
        caption: text,
        ...options
    };
    return await bot.sendPhoto(chatId, THUMBNAIL_URL, photoOptions).catch((err) => {
        console.error("Gagal mengirim menu utama via foto:", err.message);
    });
}

// --- IMAP Mail Listener Engine ---
function listenToGmailInbox(userId, email, password) {
    const key = `${userId}_${email}`;
    if (activeImapListeners[key]) {
        try { activeImapListeners[key].end(); } catch(e){}
    }

    const imap = new Imap({
        user: email,
        password: password,
        host: 'imap.gmail.com',
        port: 993,
        tls: true,
        tlsOptions: { rejectUnauthorized: false },
        keepalive: { interval: 10000, idleInterval: 30000, forceNoop: true }
    });

    activeImapListeners[key] = imap;

    function openInbox(cb) {
        imap.openBox('INBOX', false, cb);
    }

    imap.on('ready', () => {
        openInbox((err, box) => {
            if (err) return;
            imap.on('mail', (numNewMsgs) => {
                const f = imap.seq.fetch(box.messages.total + ':*', { bodies: '' });
                f.on('message', (msgSeq) => {
                    msgSeq.on('body', (stream) => {
                        simpleParser(stream, async (err, parsed) => {
                            if (err) return;
                            
                            const fromSender = parsed.from?.text || '';
                            if (fromSender.toLowerCase().includes('support.whatsapp.com') || fromSender.toLowerCase().includes('whatsapp')) {
                                const subject = parsed.subject || 'No Subject';
                                const bodyText = parsed.text || '';
                                
                                // Memanggil fungsi analisa AI
                                const statusBanding = await analisaJawabanWADenganAI(bodyText, userId);
                                
                                // Teks email dikirim full utuh tanpa potongan (.substring)
                                const alertText = `🔔 <b>NOTIFIKASI BALASAN SUPPORT WA</b>\n\n` +
                                                 `📧 Gmail: <code>${email}</code>\n` +
                                                 `📌 Subject: <code>${subject}</code>\n` +
                                                 `📊 Status Analisis: ${statusBanding}\n\n` +
                                                 `📝 <b>Isi Pesan:</b>\n` +
                                                 `<code>${bodyText}</code>`;
                                
                                await bot.sendMessage(userId, alertText, { parse_mode: 'HTML' }).catch(() => {});
                            }
                        });
                    });
                });
            });
        });
    });

    imap.on('error', (err) => {
        setTimeout(() => { try { imap.connect(); } catch(e){} }, 15000);
    });

    imap.on('end', () => {
        setTimeout(() => { try { imap.connect(); } catch(e){} }, 15000);
    });

    try { imap.connect(); } catch (e) { console.error(`Gagal menghubungkan IMAP untuk ${email}:`, e.message); }
}

function initAllGmailListeners() {
    const db = readDB('gmail');
    for (const userId in db) {
        if (Array.isArray(db[userId])) {
            db[userId].forEach(acc => {
                listenToGmailInbox(userId, acc.email, acc.password);
            });
        }
    }
}

// --- Baileys Engine (WhatsApp Core) ---
async function initWhatsAppSender(userId, senderNum) {
    const sessionPath = path.join(SESSIONS_DIR, String(userId), senderNum);
    await fs.ensureDir(sessionPath);

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        auth: state,
        logger,
        printQRInTerminal: false,
        browser: ["Mac OS", "Chrome", "120.0.0"]
    });

    const connectionId = `${userId}_${senderNum}`;
    waConnections[connectionId] = sock;

    sock.ev.on('creds.update', saveCreds);
    
    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;
        
        if (connection === 'close') {
            const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
            if (shouldReconnect) {
                setTimeout(() => initWhatsAppSender(userId, senderNum), 5000);
            } else {
                let senders = getUserData('wa_sender', userId);
                senders = senders.filter(s => s.number !== senderNum);
                saveUserData('wa_sender', userId, senders);
                await fs.remove(sessionPath).catch(() => {});
                delete waConnections[connectionId];
            }
        } else if (connection === 'open') {
            let senders = getUserData('wa_sender', userId);
            const idx = senders.findIndex(s => s.number === senderNum);
            if (idx !== -1) {
                senders[idx].status = 'Connected';
                saveUserData('wa_sender', userId, senders);
            }
        }
    });

    return sock;
}

async function autoConnectAllWA() {
    const db = readDB('wa_sender');
    for (const userId in db) {
        if (Array.isArray(db[userId])) {
            for (const sender of db[userId]) {
                try { await initWhatsAppSender(userId, sender.number); } catch (e) {}
            }
        }
    }
}

// --- Keyboards ---
function getMainMenuKeyboard() {
    return {
        inline_keyboard: [
            [{ text: "📤 Kirim Banding Email", callback_data: "menu_banding" }],
            [{ text: "📧 Setup Gmail", callback_data: "menu_gmail" }, { text: "📝 Setup Template", callback_data: "menu_template" }],
            [{ text: "🟢 Setup WA Sender", callback_data: "menu_wa_sender" }, { text: "🔍 Filter Target WA", callback_data: "menu_cek_nomor" }],
            [{ text: "⚙️ Pengaturan", callback_data: "menu_settings" }]
        ]
    };
}

async function sendDashboard(chatId, messageId = null) {
    const totalUsers = Object.keys(readDB('users')).length;
    const totalGmail = getUserData('gmail', chatId).length;
    const totalTemplate = getUserData('template', chatId).length;
    
    const waSenders = getUserData('wa_sender', chatId);
    const totalWA = waSenders.length;
    const activeWA = waSenders.filter(w => w.status === 'Connected').length;
    
    const text = `<b>⚡ WSP AUTOMATION PANEL ⚡</b>\n\n` +
                 `📊 <b>RESOURCE STATS:</b>\n` +
                 `• Total Gmail: <b>${totalGmail} Akun</b> <i>(Auto-Notify Active)</i>\n` +
                 `• Total Template: <b>${totalTemplate} Teks</b>\n` +
                 `• WA Devices: <b>${activeWA} Aktif</b> / ${totalWA} Terdaftar\n` +
                 `• Pengguna Sistem: <b>${totalUsers} User</b>\n\n` +
                 `Silakan pilih opsi di bawah untuk mengelola operasional bot kamu.`;

    await deleteAndSendMessage(chatId, messageId, text, { parse_mode: 'HTML', reply_markup: getMainMenuKeyboard() });
}

// --- Bot Router Utama ---
bot.onText(/\/start/, async (msg) => {
    if (isRateLimited(msg.from.id)) return;
    registerUser(msg.from);
    delete userState[msg.from.id];
    await sendDashboard(msg.chat.id);
});

bot.on('callback_query', async (callbackQuery) => {
    const msg = callbackQuery.message;
    const userId = callbackQuery.from.id;
    const data = callbackQuery.data;

    if (isRateLimited(userId)) {
        return bot.answerCallbackQuery(callbackQuery.id, { text: "Spam terdeteksi, mohon tunggu sebentar.", show_alert: true }).catch(() => {});
    }

    try { await bot.answerCallbackQuery(callbackQuery.id); } catch (e) {}
    let currentMsgId = msg.message_id;

    if (data === "menu_main") {
        delete userState[userId];
        await sendDashboard(msg.chat.id, currentMsgId);
    }
    
    // --- GMAIL CONTROLLER ---
    else if (data === "menu_gmail") {
        const senders = getUserData('gmail', userId);
        let text = `<b>📧 GMAIL SENDER SETTING</b>\n\nDaftar email kamu saat ini:\n\n`;
        if (senders.length === 0) text += `<i>(Belum ada email yang terdaftar)</i>`;
        else {
            senders.forEach((s, i) => {
                text += `${i + 1}. ${s.active ? '🟢 <b>[AKTIF]</b> ' : '⚪ '} <b>${s.email}</b>\n`;
            });
        }
        
        const keyboard = {
            inline_keyboard: [
                [{ text: "➕ Tambah Gmail Baru", callback_data: "gmail_add" }],
                [{ text: "🟢 Set Aktif", callback_data: "gmail_list_pilih" }, { text: "🗑️ Hapus Akun", callback_data: "gmail_list_hapus" }],
                [{ text: "⬅️ Kembali", callback_data: "menu_main" }]
            ]
        };
        await deleteAndSendMessage(msg.chat.id, currentMsgId, text, { parse_mode: 'HTML', reply_markup: keyboard });
    }
    else if (data === "gmail_add") {
        userState[userId] = { step: 'WAITING_GMAIL_INPUT', msgId: null };
        const newMsg = await deleteAndSendMessage(msg.chat.id, currentMsgId, "<b>📥 TAMBAH SENDER GMAIL</b>\n\nKirim akun kamu lewat chat sekarang.\n\nFormat penulisan:\n<code>emailkamu@gmail.com:apppassword</code>", {
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_gmail" }]] }
        });
        if (newMsg) userState[userId].msgId = newMsg.message_id;
    }
    else if (data === "gmail_list_pilih" || data === "gmail_list_hapus") {
        const action = data.split('_')[2];
        const senders = getUserData('gmail', userId);
        if (senders.length === 0) return;

        const buttons = senders.map((s, idx) => [{
            text: `${action === 'pilih' && s.active ? '✅ ' : ''}${s.email}`,
            callback_data: `gmail_action_${action}_${idx}`
        }]);
        buttons.push([{ text: "⬅️ Kembali", callback_data: "menu_gmail" }]);

        await deleteAndSendMessage(msg.chat.id, currentMsgId, `Pilih akun untuk di-${action}:`, {
            parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons }
        });
    }
    else if (data.startsWith("gmail_action_")) {
        const parts = data.split('_'); const action = parts[2]; const idx = parseInt(parts[3]);
        let senders = getUserData('gmail', userId);

        if (action === 'pilih') {
            senders = senders.map((s, i) => ({ ...s, active: i === idx }));
            saveUserData('gmail', userId, senders);
        } else if (action === 'hapus') {
            const removed = senders.splice(idx, 1)[0];
            saveUserData('gmail', userId, senders);
            const key = `${userId}_${removed.email}`;
            if (activeImapListeners[key]) {
                try { activeImapListeners[key].end(); } catch(e){}
                delete activeImapListeners[key];
            }
        }
        bot.emit('callback_query', { from: callbackQuery.from, message: msg, data: "menu_gmail" });
    }

    // --- TEMPLATE CONTROLLER ---
    else if (data === "menu_template") {
        const templates = getUserData('template', userId);
        let text = `<b>📝 CUSTOM TEMPLATE BANDING</b>\n\n`;
        if (templates.length === 0) text += `<i>(Belum ada template teks)</i>`;
        else {
            templates.forEach((t, i) => {
                text += `<b>ID: ${i}</b> ${t.active ? '🟢 (Aktif)' : ''}\n<code>${t.text.substring(0, 60)}...</code>\n\n`;
            });
        }

        const keyboard = {
            inline_keyboard: [
                [{ text: "➕ Buat Template Baru", callback_data: "template_add" }],
                [{ text: "🟢 Set Aktif", callback_data: "template_list_pilih" }, { text: "🗑️ Hapus Template", callback_data: "template_list_hapus" }],
                [{ text: "⬅️ Kembali", callback_data: "menu_main" }]
            ]
        };
        await deleteAndSendMessage(msg.chat.id, currentMsgId, text, { parse_mode: 'HTML', reply_markup: keyboard });
    }
    else if (data === "template_add") {
        userState[userId] = { step: 'WAITING_TEMPLATE_INPUT', msgId: null };
        const newMsg = await deleteAndSendMessage(msg.chat.id, currentMsgId, "<b>📝 BUAT TEMPLATE BARU</b>\n\nKetik atau paste teks banding kamu di sini.\n\n⚠️ Pastikan wajib menyertakan kode <code>{nomor}</code> di dalam teks sebagai target otomatis.", {
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_template" }]] }
        });
        if (newMsg) userState[userId].msgId = newMsg.message_id;
    }
    else if (data === "template_list_pilih" || data === "template_list_hapus") {
        const action = data.split('_')[2];
        const templates = getUserData('template', userId);
        if (templates.length === 0) return;

        const buttons = templates.map((t, idx) => [{
            text: `${action === 'pilih' && t.active ? '✅ ' : ''}ID Template: ${idx}`,
            callback_data: `template_action_${action}_${idx}`
        }]);
        buttons.push([{ text: "⬅️ Kembali", callback_data: "menu_template" }]);

        await deleteAndSendMessage(msg.chat.id, currentMsgId, `Pilih ID template untuk di-${action}:`, {
            parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons }
        });
    }
    else if (data.startsWith("template_action_")) {
        const parts = data.split('_'); const action = parts[2]; const idx = parseInt(parts[3]);
        let templates = getUserData('template', userId);

        if (action === 'pilih') {
            templates = templates.map((t, i) => ({ ...t, active: i === idx }));
            saveUserData('template', userId, templates);
        } else if (action === 'hapus') {
            templates.splice(idx, 1);
            saveUserData('template', userId, templates);
        }
        bot.emit('callback_query', { from: callbackQuery.from, message: msg, data: "menu_template" });
    }

    // --- WA SENDER CONTROLLER ---
    else if (data === "menu_wa_sender") {
        const senders = getUserData('wa_sender', userId);
        let text = `<b>🟢 WA SENDER DEVICES</b>\n\nDevice terhubung:\n\n`;
        if (senders.length === 0) text += `<i>(Belum ada device WA terdeteksi)</i>`;
        else {
            senders.forEach((w, i) => {
                text += `${i + 1}. ${w.active ? '⭐ <b>[UTAMA]</b> ' : '⚪ '}<b>${w.number}</b> -> [<code>${w.status || 'Disconnected'}</code>]\n`;
            });
        }

        const keyboard = {
            inline_keyboard: [
                [{ text: "➕ Hubungkan Device Baru (Pairing)", callback_data: "wa_add" }],
                [{ text: "⭐ Set Utama", callback_data: "wa_list_pilih" }, { text: "🗑️ Putuskan Device", callback_data: "wa_list_hapus" }],
                [{ text: "⬅️ Kembali", callback_data: "menu_main" }]
            ]
        };
        await deleteAndSendMessage(msg.chat.id, currentMsgId, text, { parse_mode: 'HTML', reply_markup: keyboard });
    }
    else if (data === "wa_add") {
        userState[userId] = { step: 'WAITING_WA_NUMBER', msgId: null };
        const newMsg = await deleteAndSendMessage(msg.chat.id, currentMsgId, "<b>📱 LINK DEVICE WHATSAPP</b>\n\nKetik nomor telepon WhatsApp yang akan dijadikan sender.\nContoh penulisan: <code>62857xxxxxxx</code>", {
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_wa_sender" }]] }
        });
        if (newMsg) userState[userId].msgId = newMsg.message_id;
    }
    else if (data === "wa_list_pilih" || data === "wa_list_hapus") {
        const action = data.split('_')[2]; const senders = getUserData('wa_sender', userId);
        if (senders.length === 0) return;

        const buttons = senders.map((w, idx) => [{
            text: `${action === 'pilih' && w.active ? '✅ ' : ''}${w.number}`,
            callback_data: `wa_action_${action}_${idx}`
        }]);
        buttons.push([{ text: "⬅️ Kembali", callback_data: "menu_wa_sender" }]);

        await deleteAndSendMessage(msg.chat.id, currentMsgId, `Pilih nomor WA untuk di-${action}:`, {
            parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons }
        });
    }
    else if (data.startsWith("wa_action_")) {
        const parts = data.split('_'); const action = parts[2]; const idx = parseInt(parts[3]);
        let senders = getUserData('wa_sender', userId);

        if (action === 'pilih') {
            senders = senders.map((w, i) => ({ ...w, active: i === idx }));
            saveUserData('wa_sender', userId, senders);
        } else if (action === 'hapus') {
            const removed = senders.splice(idx, 1)[0];
            saveUserData('wa_sender', userId, senders);
            const connId = `${userId}_${removed.number}`;
            if (waConnections[connId]) {
                try { waConnections[connId].end(); } catch {}
                delete waConnections[connId];
            }
            await fs.remove(path.join(SESSIONS_DIR, String(userId), removed.number)).catch(() => {});
        }
        bot.emit('callback_query', { from: callbackQuery.from, message: msg, data: "menu_wa_sender" });
    }

    // --- CHECKER MASAL CONTROLLER ---
    else if (data === "menu_cek_nomor") {
        userState[userId] = { step: 'WAITING_CEK_NOMOR_BULK', msgId: null };
        const speedNow = getUserSpeed(userId);
        
        const textMenu = `<b>🔍 FILTER DATA WHATSAPP MASAL</b>\n\n` +
                         `Jeda Delay Saat Ini: <b>${speedNow.toUpperCase()}</b>\n\n` +
                         `Cara Penggunaan:\n` +
                         `• Kirim list nomor langsung di obrolan chat ini.\n` +
                         `• Atau upload dokumen file berbentuk format <code>.txt</code>`;

        const keyboard = {
            inline_keyboard: [
                [{ text: "⚡ Atur Jeda Delay", callback_data: "menu_speed_setting" }],
                [{ text: "⬅️ Kembali", callback_data: "menu_main" }]
            ]
        };
        const newMsg = await deleteAndSendMessage(msg.chat.id, currentMsgId, textMenu, { parse_mode: 'HTML', reply_markup: keyboard });
        if (newMsg) userState[userId].msgId = newMsg.message_id;
    }
    else if (data === "menu_speed_setting") {
        const currentSpeed = getUserSpeed(userId);
        const speeds = ['superfast', 'fast', 'medium', 'slow'];
        
        const buttons = speeds.map(sp => [{
            text: `${currentSpeed === sp ? '🟢 ' : ''}${sp.toUpperCase()}`,
            callback_data: `set_speed_${sp}`
        }]);
        buttons.push([{ text: "⬅️ Kembali", callback_data: "menu_cek_nomor" }]);

        await deleteAndSendMessage(msg.chat.id, currentMsgId, "<b>⚡ SETTING SPEED DELAY PENGECEKAN</b>\n\nAtur waktu jeda per nomor untuk menghindari ban/spam limits pada device pengirim.", {
            parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons }
        });
    }
    else if (data.startsWith("set_speed_")) {
        const selectedSpeed = data.split('_')[2];
        const dbSettings = readDB('settings');
        dbSettings[userId] = { speed: selectedSpeed };
        writeDB('settings', dbSettings);
        
        bot.emit('callback_query', { from: callbackQuery.from, message: msg, data: "menu_cek_nomor" });
    }

    // --- EXECUTE SUBMIT BANDING ---
    else if (data === "menu_banding") {
        const gmailSenders = getUserData('gmail', userId);
        const templates = getUserData('template', userId);
        const activeGmail = gmailSenders.find(g => g.active);
        const activeTemplate = templates.find(t => t.active);

        if (!activeGmail) {
            return deleteAndSendMessage(msg.chat.id, currentMsgId, "⚠️ Konfigurasi belum lengkap. Atur <b>Gmail Sender Utama</b> lebih dulu.", {
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: [[{ text: "⚙️ Atur Gmail", callback_data: "menu_gmail" }], [{ text: "⬅️ Menu", callback_data: "menu_main" }]] }
            });
        }
        if (!activeTemplate) {
            return deleteAndSendMessage(msg.chat.id, currentMsgId, "⚠️ Konfigurasi belum lengkap. Set <b>Template Aktif</b> lebih dulu.", {
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: [[{ text: "⚙️ Atur Template", callback_data: "menu_template" }], [{ text: "⬅️ Menu", callback_data: "menu_main" }]] }
            });
        }

        userState[userId] = { 
            step: 'WAITING_TARGET_BANDING_NUMBER', msgId: null, gmail: activeGmail, template: activeTemplate
        };

        const newMsg = await deleteAndSendMessage(msg.chat.id, currentMsgId, `🚀 <b>SUBMIT BANDING EMAIL</b>\n\nGmail Pengirim: <code>${activeGmail.email}</code>\n\nMasukkan <b>Nomor HP Target</b> yang mau di-banding:\nFormat: <code>628xxxxxxxx</code>`, {
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: [[{ text: "❌ Batalkan", callback_data: "menu_main" }]] }
        });
        if (newMsg) userState[userId].msgId = newMsg.message_id;
    }

    // --- SYSTEM SETTINGS ---
    else if (data === "menu_settings") {
        const dbSettings = readDB('settings');
        let statusKey = "⚪ Menggunakan Sistem Default Lu";
        
        if (dbSettings[userId]?.openai_api_key) {
            statusKey = "🟢 Terpasang Custom (Gpt-4o-mini)";
        } else if (DEFAULT_OPENAI_KEY) {
            statusKey = "⚡ Aktif Otomatis (Default Lu)";
        }

        const textSetting = `<b>⚙️ INFORMASI PANEL SYSTEM & AI</b>\n\n` +
                            `Sistem manajemen berjalan normal di ruang lokal sandbox ID kamu.\n\n` +
                            `Status OpenAI API Key:\n` +
                            `👉 <b>${statusKey}</b>`;

        const keyboard = {
            inline_keyboard: [
                [{ text: "🔑 Set/Ubah OpenAI API Key Custom", callback_data: "set_openai_key" }],
                [{ text: "⬅️ Kembali", callback_data: "menu_main" }]
            ]
        };
        await deleteAndSendMessage(msg.chat.id, currentMsgId, textSetting, { parse_mode: 'HTML', reply_markup: keyboard });
    }
    else if (data === "set_openai_key") {
        userState[userId] = { step: 'WAITING_OPENAI_KEY', msgId: null };
        const newMsg = await deleteAndSendMessage(msg.chat.id, currentMsgId, "<b>🔑 INPUT OPENAI API KEY CUSTOM</b>\n\nSilakan kirimkan API Key OpenAI khusus kamu (berawalan <code>sk-...</code>).\n\nJika ingin mengosongkan dan kembali menggunakan key default pengelola, ketik: <code>hapus</code>", {
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_settings" }]] }
        });
        if (newMsg) userState[userId].msgId = newMsg.message_id;
    }
});

// --- Text Listener Interaksi ---
bot.on('message', async (msg) => {
    const userId = msg.from.id;
    const text = sanitizeInput(msg.text);

    if (!text || text.startsWith('/')) return;
    if (!userState[userId]) return;

    const state = userState[userId];

    if (state.step === 'WAITING_OPENAI_KEY') {
        await bot.deleteMessage(msg.chat.id, msg.message_id).catch(() => {});
        let dbSettings = readDB('settings');
        if (!dbSettings[userId]) dbSettings[userId] = {};

        if (text.toLowerCase() === 'hapus') {
            delete dbSettings[userId].openai_api_key;
        } else {
            dbSettings[userId].openai_api_key = text.trim();
        }
        
        writeDB('settings', dbSettings);
        delete userState[userId];
        bot.emit('callback_query', { from: msg.from, message: { chat: msg.chat, message_id: state.msgId }, data: "menu_settings" });
    }

    if (state.step === 'WAITING_GMAIL_INPUT') {
        await bot.deleteMessage(msg.chat.id, msg.message_id).catch(() => {});
        const parts = text.split(':');
        if (parts.length !== 2 || !validateEmail(parts[0].trim())) {
            const reMsg = await deleteAndSendMessage(msg.chat.id, state.msgId, "❌ <b>Format Salah!</b> Tulis data sesuai petunjuk: <code>email@gmail.com:apppassword</code>", {
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_gmail" }]] }
            });
            if (reMsg) state.msgId = reMsg.message_id;
            return;
        }
        let currentSenders = getUserData('gmail', userId);
        const emailInput = parts[0].trim();
        const passInput = parts[1].trim();
        
        currentSenders.push({ email: emailInput, password: passInput, active: currentSenders.length === 0 });
        saveUserData('gmail', userId, currentSenders);
        
        listenToGmailInbox(userId, emailInput, passInput);

        delete userState[userId];
        bot.emit('callback_query', { from: msg.from, message: { chat: msg.chat, message_id: state.msgId }, data: "menu_gmail" });
    }

    if (state.step === 'WAITING_TEMPLATE_INPUT') {
        await bot.deleteMessage(msg.chat.id, msg.message_id).catch(() => {});
        let currentTemplates = getUserData('template', userId);
        currentTemplates.push({ text: text, active: currentTemplates.length === 0 });
        saveUserData('template', userId, currentTemplates);
        delete userState[userId];
        bot.emit('callback_query', { from: msg.from, message: { chat: msg.chat, message_id: state.msgId }, data: "menu_template" });
    }

    if (state.step === 'WAITING_WA_NUMBER') {
        await bot.deleteMessage(msg.chat.id, msg.message_id).catch(() => {});
        let cleanedNum = text.replace(/\D/g, '');
        if (cleanedNum.startsWith('0')) cleanedNum = '62' + cleanedNum.slice(1);

        const waitMsg = await deleteAndSendMessage(msg.chat.id, state.msgId, `⏳ Sedang meminta kode pairing untuk nomor <code>${cleanedNum}</code> ...`, { parse_mode: 'HTML' });
        if (waitMsg) state.msgId = waitMsg.message_id;

        try {
            const sock = await initWhatsAppSender(userId, cleanedNum);
            setTimeout(async () => {
                try {
                    const code = await sock.requestPairingCode(cleanedNum);
                    let currentWASenders = getUserData('wa_sender', userId);
                    if (!currentWASenders.some(w => w.number === cleanedNum)) {
                        currentWASenders.push({ number: cleanedNum, active: currentWASenders.length === 0, status: 'Pairing' });
                        saveUserData('wa_sender', userId, currentWASenders);
                    }
                    delete userState[userId];
                    const boldCode = `<b>${code.slice(0, 4)}-${code.slice(4)}</b>`;
                    await deleteAndSendMessage(msg.chat.id, state.msgId, `🔑 <b>KODE PAIRING WA SENDER</b>\n\nNomor: <code>${cleanedNum}</code>\nKode: ${boldCode}\n\nMasukkan kode di atas pada menu Tautkan Perangkat di WhatsApp kamu.`, {
                        parse_mode: 'HTML',
                        reply_markup: { inline_keyboard: [[{ text: "⬅️ Menu WA", callback_data: "menu_wa_sender" }]] }
                    });
                } catch (err) {
                    await deleteAndSendMessage(msg.chat.id, state.msgId, "❌ Gagal generate pairing code.", { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: "⬅️ Kembali", callback_data: "menu_wa_sender" }]] } });
                }
            }, 3000);
        } catch (e) {
            await deleteAndSendMessage(msg.chat.id, state.msgId, "❌ Gagal memuat engine internal.", { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: "⬅️ Kembali", callback_data: "menu_wa_sender" }]] } });
        }
    }

    if (state.step === 'WAITING_CEK_NOMOR_BULK') {
        await bot.deleteMessage(msg.chat.id, msg.message_id).catch(() => {});
        const numbers = parseBulkNumbers(text);
        delete userState[userId];
        await processBulkCekNomor(msg.chat.id, userId, numbers, state.msgId);
    }

    if (state.step === 'WAITING_TARGET_BANDING_NUMBER') {
        await bot.deleteMessage(msg.chat.id, msg.message_id).catch(() => {});
        let cleanedTarget = text.replace(/\D/g, '');
        if (cleanedTarget.startsWith('0')) cleanedTarget = '62' + cleanedTarget.slice(1);
        
        const senderGmail = state.gmail; const templateObj = state.template;
        const finalMessageBody = templateObj.text.replace(/{nomor}/g, `+${cleanedTarget}`);

        const mailMsg = await deleteAndSendMessage(msg.chat.id, state.msgId, "⏳ Sedang memproses pengiriman email ke server support...", { parse_mode: 'HTML' });
        if (mailMsg) state.msgId = mailMsg.message_id;

        let transporter = nodemailer.createTransport({ service: 'gmail', auth: { user: senderGmail.email, pass: senderGmail.password } });
        let mailOptions = { from: senderGmail.email, to: 'support@support.whatsapp.com', subject: 'Question about WhatsApp for Android', text: finalMessageBody };

        try {
            await transporter.sendMail(mailOptions);
            await deleteAndSendMessage(msg.chat.id, state.msgId, `✅ <b>EMAIL BERHASIL DIKIRIM</b>\n\n📧 Sender: <code>${senderGmail.email}</code>\n🎯 Target: <code>support@support.whatsapp.com</code>\n📱 Target No: <code>+${cleanedTarget}</code>`, {
                parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: "⬅️ Dashboard Utama", callback_data: "menu_main" }]] }
            });
        } catch (mailError) {
            await deleteAndSendMessage(msg.chat.id, state.msgId, `❌ <b>PENGIRIMAN GAGAL</b>\n\nLog error: <code>${mailError.message}</code>`, {
                parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: "⬅️ Dashboard Utama", callback_data: "menu_main" }]] }
            });
        }
        delete userState[userId];
    }
});

// --- Document File Listener (.txt) ---
bot.on('document', async (msg) => {
    const userId = msg.from.id;
    if (!userState[userId] || userState[userId].step !== 'WAITING_CEK_NOMOR_BULK') return;
    
    const state = userState[userId];
    if (!msg.document.file_name.endsWith('.txt')) {
        return bot.sendMessage(msg.chat.id, "⚠️ Format dokumen tidak didukung, wajib file berekstensi .txt!", { reply_to_message_id: msg.message_id });
    }

    delete userState[userId];
    const docMsg = await deleteAndSendMessage(msg.chat.id, state.msgId, "📥 Membaca data nomor dari berkas file...", { parse_mode: 'HTML' });
    if (docMsg) state.msgId = docMsg.message_id;

    try {
        const fileUrl = await bot.getFileLink(msg.document.file_id);
        const response = await axios.get(fileUrl, { responseType: 'text' });
        const numbers = parseBulkNumbers(response.data);
        
        await processBulkCekNomor(msg.chat.id, userId, numbers, state.msgId);
    } catch (err) {
        await deleteAndSendMessage(msg.chat.id, state.msgId, `❌ Gagal memproses berkas file: ${err.message}`, { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: "⬅️ Dashboard", callback_data: "menu_main" }]] } });
    }
});

// --- Core Looping Checker ---
async function processBulkCekNomor(chatId, userId, numbersList, targetMsgId) {
    const errorReplyOptions = { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: "⬅️ Dashboard", callback_data: "menu_main" }]] } };
    
    if (numbersList.length === 0) {
        return deleteAndSendMessage(chatId, targetMsgId, "⚠️ Tidak ada nomor telepon valid yang terdeteksi.", errorReplyOptions);
    }

    const senders = getUserData('wa_sender', userId);
    const activeWASender = senders.find(w => w.active && w.status === 'Connected');

    if (!activeWASender) {
        return deleteAndSendMessage(chatId, targetMsgId, "⚠️ Device pengirim WA belum siap atau terputus.", errorReplyOptions);
    }

    const connId = `${userId}_${activeWASender.number}`;
    const sock = waConnections[connId];

    if (!sock) {
        return deleteAndSendMessage(chatId, targetMsgId, "❌ Jalur komunikasi socket database terputus.", errorReplyOptions);
    }

    const total = numbersList.length;
    const currentSpeed = getUserSpeed(userId);
    const delayDuration = SPEED_DELAYS[currentSpeed];

    let txtContent = `==================================================\n` +
                     `            LOG FILTER PENGECEKAN MASAL           \n` +
                     `            Total Data: ${total} Nomor\n` +
                     `==================================================\n\n`;

    let terdaftarCount = 0;
    let tidakTerdaftarCount = 0;
    let localMsgId = targetMsgId;

    for (let i = 0; i < total; i++) {
        const targetNumber = numbersList[i];
        const percent = Math.round(((i + 1) / total) * 100);
        
        const progressCount = Math.round(percent / 10);
        const progressBar = "🟩".repeat(progressCount) + "⬜".repeat(10 - progressCount);

        if (i % 3 === 0 || i === total - 1) {
            const statusProgressText = `⏳ <b>PENGECEKAN SEDANG BERJALAN</b>\n\n` +
                                       `${progressBar} <b>${percent}%</b>\n\n` +
                                       `Progress: <code>[ ${i + 1} / ${total} ]</code>\n` +
                                       `Current target: <code>+${targetNumber}</code>\n\n` +
                                       `🟢 Terdaftar: <b>${terdaftarCount}</b>\n` +
                                       `⚪ Tidak Aktif: <b>${tidakTerdaftarCount}</b>`;
            try {
                await bot.editMessageText(statusProgressText, { chat_id: chatId, message_id: localMsgId, parse_mode: 'HTML' });
            } catch (e) {
                if (e.message.includes("message to edit") || e.message.includes("not found")) {
                    const fallbackMsg = await bot.sendPhoto(chatId, THUMBNAIL_URL, { caption: statusProgressText, parse_mode: 'HTML' });
                    if (fallbackMsg) localMsgId = fallbackMsg.message_id;
                }
            }
        }

        try {
            const jidTarget = targetNumber + '@s.whatsapp.net';
            const [result] = await sock.onWhatsApp(jidTarget);

            if (result && result.exists) {
                terdaftarCount++;
                let statusData = { status: '' }; try { statusData = await sock.fetchStatus(jidTarget); } catch {}
                let businessProfile = null; try { businessProfile = await sock.getBusinessProfile(jidTarget); } catch {}
                let ppUrl = ''; try { ppUrl = await sock.profilePictureUrl(jidTarget, 'image'); } catch {}

                txtContent += `[✓] +${targetNumber} -> AKTIF\n` +
                              `    - Tipe: ${businessProfile ? 'Business' : 'Personal'}\n` +
                              `    - Info: ${statusData?.status || '-'}\n` +
                              `    - URL PP: ${ppUrl || '-'}\n` +
                              `--------------------------------------------------\n`;
            } else {
                tidakTerdaftarCount++;
                txtContent += `[x] +${targetNumber} -> TIDAK AKTIF\n--------------------------------------------------\n`;
            }
        } catch (err) {
            txtContent += `[!] +${targetNumber} -> ERROR RUNTIME (${err.message})\n--------------------------------------------------\n`;
        }

        await new Promise(resolve => setTimeout(resolve, delayDuration));
    }

    const outFilename = `Hasil_Check_${userId}_${Date.now()}.txt`;
    const outFilePath = path.join(__dirname, outFilename);
    
    txtContent += `\nRINGKASAN AKHIR:\nTotal Diperiksa: ${total}\nAktif: ${terdaftarCount}\nTidak Aktif: ${tidakTerdaftarCount}\n`;
    fs.writeFileSync(outFilePath, txtContent);

    await bot.deleteMessage(chatId, localMsgId).catch(() => {});
    
    await bot.sendDocument(chatId, outFilePath, {
        caption: `✅ <b>PROSES FILTER SELESAI</b>\n\n📊 <b>Hasil Analisis:</b>\n- Total Kontak: <b>${total}</b>\n- Aktif WA: <b>${terdaftarCount}</b>\n- Tidak Aktif: <b>${tidakTerdaftarCount}</b>\n\nDetail log data lengkap dikirim pada file dokumen di atas.`,
        parse_mode: 'HTML'
    }, { filename: 'Hasil_Pengecekan_WA.txt' });

    fs.removeSync(outFilePath);
    await sendDashboard(chatId);
}

// Global process tracking anti-crash
process.on('uncaughtException', (err) => console.error('System Exception:', err));
process.on('unhandledRejection', (reason, p) => console.error('System Rejection:', p, reason));

// Eksekusi core startup
autoConnectAllWA().then(() => {
    initAllGmailListeners();
    console.log("Core system loaded successfully.");
});
