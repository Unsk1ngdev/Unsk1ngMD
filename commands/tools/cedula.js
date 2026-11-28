'use strict';

require('dotenv').config();
const axios = require('axios');
const premium = require('../../lib/premium');
const database = require('../../lib/database');

// ─── Mapa de países ───────────────────────────────────────────────────────────
const VERIFIK_COUNTRIES = {
    AR: { name: 'Argentina',            flag: '🇦🇷', documentType: 'DNIAR', endpoint: '/v2/ar/cedula/extra'  },
    BO: { name: 'Bolivia',              flag: '🇧🇴', documentType: 'CI',    endpoint: '/v2/bo/cedula'        },
    BR: { name: 'Brasil',               flag: '🇧🇷', documentType: 'CPF',   endpoint: '/v2/br/cedula'        },
    CL: { name: 'Chile',                flag: '🇨🇱', documentType: 'RUN',   endpoint: '/v2/cl/cedula'        },
    CO: { name: 'Colombia',             flag: '🇨🇴', documentType: 'CC',    endpoint: '/v2/co/cedula'        },
    CR: { name: 'Costa Rica',           flag: '🇨🇷', documentType: 'CI',    endpoint: '/v2/cr/cedula'        },
    DO: { name: 'República Dominicana', flag: '🇩🇴', documentType: 'CIE',   flow: 'dominicanCedula'          },
    EC: { name: 'Ecuador',              flag: '🇪🇨', documentType: 'CI',    endpoint: '/v2/ec/cedula'        },
    SV: { name: 'El Salvador',          flag: '🇸🇻', documentType: 'DUI',   endpoint: '/v2/sv/cedula'        },
    GT: { name: 'Guatemala',            flag: '🇬🇹', documentType: 'DPI',   endpoint: '/v2/gt/cedula/extra'  },
    HN: { name: 'Honduras',             flag: '🇭🇳', documentType: 'DNI',   endpoint: '/v2/hn/cedula'        },
    MX: { name: 'México',               flag: '🇲🇽', documentType: 'CURP',  endpoint: '/v2/mx/cedula'        },
    PA: { name: 'Panamá',               flag: '🇵🇦', documentType: 'CID',   endpoint: '/v2/pa/cedula'        },
    PY: { name: 'Paraguay',             flag: '🇵🇾', documentType: 'CIC',   endpoint: '/v2/py/cedula'        },
    PE: { name: 'Perú',                 flag: '🇵🇪', documentType: 'DNI',   endpoint: '/v3/pe/cedula/extra'  },
    ES: { name: 'España',               flag: '🇪🇸', documentType: 'DNI',   endpoint: '/v2/es/cedula'        },
    UY: { name: 'Uruguay',              flag: '🇺🇾', documentType: 'CI',    endpoint: '/v2/uy/cedula'        },
    VE: { name: 'Venezuela',            flag: '🇻🇪', documentType: 'CI',    endpoint: '/v2/ve/cedula'        },
    US: { name: 'Estados Unidos',       flag: '🇺🇸', flow: 'usLicenseCrossCheck'                              },
    CA: { name: 'Canadá (Ontario)',     flag: '🇨🇦', flow: 'caOntarioLicense'                                 }
};

const COUNTRY_ALIASES  = { RD: 'DO', DO: 'DO' };
const VERIFIK_BASE     = 'https://api.verifik.co';
const DIRECTORIO_RNC   = 'https://api.directoriornc.com/api/DGII';
const HACIENDA_CR      = 'https://api.hacienda.go.cr/fe/ae';
const WATERMARK        = 'Unknown Codexツ</>';

const US_JURISDICTIONS = new Set(
    'AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC'.split(' ')
);

// ─── Rate limit simple por sender ────────────────────────────────────────────
const rateLimitMap = new Map();
function isRateLimited(sender) {
    const now   = Date.now();
    const entry = rateLimitMap.get(sender) || { count: 0, windowStart: now };
    if (now - entry.windowStart > 60_000) { entry.count = 0; entry.windowStart = now; }
    entry.count++;
    rateLimitMap.set(sender, entry);
    return entry.count > 5;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function normalizeCountry(code) {
    const u = String(code || '').toUpperCase();
    return COUNTRY_ALIASES[u] || u;
}

function countryList() {
    return Object.entries(VERIFIK_COUNTRIES).map(([code, item]) => {
        let cap = item.documentType || (item.flow === 'usLicenseCrossCheck' ? 'licencia PDF417' : 'licencia Ontario');
        return `• ${item.flag} ${code === 'DO' ? 'RD' : code} — ${item.name} (${cap})`;
    }).join('\n');
}

function isDirectChat(m) {
    const chat = m?.chat || m?.key?.remoteJid;
    if (typeof chat !== 'string' || chat === 'status@broadcast' || chat.endsWith('@g.us')) return false;
    if (typeof m.isGroup === 'boolean') return !m.isGroup;
    return /@(s\.whatsapp\.net|lid|c\.us)$/i.test(chat);
}

function maskDoc(value) {
    const d = String(value || '').replace(/\D/g, '');
    return d.length <= 4 ? '••••' : `${'•'.repeat(Math.min(8, d.length - 4))}${d.slice(-4)}`;
}

function readFlag(raw, names) {
    for (const name of names) {
        const m = raw.match(new RegExp(`(?:^|\\s)--${name}\\s+(?:"([^"]+)"|'([^']+)'|(\\S+))`, 'i'));
        if (m) return m[1] || m[2] || m[3] || '';
    }
    return '';
}

function posArgs(raw) {
    return raw.replace(/--[\w-]+\s+(?:"[^"]*"|'[^']*'|\S+)/g, ' ')
              .replace(/--autorizado\b/gi, ' ')
              .split(/\s+/).filter(Boolean);
}

async function send(sock, jid, m, text) {
    const body = String(text || '');
    const out  = body.includes(WATERMARK) ? body : `${body}\n\n${WATERMARK}`;
    return sock.sendMessage(jid, { text: out }, { quoted: m });
}

async function sendPhoto(sock, jid, m, imageData, caption) {
    try {
        const b64    = typeof imageData === 'string'
            ? imageData.replace(/^data:image\/\w+;base64,/, '')
            : imageData.toString('base64');
        const buffer = Buffer.from(b64, 'base64');
        await sock.sendMessage(jid, { image: buffer, caption: `${caption || ''}\n\n${WATERMARK}` }, { quoted: m });
        return true;
    } catch { return false; }
}

async function callVerifik(method, path, params, token) {
    const url     = `${VERIFIK_BASE}${path}`;
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    if (method === 'GET') {
        const r = await axios.get(url, { params, headers, timeout: 12000 });
        return r.data;
    }
    const r = await axios.post(url, params, { headers, 'Content-Type': 'application/json', timeout: 12000 });
    return r.data;
}

function httpError(err, pais) {
    const st = err.response?.status;
    const p  = pais ? `[${pais}] ` : '';
    if (st === 401 || st === 403) return `⚠️ ${p}Sin credenciales o permisos para esta consulta.`;
    if (st === 404) return `❌ ${p}El proveedor no encontró ese documento.`;
    if (st === 409) return `⚠️ ${p}Parámetros incompletos o formato inválido.`;
    if (st === 429) return `⏳ ${p}Límite de consultas alcanzado. Intenta más tarde.`;
    return `⚠️ ${p}Servicio no disponible ahora. Intenta más tarde.`;
}

// ─── Formateador genérico de identidad ───────────────────────────────────────
function formatIdentity(d, cc, country) {
    if (!d || typeof d !== 'object') return null;
    const lines = [`┏❐ 《 ${country.flag} VERIFICACIÓN — ${country.name} 》 ❐`];
    const add = (label, value) => {
        const v = value !== null && value !== undefined ? String(value).trim() : '';
        if (v && v !== 'not_available' && v !== 'N/A') lines.push(`┃ ${label}: ${v}`);
    };

    // Nombre
    const full = d.fullName || [d.firstName, d.lastName].filter(Boolean).join(' ') || d.nombre || d.name || '';
    add('Nombre completo',   full);
    add('Primer nombre',     d.firstName);
    add('Apellido',          d.lastName);
    add('Apellido paterno',  d.paternalLastName  || d.primerApellido);
    add('Apellido materno',  d.maternalLastName  || d.segundoApellido);
    if (Array.isArray(d.arrayName) && d.arrayName.length) {
        add('Partes del nombre', d.arrayName.join(' · '));
    }

    // Documento
    add('Tipo de documento', d.documentType);
    if (d.documentNumber) lines.push(`┃ Nº documento: ${maskDoc(d.documentNumber)}`);

    // Datos personales
    add('Fecha de nacimiento', d.dateOfBirth  || d.fechaNacimiento || d.birthDate);
    add('Género / Sexo',       d.gender       ?? d.sex ?? d.sexo ?? d.genero);
    add('Estado civil',        d.civilStatus  || d.estadoCivil);
    add('¿Vive?',              d.isAlive !== undefined ? (d.isAlive ? 'Sí ✅' : 'No ❌') : undefined);

    // Ubicación
    add('Dirección',           d.address       || d.direccion);
    add('Departamento',        d.department    || d.departamento);
    add('Municipio',           d.municipality  || d.municipio || d.ciudad);
    add('Provincia',           d.province      || d.provincia);
    add('Área',                d.area);
    add('Distrito',            d.homeDistrict  || d.district  || d.distrito);
    add('Estado/Región',       d.state         || d.region);
    add('País',                d.country       || d.pais);

    // Documento extra
    add('Fecha expedición',    d.expeditionDate  || d.fechaExpedicion || d.issueDate);
    add('Lugar expedición',    d.expeditionPlace || d.lugarExpedicion);
    add('Fecha vencimiento',   d.expirationDate  || d.fechaVencimiento);
    add('Dígito verificación', d.verificationDigit);
    add('UBIGEO RENIEC',       d.ubigeoReniec);
    add('Estado del doc.',     d.documentStatus  || d.status || d.estado || d.licenceStatus);
    add('Mesa de votación',    d.votingLocation  || d.mesaVotacion);
    add('Recinto',             d.votingCenter    || d.recinto);

    lines.push('┗❐');
    // Solo retorna si tiene al menos el nombre completo
    return lines.length > 3 ? lines.join('\n') : null;
}

// ─── Módulo ───────────────────────────────────────────────────────────────────
module.exports = {
    name: 'cedula',
    alias: ['dni', 'consultacedula', 'consultadni', 'identidad', 'rnc'],
    category: 'premium',
    desc: 'Verificación de identidad por país y consulta de RNC empresarial',
    usage: '.cedula paises | .cedula RD-NÚMERO | .cedula CO-NÚMERO --fecha DD/MM/YYYY | .cedula PE-NÚMERO',
    premiumOnly: true,

    execute: async ({ sock, m, args, isOwner }) => {
        const jid    = m.chat || m.key?.remoteJid;
        const sender = m.sender || m.key?.participant || jid;

        // Permiso
        const permitted = isOwner || database.isOwner(sender, sock) || premium.isPremium(sender, sock);
        if (!permitted) return send(sock, jid, m, '⭐ Este comando es exclusivo para usuarios *Premium*.');

        const raw = (args || []).join(' ').trim();

        // Ayuda
        if (!raw || /^ayuda$/i.test(raw)) {
            return send(sock, jid, m,
                '┏❐ 《 🪪 VERIFICACIÓN DE IDENTIDAD / RNC 》 ❐\n' +
                '┃\n' +
                '┃ • Lista de países: `.cedula paises`\n' +
                '┃ • RD (11 dígitos): `.cedula RD-00116843434`\n' +
                '┃ • Colombia CC:     `.cedula CO-1234567890 --fecha 10/10/2015`\n' +
                '┃ • Perú DNI:        `.cedula PE-12345678`\n' +
                '┃ • Argentina DNI:   `.cedula AR-44768756`\n' +
                '┃ • México CURP:     `.cedula MX-CURP18LETRAS`\n' +
                '┃ • EE.UU. licencia: `.cedula US-FL-D123456 --nombre Ana --apellido Perez --barcode TEXTO_PDF417`\n' +
                '┃ • Ontario (CA):    `.cedula CA-ON-NUMERO`\n' +
                '┃ • RNC empresa RD:  `.cedula RNC-101001577`\n' +
                '┃ • Empresa CR:      `.cedula empresa CR 3101000000`\n' +
                '┃\n' +
                '┃ Solo funciona en chat directo.\n' +
                '┃ Perú puede incluir foto. RD devuelve nombre completo.\n' +
                '┗❐'
            );
        }

        // Lista de países
        if (/^paises$/i.test(raw)) {
            return send(sock, jid, m,
                `🌍 *Países integrados*\n${countryList()}\n\n` +
                'Colombia: agrega `--fecha DD/MM/YYYY` para datos extendidos.\n' +
                'Perú: puede incluir foto.\n' +
                'RD: devuelve nombre completo desde la JCE.'
            );
        }

        // Rate limit
        if (isRateLimited(sender)) {
            return send(sock, jid, m, '⏳ Demasiadas consultas seguidas. Espera un minuto.');
        }

        // Chat directo
        if (!isDirectChat(m)) {
            return send(sock, jid, m, '🔒 Las verificaciones solo se pueden hacer en chat directo con el bot.');
        }

        // Token
        const token = (process.env.VERIFIK_TOKEN || '').trim();
        if (!token) {
            return send(sock, jid, m, '❌ El servicio no está configurado. Contacta al administrador.');
        }

        // ════════════════════════════════════════════════════════════════
        // RNC EMPRESARIAL
        // ════════════════════════════════════════════════════════════════
        const rncMatch = raw.match(/^(?:RNC[-\s]*)?(\d{9})$/i);
        if (rncMatch && (raw.toUpperCase().startsWith('RNC') || ['1', '4', '5'].includes(rncMatch[1][0]))) {
            const rnc = rncMatch[1];
            try {
                const res  = await axios.get(`${DIRECTORIO_RNC}/${rnc}`, { timeout: 7000, headers: { 'User-Agent': 'Bot/1.0' } });
                const data = res.data;
                if (!data || !(data.nombreCompleto || data.nombreComercial || data.rnc)) {
                    return send(sock, jid, m, `❌ No se encontró información para el RNC *${rnc}*.`);
                }
                const lines = [
                    '┏❐ 《 🏢 REGISTRO EMPRESARIAL (RNC) 》 ❐',
                    `┃ Razón social:     ${data.nombreCompleto || 'No disponible'}`,
                    `┃ RNC:              ${rnc}`,
                    data.nombreComercial ? `┃ Nombre comercial: ${data.nombreComercial}` : null,
                    data.estado          ? `┃ Estado:           ${data.estado}` : null,
                    data.actividad       ? `┃ Actividad:        ${data.actividad}` : null,
                    data.categoria       ? `┃ Categoría:        ${data.categoria}` : null,
                    data.regimen         ? `┃ Régimen:          ${data.regimen}` : null,
                    '┃ Fuente: DirectorioRNC / DGII',
                    '┗❐'
                ].filter(Boolean).join('\n');
                return send(sock, jid, m, lines);
            } catch {
                return send(sock, jid, m, '⚠️ No se pudo consultar el RNC. Intenta más tarde.');
            }
        }

        // ════════════════════════════════════════════════════════════════
        // EMPRESA COSTA RICA
        // ════════════════════════════════════════════════════════════════
        const parts = posArgs(raw);
        if (/^empresa$/i.test(parts[0] || '')) {
            const bizCC  = normalizeCountry(parts[1]);
            const bizNum = String(parts[2] || '').replace(/\D/g, '');
            if (bizCC !== 'CR' || bizNum.length < 9 || bizNum.length > 12) {
                return send(sock, jid, m, '⚠️ Uso: `.cedula empresa CR IDENTIFICACIÓN` (9-12 dígitos).');
            }
            try {
                const res  = await axios.get(HACIENDA_CR, { params: { identificacion: bizNum }, timeout: 8000, headers: { 'User-Agent': 'Bot/1.0' } });
                const data = res.data;
                if (String(data?.tipoIdentificacion) !== '02') {
                    return send(sock, jid, m, '❌ No corresponde a una persona jurídica registrada.');
                }
                const acts = Array.isArray(data.actividades) ? data.actividades.slice(0, 2).map(a => a.descripcion).filter(Boolean) : [];
                const lines = [
                    '┏❐ 《 🇨🇷 REGISTRO EMPRESARIAL CR 》 ❐',
                    `┃ Razón social:   ${data.nombre || 'No disponible'}`,
                    `┃ Identificación: ${bizNum}`,
                    `┃ Estado:  ${data.situacion?.estado || 'No especificado'}`,
                    `┃ Régimen: ${data.regimen?.descripcion || 'No especificado'}`,
                    ...acts.map(a => `┃ Actividad: ${a}`),
                    '┃ Fuente: Ministerio de Hacienda CR',
                    '┗❐'
                ].join('\n');
                return send(sock, jid, m, lines);
            } catch (err) {
                const st  = err.response?.status;
                const msg = st === 404 ? '❌ No encontrada en el registro tributario.'
                    : st === 429 ? '⏳ Hacienda limitó las consultas. Intenta más tarde.'
                    : '⚠️ No se pudo consultar el registro empresarial.';
                return send(sock, jid, m, msg);
            }
        }

        // ════════════════════════════════════════════════════════════════
        // PARSEO PAÍS + DOCUMENTO
        // ════════════════════════════════════════════════════════════════
        const explicitCC     = readFlag(raw, ['pais', 'country']);
        const compactJ       = parts[0]?.match(/^([A-Z]{2})-([A-Z]{2})-(.+)$/i);  // US-FL-D123
        const compactC       = parts[0]?.match(/^([A-Z]{2})-(.+)$/i);              // RD-00116843434
        const inlineJuris    = compactJ?.[2]?.toUpperCase() || '';

        const countryCode = normalizeCountry(
            explicitCC || (compactJ ? compactJ[1] : compactC ? compactC[1] : parts[0])
        );
        const country = VERIFIK_COUNTRIES[countryCode];

        const numberRaw = readFlag(raw, ['numero', 'license', 'licencia'])
            || (compactJ   ? compactJ[3]
            : compactC     ? compactC[2]
            : explicitCC   ? (parts[0] || '')
            : (parts[1]    || ''));
        const documentNumber = numberRaw.replace(/\D/g, '');

        if (!country || !documentNumber) {
            return send(sock, jid, m,
                '❓ Formato no reconocido.\nUsa `.cedula paises` para ver los disponibles.\n' +
                'Ejemplo: `.cedula RD-00116843434`'
            );
        }
        if (documentNumber.length < 4 || documentNumber.length > 25) {
            return send(sock, jid, m, '⚠️ Número de documento con longitud inválida. Verifica el país y formato.');
        }

        // ════════════════════════════════════════════════════════════════
        // REPÚBLICA DOMINICANA
        // La API de Verifik devuelve: firstName, lastName, fullName,
        // arrayName, documentType, documentNumber.
        // No devuelve foto, fecha de nacimiento, dirección ni género.
        // Complementamos con DGII si es RNC de persona física.
        // ════════════════════════════════════════════════════════════════
        if (countryCode === 'DO') {
            if (documentNumber.length !== 11) {
                return send(sock, jid, m,
                    '⚠️ La cédula dominicana debe tener exactamente 11 dígitos.\n' +
                    'Ejemplo: `.cedula RD-00116843434`'
                );
            }

            let verifData = null;
            let dgiiData  = null;

            // 1️⃣ Consulta Verifik (JCE)
            try {
                const res = await callVerifik('GET', '/v2/do/cedula',
                    { documentType: 'CIE', documentNumber }, token);
                verifData = res?.data || res;
                // Descartar si está vacío o solo tiene campos vacíos
                if (!verifData || typeof verifData !== 'object' || !Object.keys(verifData).length) {
                    verifData = null;
                }
            } catch (err) {
                const st = err.response?.status;
                if (st === 404) {
                    // No encontrado en Verifik, seguimos con DGII
                } else if (st === 401 || st === 403) {
                    return send(sock, jid, m, '⚠️ Sin credenciales para la consulta. Contacta al administrador.');
                } else if (st === 409) {
                    return send(sock, jid, m, '⚠️ Formato de cédula inválido para el proveedor.');
                } else if (st === 429) {
                    return send(sock, jid, m, '⏳ Límite de consultas alcanzado. Espera un momento.');
                }
                // Para otros errores continuamos con DGII
            }

            // 2️⃣ Consulta complementaria DGII (registro de persona física)
            // La cédula en DGII puede estar como RNC de persona física
            // La API devuelve nombre, estado, etc.
            try {
                const res = await axios.get(`${DIRECTORIO_RNC}/${documentNumber}`, {
                    timeout: 7000,
                    headers: { 'User-Agent': 'Bot/1.0' }
                });
                const d = res.data;
                if (d && (d.nombre || d.nombreCompleto)) {
                    dgiiData = d;
                }
            } catch {
                // DGII no encontró o falló, es normal
            }

            // Si ninguno devolvió datos
            if (!verifData && !dgiiData) {
                return send(sock, jid, m,
                    `❌ No se encontró ningún registro para la cédula *${maskDoc(documentNumber)}*.\n` +
                    'Verifica que el número sea correcto (11 dígitos sin guiones).'
                );
            }

            // Construir respuesta combinada
            const lines = [`┏❐ 《 🇩🇴 VERIFICACIÓN — República Dominicana 》 ❐`];
            const addL = (label, value) => {
                const v = value !== null && value !== undefined ? String(value).trim() : '';
                if (v && v !== 'not_available') lines.push(`┃ ${label}: ${v}`);
            };

            // Datos de Verifik (JCE)
            if (verifData) {
                const full = verifData.fullName
                    || [verifData.firstName, verifData.lastName].filter(Boolean).join(' ')
                    || '';
                addL('Nombre completo', full);
                addL('Primer nombre',   verifData.firstName);
                addL('Apellido',        verifData.lastName);
                if (Array.isArray(verifData.arrayName) && verifData.arrayName.length) {
                    addL('Partes del nombre', verifData.arrayName.join(' · '));
                }
                addL('Tipo de documento', verifData.documentType || 'CIE');
                lines.push(`┃ Nº cédula: ${maskDoc(documentNumber)}`);
                lines.push('┃ Fuente: Junta Central Electoral (JCE)');
            } else {
                lines.push(`┃ Nº cédula: ${maskDoc(documentNumber)}`);
            }

            // Datos DGII si están disponibles
            if (dgiiData) {
                lines.push('┃ ─────────────────────────────');
                addL('Nombre DGII',       dgiiData.nombre || dgiiData.nombreCompleto);
                addL('Nombre comercial',  dgiiData.nombreComercial);
                addL('Estado DGII',       dgiiData.estado);
                addL('Actividad',         dgiiData.actividad);
                addL('Categoría',         dgiiData.categoria);
                addL('Régimen',           dgiiData.regimen);
                lines.push('┃ Fuente: DGII (registro tributario)');
            }

            // Nota sobre foto
            lines.push('┃ ─────────────────────────────');
            lines.push('┃ ℹ️ La JCE no expone foto por API pública.');
            lines.push('┃ Para foto debes usar OCR con imagen de la cédula.');
            lines.push('┗❐');

            return send(sock, jid, m, lines.join('\n'));
        }

        // ════════════════════════════════════════════════════════════════
        // EE. UU. — DRIVER LICENSE CROSS-CHECK
        // ════════════════════════════════════════════════════════════════
        if (country.flow === 'usLicenseCrossCheck') {
            const state     = (readFlag(raw, ['estado', 'state']) || inlineJuris).toUpperCase();
            const firstName = readFlag(raw, ['nombre', 'first-name', 'firstName']);
            const lastName  = readFlag(raw, ['apellido', 'last-name', 'lastName']);
            const barcode   = readFlag(raw, ['rawBarcode', 'barcode']);
            const dob       = readFlag(raw, ['dob', 'fecha-nacimiento', 'dateOfBirth']);

            if (!US_JURISDICTIONS.has(state) || !firstName || !lastName || !barcode) {
                return send(sock, jid, m,
                    '⚠️ Para EE.UU. debes incluir:\n' +
                    '`--estado FL` (u otro estado), `--nombre`, `--apellido` y `--barcode` (texto PDF417).\n' +
                    'Opcional: `--dob YYYY-MM-DD`'
                );
            }
            try {
                const body = { licenseNumber: numberRaw, firstName, lastName, state, rawBarcode: barcode };
                if (dob) body.dateOfBirth = dob;
                const res     = await callVerifik('POST', '/v2/usa/driver-license/cross-check', body, token);
                const result  = res?.data || {};
                const verdict = result.verdict === 'confirmed'
                    ? '✅ Coincidencia confirmada entre datos y código de barras.'
                    : result.verdict === 'mismatch'
                    ? '❌ El proveedor detectó una discrepancia.'
                    : '⚠️ Proveedor respondió sin veredicto reconocible.';
                return send(sock, jid, m,
                    `┏❐ 《 🇺🇸 LICENCIA EE.UU. — ${state} 》 ❐\n` +
                    `┃ Documento: ${maskDoc(numberRaw)}\n` +
                    `┃ ${verdict}\n` +
                    '┗❐'
                );
            } catch (err) {
                return send(sock, jid, m, httpError(err, country.name));
            }
        }

        // ════════════════════════════════════════════════════════════════
        // CANADÁ — ONTARIO LICENSE
        // ════════════════════════════════════════════════════════════════
        if (country.flow === 'caOntarioLicense') {
            const province = (readFlag(raw, ['provincia', 'estado', 'province', 'state']) || inlineJuris).toUpperCase();
            if (province !== 'ON') {
                return send(sock, jid, m, '⚠️ La integración cubre solo Ontario. Usa `--provincia ON`.');
            }
            try {
                const res    = await callVerifik('GET', '/v2/ca/ontario/driver-license', { documentNumber: numberRaw }, token);
                const result = res?.data || {};
                const st     = result.valid === true || /^valid$/i.test(result.licenceStatus || '')
                    ? '✅ Licencia vigente.'
                    : result.valid === false || /^invalid|expired$/i.test(result.licenceStatus || '')
                    ? '❌ Licencia no vigente.'
                    : '⚠️ Estado no reconocible.';
                return send(sock, jid, m,
                    `┏❐ 《 🇨🇦 LICENCIA ONTARIO 》 ❐\n` +
                    `┃ Documento: ${maskDoc(numberRaw)}\n┃ ${st}\n┗❐`
                );
            } catch (err) {
                return send(sock, jid, m, httpError(err, country.name));
            }
        }

        // ════════════════════════════════════════════════════════════════
        // COLOMBIA — básico o extendido (con fecha)
        // ════════════════════════════════════════════════════════════════
        if (countryCode === 'CO') {
            const fechaExp = readFlag(raw, ['fecha', 'date', 'expedition']);
            const ep       = fechaExp ? '/v2/co/cedula/extra' : '/v2/co/cedula';
            const params   = { documentType: 'CC', documentNumber };
            if (fechaExp) params.date = fechaExp;
            try {
                const res  = await callVerifik('GET', ep, params, token);
                const data = res?.data || res;
                const text = formatIdentity(data, 'CO', country);
                return send(sock, jid, m,
                    text || (
                        `✅ Registro encontrado en Colombia para ${maskDoc(documentNumber)}.\n` +
                        (fechaExp ? '' : 'Agrega `--fecha DD/MM/YYYY` para datos extendidos.')
                    )
                );
            } catch (err) {
                return send(sock, jid, m, httpError(err, country.name));
            }
        }

        // ════════════════════════════════════════════════════════════════
        // PERÚ — puede incluir foto base64
        // ════════════════════════════════════════════════════════════════
        if (countryCode === 'PE') {
            if (documentNumber.length !== 8) {
                return send(sock, jid, m, '⚠️ El DNI peruano debe tener exactamente 8 dígitos.');
            }
            try {
                const res    = await callVerifik('GET', '/v3/pe/cedula/extra', { documentType: 'DNI', documentNumber }, token);
                const data   = res?.data || res;
                const photo  = data?.photo && data.photo !== 'not_available' ? data.photo : null;
                const text   = formatIdentity(data, 'PE', country);

                if (text) await send(sock, jid, m, text);
                if (photo) {
                    const ok = await sendPhoto(sock, jid, m, photo, `📷 Foto titular — DNI ${maskDoc(documentNumber)} (Perú)`);
                    if (!ok) await send(sock, jid, m, '⚠️ No se pudo enviar la foto.');
                }
                if (!text && !photo) {
                    return send(sock, jid, m, `✅ Registro encontrado para ${maskDoc(documentNumber)} (Perú).`);
                }
                return;
            } catch (err) {
                return send(sock, jid, m, httpError(err, country.name));
            }
        }

        // ════════════════════════════════════════════════════════════════
        // RESTO DE PAÍSES
        // ════════════════════════════════════════════════════════════════
        const endpoint = country.endpoint;
        if (!endpoint) {
            return send(sock, jid, m, `⚠️ País ${country.name} sin endpoint configurado actualmente.`);
        }

        try {
            const res  = await callVerifik('GET', endpoint, { documentType: country.documentType, documentNumber }, token);
            const data = res?.data || res;

            if (!data || typeof data !== 'object' || !Object.keys(data).length) {
                return send(sock, jid, m, `❌ El proveedor no devolvió datos para ${maskDoc(documentNumber)} (${country.name}).`);
            }

            const text = formatIdentity(data, countryCode, country);
            return send(sock, jid, m,
                text || `✅ Registro encontrado en ${country.name} para ${maskDoc(documentNumber)}.`
            );
        } catch (err) {
            return send(sock, jid, m, httpError(err, country.name));
        }
    }
};