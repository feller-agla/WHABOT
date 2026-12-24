require('dotenv').config();
const { Client: WAClient, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const { Client: DiscordClient, GatewayIntentBits, AttachmentBuilder } = require('discord.js');
const qrcode = require('qrcode-terminal');

// Configuration
const TARGET_NUMBER = process.env.TARGET_NUMBER; 
const DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const DISCORD_CHANNEL_ID = process.env.DISCORD_CHANNEL_ID;

// Initialisation de WhatsApp
const waClient = new WAClient({
    authStrategy: new LocalAuth(),
    puppeteer: {
        args: [
            '--no-sandbox', 
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-gpu'
        ]
        // executablePath is removed so puppeteer will use its own downloaded chromium in Docker
    }
});

// "Mock" d'un serveur HTTP pour que Render sache que notre "Web Service" tourne
const http = require('http');
const crypto = require('crypto');
const QRCode = require('qrcode');

let latestQrData = '';

// La page /qr permet de lier un compte WhatsApp : elle exige un code d'accès
const QR_ACCESS_TOKEN = process.env.QR_ACCESS_TOKEN || '';

function hasQrAccess(url) {
    const given = Buffer.from(url.searchParams.get('token') || '');
    const expected = Buffer.from(QR_ACCESS_TOKEN);
    return expected.length > 0 && given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

const qrPage = body => `
    <html>
        <body style="display:flex; justify-content:center; align-items:center; height:100vh; background-color:#222; color:white; font-family:sans-serif;">
            <div style="text-align:center;">${body}</div>
        </body>
    </html>
`;

http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/qr') {
        res.writeHead(200);
        res.end('Bot is running.');
        return;
    }
    if (!hasQrAccess(url)) {
        res.writeHead(403);
        res.end('Accès refusé');
        return;
    }

    const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
    if (!latestQrData) {
        res.writeHead(200, headers);
        res.end(qrPage('<h2>Pas de QR code pour le moment. Soit le bot est déjà connecté, soit il charge...</h2>'));
        return;
    }
    try {
        // QR code généré ici : il n'est jamais envoyé à un service externe
        const image = await QRCode.toDataURL(latestQrData, { width: 300 });
        res.writeHead(200, headers);
        res.end(qrPage(`
            <h2>Scanner le QR Code</h2>
            <img src="${image}" alt="QR Code" />
            <p>Actualisez la page si le QR code expire.</p>
        `));
    } catch (error) {
        console.error('❌ Erreur lors de la génération du QR code :', error.message);
        res.writeHead(500);
        res.end('Erreur lors de la génération du QR code');
    }
}).listen(3000, () => {
    console.log('🌐 Web server is running (Port 3000). To scan QR code go to /qr?token=...');
});

// Initialisation du Bot Discord
const discordClient = new DiscordClient({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent
    ]
});

// --- PARTIE WHATSAPP ---

let isConnected = false;

waClient.on('qr', (qr) => {
    latestQrData = qr; // Sauvegarder pour l'affichage via le web server
    console.log('📱 QR Code généré ! Allez sur /qr?token=VOTRE_CODE pour le scanner.');
    if (!QR_ACCESS_TOKEN) {
        console.warn('⚠️ QR_ACCESS_TOKEN non défini : la page /qr est bloquée.');
    }
    qrcode.generate(qr, { small: true });
});

waClient.on('ready', () => {
    latestQrData = ''; // Effacer le QR code
    isConnected = true;
    console.log('✅ Bot WhatsApp connecté !');
});

// WhatsApp -> Discord (avec médias)
waClient.on('message', async msg => {
    if (msg.from === TARGET_NUMBER) {
        console.log(`[DEBUG] Message reçu de : ${msg.from} (Attendu : ${TARGET_NUMBER})`);
        console.log('💌 Message reçu de WhatsApp. Envoi sur Discord...');
        
        try {
            const channel = await discordClient.channels.fetch(DISCORD_CHANNEL_ID);
            let files = [];
            
            // Gestion des médias
            if (msg.hasMedia) {
                const media = await msg.downloadMedia();
                if (media) {
                    const buffer = Buffer.from(media.data, 'base64');
                    // On essaie de deviner l'extension selon le type MIME de WhatsApp
                    const extension = media.mimetype.split('/')[1].split(';')[0];
                    const filename = media.filename || `media.${extension}`;
                    files.push(new AttachmentBuilder(buffer, { name: filename }));
                }
            }

            const textContent = msg.body ? msg.body : (files.length > 0 ? '' : '*[Message non supporté/Média manquant]*');
            
            await channel.send({ 
                content: `🔔 **Nouveau message de WhatsApp**\n> ${textContent}`, 
                files: files 
            });
        } catch (error) {
            console.error('❌ Erreur lors du transfert vers Discord :', error.message);
        }
    }
});

// --- PARTIE DISCORD ---

discordClient.once('ready', () => {
    console.log(`🤖 Bot Discord connecté en tant que ${discordClient.user.tag}`);
});

// Discord -> WhatsApp
discordClient.on('messageCreate', async message => {
    // Ignorer les messages du bot lui-même et vérifier le bon salon
    if (message.author.bot) return;
    if (message.channelId === DISCORD_CHANNEL_ID) {
        console.log('💬 Message reçu de Discord. Envoi sur WhatsApp...');
        try {
            // Si le message sur Discord a un média attaché, on le transfère aussi vers WhatsApp
            if (message.attachments.size > 0) {
                const attachment = message.attachments.first();
                const media = await MessageMedia.fromUrl(attachment.url);
                await waClient.sendMessage(TARGET_NUMBER, media, { caption: message.content });
            } else if (message.content) {
                // Envoi de texte simple
                await waClient.sendMessage(TARGET_NUMBER, message.content);
            }
        } catch (error) {
            console.error('❌ Erreur lors du transfert vers WhatsApp :', error.message);
        }
    }
});

// Démarrage des clients
console.log('Démarrage des bots...');
discordClient.login(DISCORD_BOT_TOKEN).catch(console.error);
waClient.initialize();
