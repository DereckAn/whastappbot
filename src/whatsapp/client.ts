import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestWaWebVersion,
    type WASocket,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import qrcode from "qrcode-terminal";
import { rm } from "fs/promises";
import { config } from "../config.js";
import { setupMessageHandler } from "./handler.js";
import { botState, logConnection } from "../web/state.js";

let current: WASocket | null = null; // socket activo; los viejos no reconectan

export async function startWhatsApp(): Promise<WASocket> {
    const { state, saveCreds } = await useMultiFileAuthState(config.whatsappAuthDir);
    // La versión fija de Baileys caduca (WhatsApp responde 405); usar la de web.whatsapp.com
    const { version } = await fetchLatestWaWebVersion();

    const sock = makeWASocket({
        auth: state,
        version,
        // Sin historial completo, pero con la sincronización inicial por defecto: trae los mapeos LID
        // que Baileys 7 necesita para los mensajes de grupo (con ella apagada no llegaban los links propios)
        syncFullHistory: false,
    });

    current = sock;
    sock.ev.on("creds.update", saveCreds);
    // Adjuntar aquí para que cada socket (incluidas las reconexiones) tenga handler
    setupMessageHandler(sock);

    sock.ev.on("connection.update", (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (connection) botState.connection = connection;
        if (connection === "connecting") logConnection("SOCKET", "Conectando con WhatsApp…");
        if (connection === "open") {
            botState.qr = null;
            botState.me = sock.user?.id.split(/[:@]/)[0] ?? null;
            botState.meName = sock.user?.name ?? null;
            logConnection("OK", `Sesión vinculada${botState.me ? ` con +${botState.me}` : ""}`);
        }

        if (qr) {
            botState.connection = "qr";
            botState.qr = qr;
            botState.qrAt = new Date().toISOString();
            botState.qrVersion++;
            logConnection("QR", "Nuevo código QR listo para escanear");
            console.log("Escanea este QR con WhatsApp:");
            qrcode.generate(qr, { small: true });
        }

        if (connection === "close" && sock === current) {
            const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

            console.log("Conexión cerrada. Reconectando:", shouldReconnect);
            botState.qr = null;
            if (shouldReconnect) {
                logConnection("WARN", `Conexión cerrada (código ${statusCode ?? "?"}), reconectando…`);
            } else {
                botState.connection = "loggedOut";
                logConnection("ERROR", "La sesión se cerró desde el teléfono. Borra la carpeta de sesión y reinicia el bot.");
            }

            if (shouldReconnect) {
                startWhatsApp();
            }
        }

        if (connection === "open") {
            console.log("✓ Conectado!");
        }
    });

    return sock;
}

// Desvincula el dispositivo, borra la sesión y arranca de nuevo para mostrar un QR nuevo
export async function resetWhatsApp(): Promise<void> {
    const old = current;
    current = null; // su evento "close" ya no reconecta
    await old?.logout().catch(() => old.end(undefined)); // sin conexión: solo cerrar
    await rm(config.whatsappAuthDir, { recursive: true, force: true });
    botState.connection = "connecting";
    botState.me = botState.meName = botState.qr = null;
    logConnection("WARN", "Sesión borrada desde la web, generando QR nuevo…");
    await startWhatsApp();
}
