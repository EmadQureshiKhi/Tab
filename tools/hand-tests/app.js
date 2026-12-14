// Tab hand-test page: one static ES module, no dependencies, no build step.
// It never asks for, accepts or stores a recovery phrase or a private key.
// Network access: this page's own files and the public ME testnet REST endpoint only.

const PAGE_VERSION = 'hand-tests 1.0.0';

export const NETWORKS = {
  testnet: {
    id: 'testnet',
    label: 'ME testnet',
    chainId: 'mechain_400-1',
    rpc: 'https://beta-hub-26657.explorer-testnet.me',
    rest: 'https://beta-hub-1317.explorer-testnet.me',
    explorer: 'https://www.explorer-testnet.me',
    restReadable: true,
  },
  mainnet: {
    id: 'mainnet',
    label: 'ME mainnet',
    chainId: 'me-chain',
    rpc: 'http://118.175.0.247:16657',
    rest: 'http://118.175.0.247:11317',
    explorer: 'https://explorer.mec.me',
    // Plain HTTP on a bare IP with no CORS header: a browser page cannot read it.
    restReadable: false,
  },
};

const MEC = { coinDenom: 'MEC', coinMinimalDenom: 'umec', coinDecimals: 8 };
const DEFAULT_MSG = { whoami: {} };
const POLL_EVERY_MS = 3000;
const POLL_TRIES = 40;
const LOG_KEY = 'tab-hand-tests-log-v1';

// ---------------------------------------------------------------- small helpers

const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else node.setAttribute(k, v);
  }
  for (const child of children) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function show(node, ...children) {
  node.replaceChildren(...children.filter((c) => c != null && c !== false));
  node.hidden = false;
}

function kvList(pairs) {
  const dl = el('dl', { class: 'kv' });
  for (const [k, v, cls] of pairs) {
    if (v === undefined) continue;
    dl.append(el('dt', { text: k }));
    const dd = el('dd', cls ? { class: cls } : {});
    if (v instanceof Node) dd.append(v);
    else dd.textContent = v === null || v === '' ? '(empty)' : String(v);
    dl.append(dd);
  }
  return dl;
}

function link(href, text) {
  const a = el('a', { href, target: '_blank', rel: 'noopener noreferrer' });
  a.textContent = text ?? href;
  return a;
}

function safeStringify(value) {
  const seen = new WeakSet();
  try {
    return JSON.stringify(value, (k, v) => {
      if (v instanceof Uint8Array) return `Uint8Array(hex:${toHex(v)})`;
      if (typeof v === 'bigint') return v.toString();
      if (typeof v === 'function') return `[function ${v.name || 'anonymous'}]`;
      if (v && typeof v === 'object') {
        if (seen.has(v)) return '[circular]';
        seen.add(v);
      }
      return v;
    });
  } catch (e) {
    return `[unserialisable: ${e && e.message}]`;
  }
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}${p(d.getUTCMilliseconds(), 3)}`;
}

function errText(e) {
  if (e == null) return String(e);
  if (typeof e === 'string') return e;
  if (e instanceof Error) return `${e.name}: ${e.message}`;
  return safeStringify(e);
}

function fetchWithTimeout(url, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  return fetch(url, { cache: 'no-store', signal: ctl.signal, referrerPolicy: 'no-referrer' }).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------- bech32 address check (checksum verified)

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function polymod(values) {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}

function hrpExpand(hrp) {
  const out = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}

/** True for a lower-case `me1` account (20 bytes) or contract (32 bytes) address with a valid checksum. */
export function isMeAddress(s) {
  if (typeof s !== 'string' || !s.startsWith('me1') || s !== s.toLowerCase()) return false;
  const data = Array.from(s.slice(3), (c) => CHARSET.indexOf(c));
  if (data.some((x) => x < 0)) return false;
  if (data.length !== 38 && data.length !== 58) return false;
  return polymod([...hrpExpand('me'), ...data]) === 1;
}

/** Builds a `me1` address from raw bytes. Used by the fake bridge for a made-up address. */
export function meAddressFromBytes(bytes) {
  const data = [];
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      data.push((acc >>> bits) & 31);
    }
  }
  if (bits > 0) data.push((acc << (5 - bits)) & 31);
  const mod = polymod([...hrpExpand('me'), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const chk = [];
  for (let p = 0; p < 6; p++) chk.push((mod >>> (5 * (5 - p))) & 31);
  return 'me1' + [...data, ...chk].map((d) => CHARSET[d]).join('');
}

// ---------------------------------------------------------------- secret guard

// A recovery phrase is 12 to 24 plain words. Any field that starts to look like one is wiped.
const PHRASE_LIKE = /(?:\b[a-z]{3,8}\b[\s,]+){7,}\b[a-z]{3,8}\b/i;
const HEX_KEY_LIKE = /\b(?:0x)?[0-9a-f]{64}\b/i;

function looksSecret(value, allowHex) {
  if (PHRASE_LIKE.test(value)) return true;
  if (!allowHex && HEX_KEY_LIKE.test(value)) return true;
  return false;
}

function guardField(input, { allowHex = false } = {}) {
  const note = el('p', { class: 'bad guard-note', role: 'alert', text: 'That looked like a recovery phrase or a private key, so it was wiped. Never type or paste one into any web page.' });
  note.hidden = true;
  (input.closest('.field') || input).after(note);
  input.addEventListener('input', () => {
    if (looksSecret(input.value, allowHex)) {
      input.value = '';
      note.hidden = false;
      logLine('guard', 'A field that looked like a secret was wiped before use. Nothing was stored or sent.');
    } else if (input.value) {
      note.hidden = true;
    }
  });
}

// ---------------------------------------------------------------- SHA-256 (crypto.subtle when available, plain JS otherwise)

const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Plain(bytes) {
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  const len = bytes.length;
  const padded = new Uint8Array(((len + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(len / 0x20000000));
  view.setUint32(padded.length - 4, (len << 3) >>> 0);
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K256[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) ov.setUint32(i * 4, h[i]);
  return out;
}

async function sha256Hex(bytes) {
  if (globalThis.crypto?.subtle) {
    try {
      return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    } catch {
      /* fall through to the plain version */
    }
  }
  return toHex(sha256Plain(bytes));
}

// ---------------------------------------------------------------- page settings from the link

function readConfig() {
  // Settings may sit in the query (?a=1) or in the fragment (#a=1), in case a host drops the query; the fragment wins.
  const q = new URLSearchParams(location.search);
  for (const [k, v] of new URLSearchParams(location.hash.replace(/^#/, ''))) q.set(k, v);
  const problems = [];
  const netRaw = (q.get('network') || 'testnet').toLowerCase();
  const network = NETWORKS[netRaw] ? netRaw : 'testnet';
  if (!NETWORKS[netRaw]) problems.push(`Unknown network "${netRaw}", using testnet.`);

  const contractRaw = (q.get('contract') || '').trim();
  let contract = '';
  if (!contractRaw) problems.push('No contract in the link, so the send buttons stay off. Ask for the full link.');
  else if (!isMeAddress(contractRaw)) problems.push(`The contract in the link is not a valid me1 address: ${contractRaw}`);
  else contract = contractRaw;

  let msg = DEFAULT_MSG;
  let msgOk = true;
  const msgRaw = q.get('msg');
  if (msgRaw != null && msgRaw !== '') {
    try {
      const parsed = JSON.parse(msgRaw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object');
      msg = parsed;
    } catch (e) {
      msgOk = false;
      problems.push(`The msg in the link is not a JSON object (${e.message}), so the send buttons stay off.`);
    }
  }

  let timeoutS = Number(q.get('timeout') || 60);
  if (!Number.isFinite(timeoutS)) timeoutS = 60;
  timeoutS = Math.min(600, Math.max(5, Math.round(timeoutS)));

  const fake = q.get('fakebridge') || '';
  return { network, contract, msg, msgOk, timeoutS, problems, fake, canSend: Boolean(contract) && msgOk };
}

// ---------------------------------------------------------------- log

const logEntries = [];

function maskTokens(value) {
  if (Array.isArray(value)) return value.map(maskTokens);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/token$/i.test(k) && typeof v === 'string') out[k] = `<masked: ${v.length} characters>`;
      else out[k] = maskTokens(v);
    }
    return out;
  }
  return value;
}

/** Returns the text to log for a raw payload: verbatim, except that values of `*token` keys are masked. */
function rawForLog(payload) {
  if (typeof payload === 'string') {
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return payload.replace(/("[A-Za-z]*[Tt]oken"\s*:\s*")([^"]*)(")/g, (m, a, v, z) => `${a}<masked: ${v.length} characters>${z}`);
    }
    const masked = safeStringify(maskTokens(parsed));
    return masked === safeStringify(parsed) ? payload : `${masked}   [string payload; token value masked]`;
  }
  return safeStringify(maskTokens(payload));
}

function header() {
  const cfg = state.cfg || { network: '?', contract: '', msg: {}, timeoutS: '?' };
  return [
    `# ${PAGE_VERSION}`,
    `# page: ${location.origin}${location.pathname}`,
    `# network=${cfg.network} contract=${cfg.contract || '(none)'} msg=${JSON.stringify(cfg.msg)} funds=[] timeout=${cfg.timeoutS}s${cfg.fake ? ` fakebridge=${cfg.fake}` : ''}`,
    `# userAgent: ${navigator.userAgent}`,
  ].join('\n');
}

function renderLog() {
  const box = $('log-box');
  box.value = [header(), ...logEntries].join('\n');
  box.scrollTop = box.scrollHeight;
  try {
    localStorage.setItem(LOG_KEY, JSON.stringify(logEntries.slice(-400)));
  } catch {
    /* storage may be off inside a container */
  }
}

function logLine(tag, text) {
  logEntries.push(`${new Date().toISOString()} [${tag}] ${text}`);
  renderLog();
}

function logRaw(tag, label, payload) {
  logLine(tag, `${label}: ${rawForLog(payload)}`);
}

// ---------------------------------------------------------------- detection

const CHANNELS = [
  { name: 'window.flutter_inappwebview', get: (w) => w.flutter_inappwebview, fn: 'callHandler' },
  { name: 'window.webkit.messageHandlers.jsToApp', get: (w) => w.webkit?.messageHandlers?.jsToApp, fn: 'postMessage' },
  { name: 'window.jsToApp', get: (w) => w.jsToApp, fn: 'postMessage' },
  { name: 'window.JSBright', get: (w) => w.JSBright, fn: 'postMessage' },
  { name: 'window.MyKotlinObject', get: (w) => w.MyKotlinObject, fn: 'postMessage' },
];

function detect() {
  const w = window;
  const rows = [];
  let channel = null;
  for (const c of CHANNELS) {
    let obj;
    try {
      obj = c.get(w);
    } catch {
      obj = undefined;
    }
    const present = obj !== undefined && obj !== null;
    const usable = present && typeof obj[c.fn] === 'function';
    rows.push({ name: c.name, what: '', state: usable ? 'found' : present ? `present, but no ${c.fn}()` : 'not found' });
    if (usable && !channel) channel = { ...c, obj };
  }
  const mw = w.meWallet;
  const mwUsable = mw && typeof mw.connect === 'function' && typeof mw.requestTransaction === 'function';
  rows.push({ name: 'window.meWallet', what: 'Meta Earth Wallet extension', state: mwUsable ? 'found' : mw ? 'present, but no connect() or requestTransaction()' : 'not found' });
  const kp = w.keplr;
  rows.push({ name: 'window.keplr', what: 'Keplr', state: kp && typeof kp.experimentalSuggestChain === 'function' ? 'found' : kp ? 'present, but no experimentalSuggestChain()' : 'not found' });

  let signer = 'none';
  if (channel) signer = `ME Pass container (${channel.name})`;
  else if (mwUsable) signer = 'Meta Earth Wallet extension';
  else if (kp && typeof kp.experimentalSuggestChain === 'function') signer = 'Keplr';
  return { rows, channel, meWallet: mwUsable ? mw : null, keplr: kp, signer };
}

let lastDetectText = '';

function renderDetect(reason) {
  const d = detect();
  state.detected = d;
  const list = $('env-list');
  list.replaceChildren(
    ...d.rows.map((r) =>
      el('li', {},
        el('div', { class: 'check-row' },
          el('span', {}, codeName(r.name), r.what ? el('span', { class: 'what', text: ` ${r.what}` }) : null),
          el('span', { class: `pill ${r.state === 'found' ? 'ok' : r.state === 'not found' ? 'off' : 'odd'}`, text: r.state }))),
    ),
  );
  $('env-summary').textContent = d.signer === 'none' ? 'No wallet found. Signer this page would use: none.' : `Signer this page would use: ${d.signer}.`;
  $('env-summary').className = d.signer === 'none' ? 'summary muted' : 'summary good';
  $('env-ua').textContent = `User agent: ${navigator.userAgent}`;

  const text = d.rows.map((r) => `${r.name}=${r.state}`).join('; ');
  if (text !== lastDetectText) {
    lastDetectText = text;
    logLine('detect', `${reason}: ${text}; signer=${d.signer}`);
  }

  // Extension panel status.
  if (d.meWallet) {
    $('mw-status').textContent = `Extension found. Methods: ${listMethods(d.meWallet).join(', ') || '(none listed)'}.`;
    $('mw-status').className = 'summary good';
  } else {
    $('mw-status').textContent = 'Extension not found in this browser.';
    $('mw-status').className = 'summary muted';
  }
  // ME Pass panel status.
  if (d.channel) {
    $('mp-status').textContent = `ME Pass container channel found: ${d.channel.name}. Answers are read through window.MeConnect.`;
    $('mp-status').className = 'summary good';
  } else {
    $('mp-status').textContent = 'Not inside ME Pass: no container channel found.';
    $('mp-status').className = 'summary muted';
  }
  updateButtons();
  return d;
}

/** A dotted name in code type that may wrap after each dot. */
function codeName(name) {
  const span = el('span', { class: 'mono' });
  name.split('.').forEach((part, i) => {
    if (i > 0) span.append('.', document.createElement('wbr'));
    span.append(part);
  });
  return span;
}

function listMethods(obj) {
  const names = new Set();
  let o = obj;
  for (let depth = 0; o && o !== Object.prototype && depth < 4; depth++) {
    for (const k of Object.getOwnPropertyNames(o)) {
      if (k === 'constructor') continue;
      try {
        if (typeof obj[k] === 'function') names.add(`${k}()`);
        else if (['string', 'number', 'boolean'].includes(typeof obj[k])) names.add(`${k}=${String(obj[k])}`);
      } catch {
        /* getter threw */
      }
    }
    o = Object.getPrototypeOf(o);
  }
  return [...names].sort();
}

// ---------------------------------------------------------------- state and buttons

const state = {
  cfg: null,
  detected: null,
  mwBusy: false,
  mwAddress: '',
  pending: new Map(), // methodId -> { method, startedAt, timer, timedOut, resultNode }
  poll: null,
};

function updateButtons() {
  const d = state.detected;
  const cfg = state.cfg;
  $('btn-mw-connect').disabled = !d?.meWallet || state.mwBusy;
  $('btn-mw-send').disabled = !d?.meWallet || state.mwBusy || !cfg.canSend || !state.mwAddress;
  $('btn-mw-allowances').disabled = !state.mwAddress;
  const signPending = [...state.pending.values()].some((p) => p.method === 'sendAuthSign' && !p.done);
  const userPending = [...state.pending.values()].some((p) => p.method === 'getUserInfo' && !p.done && !p.timedOut);
  $('btn-mp-user').disabled = !d?.channel || userPending;
  $('btn-mp-sign').disabled = !d?.channel || !cfg.canSend || signPending;
}

// ---------------------------------------------------------------- test 1: Keplr

function chainInfo(net, coinType, style) {
  const n = NETWORKS[net];
  const evm = style === 'evm';
  return {
    chainId: n.chainId,
    chainName: `${n.label} (Tab check, path ${coinType}, ${evm ? 'EVM-style' : 'standard'})`,
    rpc: n.rpc,
    rest: n.rest,
    bip44: { coinType },
    bech32Config: {
      bech32PrefixAccAddr: 'me',
      bech32PrefixAccPub: 'mepub',
      bech32PrefixValAddr: 'mevaloper',
      bech32PrefixValPub: 'mevaloperpub',
      bech32PrefixConsAddr: 'mevalcons',
      bech32PrefixConsPub: 'mevalconspub',
    },
    currencies: [MEC],
    feeCurrencies: [{ ...MEC, gasPriceStep: { low: 0.1, average: 0.1, high: 0.2 } }],
    stakeCurrency: MEC,
    features: evm ? ['cosmwasm', 'eth-address-gen', 'eth-key-sign'] : ['cosmwasm'],
  };
}

/** Reads back the setup the wallet actually stored for a chain id, when the wallet offers a way to. */
async function storedSetup(wallet, chainId) {
  try {
    if (typeof wallet.getChainInfoWithoutEndpoints === 'function') return await wallet.getChainInfoWithoutEndpoints(chainId);
    if (typeof wallet.getChainInfosWithoutEndpoints === 'function') {
      const all = await wallet.getChainInfosWithoutEndpoints();
      return (all || []).find((c) => c && c.chainId === chainId) || null;
    }
  } catch (e) {
    return { error: errText(e) };
  }
  return undefined;
}

async function suggestAndShow() {
  const wallet = window.keplr;
  const name = 'Keplr';
  const out = $('t1-result');
  if (!wallet || typeof wallet.experimentalSuggestChain !== 'function') {
    show(out, el('p', { class: 'bad', text: `${name} was not found in this browser. Install it from its official store page, reload, and try again.` }));
    logLine('t1', `${name} not found`);
    return;
  }
  const coinType = Number(document.querySelector('input[name="coin-type"]:checked').value);
  const style = document.querySelector('input[name="addr-style"]:checked').value;
  const net = document.querySelector('input[name="suggest-net"]:checked').value;
  const info = chainInfo(net, coinType, style);
  const tried = `path coin type ${coinType}, ${style === 'evm' ? 'EVM-style address (eth_secp256k1)' : 'standard address (secp256k1)'}`;
  const btns = [$('btn-keplr')];
  btns.forEach((b) => (b.disabled = true));
  show(out, el('p', { class: 'muted', text: `Asking ${name} to add ${info.chainName}. Approve it in the ${name} window.` }));
  logRaw('t1', `${name}.experimentalSuggestChain request`, info);
  try {
    const sres = await wallet.experimentalSuggestChain(info);
    logRaw('t1', `${name}.experimentalSuggestChain answer`, sres === undefined ? '(undefined)' : sres);
    if (typeof wallet.enable === 'function') {
      const eres = await wallet.enable(info.chainId);
      logRaw('t1', `${name}.enable answer`, eres === undefined ? '(undefined)' : eres);
    }
    const key = await wallet.getKey(info.chainId);
    logRaw('t1', `${name}.getKey answer`, {
      name: key?.name,
      algo: key?.algo,
      bech32Address: key?.bech32Address,
      pubKeyHex: key?.pubKey ? toHex(key.pubKey) : undefined,
      isNanoLedger: key?.isNanoLedger,
      isKeystone: key?.isKeystone,
    });
    const stored = await storedSetup(wallet, info.chainId);
    if (stored !== undefined) logRaw('t1', `${name} stored setup for ${info.chainId}`, stored === null ? '(none)' : { chainName: stored.chainName, bip44: stored.bip44, alternativeBIP44s: stored.alternativeBIP44s, features: stored.features, error: stored.error });
    let storedText;
    let stale = false;
    if (stored && !stored.error) {
      const sCoin = stored.bip44?.coinType;
      const sEvm = (stored.features || []).includes('eth-address-gen');
      storedText = `path coin type ${sCoin}, ${sEvm ? 'EVM-style' : 'standard'} address`;
      stale = sCoin !== coinType || sEvm !== (style === 'evm');
    } else if (stored && stored.error) {
      storedText = `could not read: ${stored.error}`;
    } else {
      storedText = 'this wallet cannot say';
    }
    const expected = $('t1-expected').value.trim();
    let match;
    if (expected) {
      match = isMeAddress(expected)
        ? expected === key.bech32Address
          ? el('strong', { class: 'good', text: 'MATCH: the wallet gives the same address ME Pass shows.' })
          : el('strong', { class: 'bad', text: 'NO MATCH: the wallet gives a different address.' })
        : el('span', { class: 'bad', text: 'The ME Pass address you typed is not a valid me1 address.' });
      logLine('t1', `tried ${tried}; compare with ME Pass address ${expected}: ${expected === key.bech32Address ? 'MATCH' : 'NO MATCH'}`);
    }
    show(
      out,
      stale ? el('p', { class: 'bad' }, el('strong', { text: 'Old setup in use. ' }), 'The wallet already had this chain id and kept its earlier setup, so this result is for the stored setup, not the one chosen here. Use another wallet or a new browser profile for this combination.') : null,
      kvList([
        ['Wallet', name],
        ['Combination asked for', tried],
        ['Setup the wallet stored', storedText],
        ['Chain id', info.chainId],
        ['Wallet name', key?.name],
        ['Address the wallet gives', key?.bech32Address, 'mono big'],
        ['Address you typed from ME Pass', expected || undefined, 'mono big'],
        [stale ? 'Compared with ME Pass (for the stored setup)' : 'Compared with ME Pass', match],
        ['Key algorithm (algo)', key?.algo],
        ['Public key (hex)', key?.pubKey ? toHex(key.pubKey) : undefined, 'mono small'],
        ['Hardware wallet', key?.isNanoLedger ? 'yes' : 'no'],
      ]),
      el('p', { class: 'hint', text: 'A wallet keeps the first setup it gets for a chain id and ignores later ones. "algo" shows the address style in use (ethsecp256k1 is EVM-style, secp256k1 is standard); it does not show the path.' }),
    );
  } catch (e) {
    logLine('t1', `${name} error: ${errText(e)}`);
    show(out, el('p', { class: 'bad', text: `${name} said: ${errText(e)}` }));
  } finally {
    btns.forEach((b) => (b.disabled = false));
  }
}

async function keyTypeTestnet() {
  const addr = $('kt-address').value.trim();
  const out = $('kt-result');
  if (!isMeAddress(addr)) {
    show(out, el('p', { class: 'bad', text: 'Type a valid me1 address first.' }));
    return;
  }
  show(out, el('p', { class: 'muted', text: 'Reading the testnet account...' }));
  try {
    const { status, json, text } = await restGet('testnet', `/cosmos/auth/v1beta1/accounts/${addr}`);
    logLine('keytype', `testnet accounts/${addr} -> HTTP ${status}: ${text.slice(0, 600)}`);
    if (status === 404 || (json && json.code === 5)) {
      show(out, el('p', { text: 'This address has no account on testnet. ME Pass addresses live on mainnet: use the mainnet link.' }));
      return;
    }
    const acct = json?.account || {};
    const pk = acct.pub_key || acct.base_account?.pub_key || null;
    show(
      out,
      kvList([
        ['Account type', acct['@type']],
        ['Key type', pk ? pk['@type'] : 'none yet (this account has never signed)', 'mono'],
        ['Means', pk ? describeKeyType(pk['@type']) : 'Cannot tell until it signs once.'],
      ]),
    );
  } catch (e) {
    show(out, el('p', { class: 'bad', text: `Could not read testnet: ${errText(e)}` }));
  }
}

function describeKeyType(t) {
  if (!t) return 'unknown';
  if (/ethsecp256k1/i.test(t)) return 'EVM-style address: in test 1 try EVM-style with path 118 (verified), and path 60 only as a fallback.';
  if (/secp256k1/i.test(t)) return 'Standard address: in test 1 try standard with path 118 (verified), and path 60 only as a fallback.';
  return 'Another key type: note it in the template.';
}

function keyTypeMainnet() {
  const addr = $('kt-address').value.trim();
  const out = $('kt-result');
  if (!isMeAddress(addr)) {
    show(out, el('p', { class: 'bad', text: 'Type a valid me1 address first.' }));
    return;
  }
  const url = `${NETWORKS.mainnet.rest}/cosmos/auth/v1beta1/accounts/${addr}`;
  logLine('keytype', `mainnet link shown: ${url}`);
  show(
    out,
    el('p', { text: 'Mainnet can only be opened as a separate page (plain HTTP, see the note at the bottom). Open this link and find the text after "@type" inside "pub_key":' }),
    el('p', {}, link(url)),
    el('ul', { class: 'plain' },
      el('li', { text: '/ethermint.crypto.v1.ethsecp256k1.PubKey means an EVM-style address: try EVM-style with path 118 (verified), and path 60 only as a fallback.' }),
      el('li', { text: '/cosmos.crypto.secp256k1.PubKey means a standard address: try standard with path 118 (verified), and path 60 only as a fallback.' }),
      el('li', { text: '"pub_key": null means the account has never signed: try all four combinations, EVM-style first.' }),
    ),
    el('p', { class: 'hint' }, 'Or open the account in the explorer: ', link(`${NETWORKS.mainnet.explorer}/accountDetails/${addr}`)),
  );
}

// ---------------------------------------------------------------- test 2: Meta Earth Wallet extension

function parseReply(reply) {
  if (typeof reply === 'string') {
    try {
      return JSON.parse(reply);
    } catch {
      return { raw: reply };
    }
  }
  return reply ?? {};
}

async function mwConnect() {
  const mw = state.detected?.meWallet;
  if (!mw) return;
  state.mwBusy = true;
  updateButtons();
  const out = $('mw-addresses');
  show(out, el('p', { class: 'muted', text: 'Waiting for the extension. Approve the connection in its window.' }));
  logRaw('t2', 'meWallet.connect request', '{}');
  try {
    const reply = await mw.connect('{}');
    logRaw('t2', 'meWallet.connect raw answer', reply === undefined ? '(undefined)' : reply);
    const r = parseReply(reply);
    if (r.status === 'error') {
      show(out, el('p', { class: 'bad', text: `The extension said: ${r.code || ''} ${r.message || ''}`.trim() }));
      return;
    }
    const list = (r.addressList || r.data?.addressList || []).map((a) => (typeof a === 'string' ? { address: a } : a || {}));
    if (!list.length) {
      show(out, el('p', { class: 'bad', text: 'The extension returned no address. See the raw answer in the log.' }));
      return;
    }
    const chosen = list.find((a) => a.isActive) || list[0];
    state.mwAddress = chosen.address || '';
    const radios = el('fieldset', { class: 'group' }, el('legend', { text: 'Pick the address to send from' }));
    for (const a of list) {
      const input = el('input', { type: 'radio', name: 'mw-addr', value: a.address || '' });
      if (a.address === state.mwAddress) input.checked = true;
      input.addEventListener('change', () => {
        state.mwAddress = input.value;
        logLine('t2', `chosen address ${state.mwAddress}`);
        updateButtons();
      });
      radios.append(el('label', { class: 'choice mono' }, input, ` ${a.address || '(no address field)'}${a.isActive ? '  (active)' : ''}`));
    }
    show(out, radios);
    logLine('t2', `chosen address ${state.mwAddress}`);
  } catch (e) {
    logLine('t2', `meWallet.connect threw: ${errText(e)}`);
    show(out, el('p', { class: 'bad', text: `The extension threw: ${errText(e)}` }));
  } finally {
    state.mwBusy = false;
    updateButtons();
  }
}

async function mwAllowances() {
  const addr = state.mwAddress;
  const out = $('mw-allowances');
  if (!isMeAddress(addr)) return;
  show(out, el('p', { class: 'muted', text: 'Reading testnet fee allowances...' }));
  try {
    const { status, json, text } = await restGet('testnet', `/cosmos/feegrant/v1beta1/allowances/${addr}`);
    logLine('t2', `testnet feegrant allowances for ${addr} -> HTTP ${status}: ${text.slice(0, 1500)}`);
    const list = json?.allowances || [];
    if (!list.length) {
      show(out, el('p', { text: 'No fee allowance to this address on testnet. Someone with a funded testnet key must grant one first (see the README).' }));
      return;
    }
    show(out, ...list.map((g) => kvList([
      ['Granter', g.granter, 'mono'],
      ['Grantee', g.grantee, 'mono'],
      ['Allowance', safeStringify(g.allowance), 'mono small'],
    ])));
  } catch (e) {
    show(out, el('p', { class: 'bad', text: `Could not read testnet: ${errText(e)}` }));
  }
}

async function mwSend() {
  const mw = state.detected?.meWallet;
  const cfg = state.cfg;
  if (!mw || !cfg.canSend || !state.mwAddress || state.mwBusy) return;
  const out = $('mw-result');

  let extra = {};
  const extraRaw = $('mw-extra').value.trim();
  if (extraRaw) {
    try {
      extra = JSON.parse(extraRaw);
      if (!extra || typeof extra !== 'object' || Array.isArray(extra)) throw new Error('not a JSON object');
    } catch (e) {
      show(out, el('p', { class: 'bad', text: `Extra fields are not a JSON object: ${e.message}` }));
      return;
    }
  }
  // Core fields always win over extras. Zero funds: the field is left out.
  const request = {
    ...extra,
    transactionType: 'ContractExecution',
    initiatingAddress: state.mwAddress,
    contractAddress: cfg.contract,
    msg: JSON.stringify(cfg.msg),
  };
  delete request.funds;
  const requestText = JSON.stringify(request);

  state.mwBusy = true;
  updateButtons();
  const started = Date.now();
  show(out, el('p', { class: 'muted', text: 'Waiting for the extension. Check its window, note what it shows (network, fee, any fee payer line), then approve or reject.' }));
  logRaw('t2', 'meWallet.requestTransaction request (exact string sent)', requestText);
  const unlock = setTimeout(() => {
    logLine('t2', `no answer from the extension after ${cfg.timeoutS} s (still listening)`);
    show(out, el('p', { class: 'bad', text: `No answer after ${cfg.timeoutS} s. The page keeps listening. If the extension shows nothing pending, you may press Send again.` }));
    state.mwBusy = false;
    updateButtons();
  }, cfg.timeoutS * 1000);
  try {
    const reply = await mw.requestTransaction(requestText);
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    logRaw('t2', `meWallet.requestTransaction raw answer after ${secs} s`, reply === undefined ? '(undefined)' : reply);
    const r = parseReply(reply);
    const hash = r.txHash || r.data?.txHash || r.hash || '';
    if (r.status === 'error' || !hash) {
      show(out, kvList([
        ['Result', r.status === 'error' ? 'error' : 'no txHash in the answer'],
        ['Code', r.code],
        ['Message', r.message],
        ['Seconds', secs],
      ]));
      return;
    }
    show(out, kvList([
      ['Result', 'the extension returned a transaction hash'],
      ['txHash', hash, 'mono'],
      ['Seconds', secs],
    ]));
    startTracking(hash, cfg.network, 'extension');
  } catch (e) {
    logLine('t2', `meWallet.requestTransaction threw: ${errText(e)}`);
    show(out, el('p', { class: 'bad', text: `The extension threw: ${errText(e)}` }));
  } finally {
    clearTimeout(unlock);
    state.mwBusy = false;
    updateButtons();
  }
}

// ---------------------------------------------------------------- tests 3 and 4: ME Pass bridge

function installMeConnect() {
  const prior = typeof window.MeConnect === 'function' ? window.MeConnect : null;
  window.MeConnect = function MeConnect(message) {
    try {
      onMeConnect(message);
    } catch (e) {
      logLine('mepass', `MeConnect handler error: ${errText(e)}`);
    }
    if (prior) {
      try {
        prior.call(this, message);
      } catch {
        /* the earlier handler is not ours */
      }
    }
    return true;
  };
  logLine('mepass', `window.MeConnect installed${prior ? ' (wrapping an existing one)' : ''}`);
}

function callBridge(method, extraParams, resultNode) {
  const d = renderDetect('before call');
  if (!d.channel) {
    show(resultNode, el('p', { class: 'bad', text: 'No ME Pass container channel. Open this page inside ME Pass.' }));
    return;
  }
  const methodId = `/tab-hand-test${stamp()}`;
  const params = { method, methodId, ...extraParams };
  const payload = JSON.stringify({ method, params });
  const entry = { method, methodId, startedAt: Date.now(), timedOut: false, done: false, resultNode };
  state.pending.set(methodId, entry);
  logRaw('mepass', `${method} sent through ${d.channel.name} (exact string)`, payload);
  show(resultNode, el('p', { class: 'muted', text: `Sent ${method}. Waiting up to ${state.cfg.timeoutS} s for ME Pass to answer.` }));
  try {
    const ret = d.channel.fn === 'callHandler' ? d.channel.obj.callHandler('jsToApp', payload) : d.channel.obj.postMessage(payload);
    if (ret && typeof ret.then === 'function') {
      ret.then(
        (v) => logRaw('mepass', `${method} return value of callHandler`, v === undefined ? '(undefined)' : v),
        (e) => logLine('mepass', `${method} callHandler rejected: ${errText(e)}`),
      );
    } else if (ret !== undefined) {
      logRaw('mepass', `${method} return value of ${d.channel.fn}`, ret);
    }
  } catch (e) {
    entry.done = true;
    logLine('mepass', `${method} send threw: ${errText(e)}`);
    show(resultNode, el('p', { class: 'bad', text: `Sending failed: ${errText(e)}` }));
    updateButtons();
    return;
  }
  entry.timer = setTimeout(() => {
    if (entry.done) return;
    entry.timedOut = true;
    logLine('mepass', `${method} ${methodId}: no callback after ${state.cfg.timeoutS} s (still listening for a late one)`);
    const retry = method === 'sendAuthSign' ? ' To try again, reload the page first, so one tap is one request.' : '';
    show(resultNode, el('p', { class: 'bad' }, el('strong', { text: 'No callback. ' }), `ME Pass did not answer ${method} within ${state.cfg.timeoutS} s. The page keeps listening; a late answer will still show here.${retry}`));
    renderPending();
    updateButtons();
  }, state.cfg.timeoutS * 1000);
  renderPending();
  updateButtons();
}

function renderPending() {
  const box = $('mp-pending');
  const open = [...state.pending.values()].filter((p) => !p.done);
  if (!open.length) {
    box.hidden = true;
    return;
  }
  show(box, el('p', { class: 'hint', text: 'Waiting for answers:' }), el('ul', { class: 'plain mono small' },
    ...open.map((p) => el('li', { text: `${p.method} ${p.methodId} ${p.timedOut ? '(timed out, still listening)' : `(${Math.round((Date.now() - p.startedAt) / 1000)} s)`}` }))));
}

function onMeConnect(message) {
  const raw = message === undefined ? '(undefined)' : message;
  let parsed = message;
  if (typeof message === 'string') {
    try {
      parsed = JSON.parse(message);
    } catch {
      parsed = null;
    }
  }
  const method = parsed && typeof parsed === 'object' ? parsed.method : undefined;
  let params = parsed && typeof parsed === 'object' ? parsed.params ?? parsed : undefined;
  if (typeof params === 'string') {
    try {
      params = JSON.parse(params);
    } catch {
      params = { raw: params };
    }
  }
  const flat = params && typeof params === 'object' ? { ...(params.data && typeof params.data === 'object' ? params.data : {}), ...params } : {};
  const methodId = flat.methodId;

  if (parsed && parsed.type === 'MeShare' && !method) {
    logRaw('mepass', 'MeConnect called by ME Pass with a share trigger (no action on this page)', raw);
    return;
  }

  let entry = methodId ? state.pending.get(methodId) : undefined;
  let note = '';
  if (!entry && method) {
    const open = [...state.pending.values()].filter((p) => p.method === method && !p.done);
    if (open.length === 1) {
      entry = open[0];
      note = methodId ? ` (methodId ${methodId} did not match; matched by method)` : ' (no methodId in the callback; matched by method)';
    }
  }
  const late = entry?.timedOut ? ` LATE, ${Math.round((Date.now() - entry.startedAt) / 1000)} s after the call` : '';
  logRaw('mepass', `MeConnect callback${method ? ` for ${method}` : ''}${late}${note}${entry ? '' : ' (no matching call)'}`, raw);
  if (!entry) return;

  entry.done = true;
  clearTimeout(entry.timer);
  const secs = ((Date.now() - entry.startedAt) / 1000).toFixed(1);
  if (entry.method === 'getUserInfo') renderUserInfo(entry, flat, secs, late);
  else if (entry.method === 'sendAuthSign') renderAuthSign(entry, flat, secs, late);
  renderPending();
  updateButtons();
}

function renderUserInfo(entry, p, secs, late) {
  const token = typeof p.token === 'string' ? `present, ${p.token.length} characters (masked)` : p.token === undefined ? 'not present' : 'present';
  show(
    entry.resultNode,
    kvList([
      ['Answer', late ? `arrived late (${secs} s)` : `in ${secs} s`],
      ['result', p.result === undefined ? undefined : String(p.result)],
      ['address', p.address, 'mono big'],
      ['authStatus', p.authStatus],
      ['nation', p.nation],
      ['authNation', p.authNation],
      ['level', p.level],
      ['way', p.way],
      ['langH5', p.langH5],
      ['token', token],
      ['code', p.code],
      ['message', p.message],
    ]),
    isMeAddress(p.address || '') ? el('p', { class: 'hint' }, 'Mainnet account: ', link(`${NETWORKS.mainnet.explorer}/accountDetails/${p.address}`)) : null,
  );
}

async function renderAuthSign(entry, p, secs, late) {
  const txnData = p.txnData;
  const analysis = await analyseTxnData(txnData);
  show(
    entry.resultNode,
    kvList([
      ['Answer', late ? `arrived late (${secs} s)` : `in ${secs} s`],
      ['authSignResult', p.authSignResult],
      ['result', p.result === undefined ? undefined : String(p.result)],
      ['code', p.code],
      ['message', p.message],
      ['txnData (verbatim)', txnData === undefined ? 'not present' : typeof txnData === 'string' ? txnData : safeStringify(txnData), 'mono small'],
      ['txnData looks like', analysis.kind],
    ]),
    analysis.note ? el('p', { class: 'hint', text: analysis.note }) : null,
  );
  logLine('mepass', `txnData analysis: ${analysis.kind}${analysis.candidate ? `; candidate hash ${analysis.candidate}` : ''}`);
  if (analysis.autoHash) startTracking(analysis.autoHash, state.cfg.network, 'ME Pass');
  else if (analysis.candidate) {
    $('tx-hash').value = analysis.candidate;
    logLine('track', `candidate hash put in the Track box (not polled automatically): ${analysis.candidate}`);
  }
}

const HASH_FIELDS = ['txhash', 'txHash', 'hash', 'transactionHash', 'txnHash', 'tx_hash'];

async function analyseTxnData(t) {
  if (t === undefined || t === null || t === '') return { kind: 'empty or missing' };
  if (typeof t === 'object') {
    const h = HASH_FIELDS.map((k) => t[k]).find((v) => typeof v === 'string' && /^(0x)?[0-9a-fA-F]{64}$/.test(v));
    return { kind: `an object with keys: ${Object.keys(t).join(', ')}`, candidate: h ? h.replace(/^0x/, '').toUpperCase() : '', note: h ? 'A hash-like field was put in the Track box. Press Track to check it.' : '' };
  }
  const s = String(t).trim();
  if (/^[0-9a-fA-F]{64}$/.test(s)) return { kind: 'a 64-character hex string (a transaction hash)', autoHash: s.toUpperCase() };
  if (/^0x[0-9a-fA-F]{64}$/.test(s)) return { kind: 'a 0x-prefixed 64-character hex string', candidate: s.slice(2).toUpperCase(), note: 'Put in the Track box without 0x. Press Track to check it.' };
  try {
    const obj = JSON.parse(s);
    if (obj && typeof obj === 'object') {
      const inner = await analyseTxnData(obj);
      return { ...inner, kind: `a JSON string; ${inner.kind}` };
    }
  } catch {
    /* not JSON */
  }
  let bytes = null;
  let form = '';
  if (/^[0-9a-fA-F]+$/.test(s) && s.length % 2 === 0) {
    bytes = new Uint8Array(s.match(/../g).map((h) => parseInt(h, 16)));
    form = `hex, ${bytes.length} bytes`;
  } else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(s) && s.length >= 16) {
    try {
      const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
      bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      form = `base64, ${bytes.length} bytes`;
    } catch {
      bytes = null;
    }
  }
  if (bytes && bytes.length > 32) {
    const h = (await sha256Hex(bytes)).toUpperCase();
    return {
      kind: `${form}; if these are the signed transaction bytes, their hash is ${h}`,
      candidate: h,
      note: 'That hash was put in the Track box. If Track finds it, txnData is the raw signed transaction.',
    };
  }
  return { kind: `text of ${s.length} characters that is not a hash, JSON or transaction bytes` };
}

// ---------------------------------------------------------------- REST and tx tracking

async function restGet(net, path) {
  const n = NETWORKS[net];
  if (!n.restReadable) throw new Error(`${n.label} REST cannot be read from a web page`);
  const r = await fetchWithTimeout(`${n.rest}${path}`, 15000);
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: r.status, json, text };
}

function startTracking(hash, net, source) {
  const clean = String(hash).trim().replace(/^0x/i, '').toUpperCase();
  $('tx-hash').value = clean;
  const radio = document.querySelector(`input[name="track-net"][value="${net}"]`);
  if (radio) radio.checked = true;
  logLine('track', `tracking ${clean} on ${net}${source ? ` (from ${source})` : ''}`);
  track(clean, net);
  $('track').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function mainnetLinks(hash) {
  const n = NETWORKS.mainnet;
  const rest = `${n.rest}/cosmos/tx/v1beta1/txs/${hash}`;
  return [
    el('p', { text: 'Mainnet cannot be read from this page: its REST is plain HTTP on a bare IP (a secure page may not load it) and it sends no CORS header (no page may read it). Use these links instead:' }),
    el('ul', { class: 'plain' },
      el('li', {}, 'Explorer: ', link(`${n.explorer}/transactions/${hash}`)),
      el('li', {}, 'Raw REST, on a computer: ', link(rest)),
    ),
    el('p', { class: 'hint', text: 'In the raw REST page, copy tx_response.code, gas_used, and tx.auth_info.fee (amount, gas_limit, payer, granter) into the template.' }),
  ];
}

async function track(hash, net) {
  const out = $('tx-result');
  if (state.poll) state.poll.cancelled = true;
  if (!/^[0-9A-F]{64}$/.test(hash)) {
    show(out, el('p', { class: 'bad', text: 'A transaction hash is 64 hex characters.' }));
    return;
  }
  const n = NETWORKS[net];
  const explorer = el('p', { class: 'hint' }, 'Explorer: ', link(`${n.explorer}/transactions/${hash}`));
  if (!n.restReadable) {
    show(out, ...mainnetLinks(hash));
    logLine('track', `${hash} on mainnet: links shown (not readable from a page)`);
    return;
  }
  const poll = { cancelled: false };
  state.poll = poll;
  for (let i = 1; i <= POLL_TRIES && !poll.cancelled; i++) {
    show(out, el('p', { class: 'muted', text: `Looking for ${hash} on ${n.label}: try ${i} of ${POLL_TRIES}...` }), explorer);
    try {
      // While waiting, ask the hash search, which answers 200 with an empty list; the direct path answers 404
      // until the tx is indexed, and the browser prints every 404 as a console error.
      let seen = false;
      try {
        const search = await restGet(net, `/cosmos/tx/v1beta1/txs?events=tx.hash%3D%27${hash}%27`);
        seen = search.status === 200 ? Number(search.json?.total || search.json?.tx_responses?.length || 0) > 0 : true;
        if (search.status !== 200) logLine('track', `HTTP ${search.status} from the hash search, reading the tx directly: ${search.text.slice(0, 300)}`);
      } catch (e) {
        seen = true; // the search is down: read the tx directly instead
        logLine('track', `hash search failed, reading the tx directly: ${errText(e)}`);
      }
      if (poll.cancelled) return;
      if (seen) {
        const { status, json, text } = await restGet(net, `/cosmos/tx/v1beta1/txs/${hash}`);
        if (poll.cancelled) return;
        if (status === 200 && json?.tx_response) {
          renderTx(out, json, hash, net, explorer);
          return;
        }
        const notYet = status === 404 || (json && (json.code === 5 || /not found/i.test(json.message || '')));
        if (!notYet) logLine('track', `HTTP ${status} from /cosmos/tx/v1beta1/txs/${hash}: ${text.slice(0, 300)}`);
      }
    } catch (e) {
      if (poll.cancelled) return;
      logLine('track', `error while looking for ${hash}: ${errText(e)}`);
    }
    await new Promise((r) => setTimeout(r, POLL_EVERY_MS));
  }
  if (poll.cancelled) return;
  logLine('track', `${hash} not found on ${net} after ${POLL_TRIES} tries`);
  const other = net === 'testnet' ? 'mainnet' : 'testnet';
  show(
    out,
    el('p', { class: 'bad', text: `Not found on ${n.label} after ${Math.round((POLL_TRIES * POLL_EVERY_MS) / 1000)} s.` }),
    el('p', { text: `The wallet may have sent it to ${NETWORKS[other].label}. Check there:` }),
    ...(other === 'mainnet' ? mainnetLinks(hash) : [el('p', {}, link(`${NETWORKS.testnet.explorer}/transactions/${hash}`))]),
  );
}

function renderTx(out, json, hash, net, explorer) {
  const r = json.tx_response;
  const tx = json.tx || r.tx || {};
  const fee = tx.auth_info?.fee || {};
  const signers = (tx.auth_info?.signer_infos || []).map((s) => s.public_key?.['@type'] || '(none)');
  const msgs = (tx.body?.messages || []).map((m) => m['@type']);
  const firstMsg = tx.body?.messages?.[0] || {};
  const sender = firstMsg.sender || firstMsg.from_address || '';
  const amount = (fee.amount || []).map((c) => `${c.amount} ${c.denom}`).join(' + ') || '0';
  const whoPaid = fee.granter ? `the granter ${fee.granter} (fee grant)` : fee.payer ? `the payer ${fee.payer}` : `the signer${sender ? ` ${sender}` : ''} (no payer or granter set)`;
  const ok = String(r.code) === '0';
  logLine('track', `found ${hash} on ${net}: height=${r.height} code=${r.code} codespace=${r.codespace || ''} gas_used=${r.gas_used} gas_wanted=${r.gas_wanted} timestamp=${r.timestamp}`);
  logRaw('track', `${hash} auth_info.fee (verbatim)`, fee);
  logRaw('track', `${hash} signer key types`, signers);
  if (!ok) logLine('track', `${hash} raw_log: ${r.raw_log}`);
  show(
    out,
    el('p', { class: ok ? 'good' : 'bad' }, el('strong', { text: ok ? 'Included and succeeded (code 0).' : `Included but failed (code ${r.code}).` })),
    kvList([
      ['Network', NETWORKS[net].label],
      ['Hash', hash, 'mono small'],
      ['Height', r.height],
      ['Time', r.timestamp],
      ['Code', `${r.code}${r.codespace ? ` (${r.codespace})` : ''}`],
      ['Error', ok ? undefined : r.raw_log, 'mono small'],
      ['Gas used / wanted', `${r.gas_used} / ${r.gas_wanted}`],
      ['Fee', amount],
      ['Fee payer field', fee.payer || '(empty)', 'mono'],
      ['Fee granter field', fee.granter || '(empty)', 'mono'],
      ['So the fee was paid by', whoPaid],
      ['Sender', sender || undefined, 'mono'],
      ['Messages', msgs.join(', ')],
      ['Signer key type', signers.join(', ')],
      ['Memo', tx.body?.memo || '(empty)'],
    ]),
    explorer,
  );
}

// ---------------------------------------------------------------- copy

async function copyLog() {
  const box = $('log-box');
  const text = box.value;
  const note = $('copy-note');
  try {
    await navigator.clipboard.writeText(text);
    note.textContent = 'Copied.';
    return;
  } catch {
    /* fall back below */
  }
  box.focus();
  box.select();
  box.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  note.textContent = ok ? 'Copied.' : 'Could not copy by itself here. The log is selected: long-press it and choose Copy.';
}

// ---------------------------------------------------------------- start

function renderConfig(cfg) {
  $('cfg-network').textContent = `${NETWORKS[cfg.network].label} (${NETWORKS[cfg.network].chainId})`;
  $('cfg-contract').textContent = cfg.contract || 'not set';
  $('cfg-msg').textContent = JSON.stringify(cfg.msg, null, 2);
  $('cfg-timeout').textContent = `${cfg.timeoutS} s`;
  $('mw-contract').textContent = cfg.contract || '(no contract set)';
  $('mp-contract').textContent = cfg.contract || '(no contract set)';
  if (cfg.problems.length) {
    $('cfg-problems').hidden = false;
    $('cfg-problems').textContent = cfg.problems.join(' ');
  }
  const net = document.querySelector(`input[name="track-net"][value="${cfg.network}"]`);
  if (net) net.checked = true;
}

async function main() {
  window.__handTestsStarted = true;
  window.addEventListener('error', (ev) => logLine('page', `script error: ${ev.message} at ${ev.filename || '?'}:${ev.lineno || '?'}`));
  window.addEventListener('unhandledrejection', (ev) => logLine('page', `unhandled rejection: ${errText(ev.reason)}`));
  const cfg = readConfig();
  state.cfg = cfg;
  try {
    const saved = JSON.parse(localStorage.getItem(LOG_KEY) || '[]');
    if (Array.isArray(saved) && saved.length) logEntries.push(...saved, `${new Date().toISOString()} [page] ---- page reloaded; lines above are from before ----`);
  } catch {
    /* storage may be off */
  }
  renderConfig(cfg);
  logLine('page', `loaded ${location.href}`);
  if (cfg.problems.length) logLine('page', cfg.problems.join(' '));

  if (cfg.fake) {
    const fake = await import('./fake-bridge.js');
    fake.install(cfg.fake, { timeoutS: cfg.timeoutS, meAddressFromBytes });
    const banner = $('fake-banner');
    banner.hidden = false;
    banner.textContent = `FAKE BRIDGE (${cfg.fake}): a simulated ME Pass container. Nothing is signed. For page testing only.`;
    logLine('page', `fake bridge installed: ${cfg.fake}`);
  }

  installMeConnect();
  renderDetect('on load');
  window.addEventListener('flutterInAppWebViewPlatformReady', () => renderDetect('flutter platform ready'));
  window.addEventListener('load', () => {
    renderDetect('after load');
    setTimeout(() => renderDetect('1.5 s after load'), 1500);
  });

  for (const id of ['t1-expected', 'kt-address', 'mp-feepayer']) guardField($(id));
  guardField($('mw-extra'));
  guardField($('tx-hash'), { allowHex: true });

  // Jump links scroll without touching the fragment, which may hold the settings.
  for (const a of document.querySelectorAll('.jump a')) {
    a.addEventListener('click', (ev) => {
      ev.preventDefault();
      document.querySelector(a.getAttribute('href'))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }

  $('btn-redetect').addEventListener('click', () => renderDetect('check again'));
  $('btn-keplr').addEventListener('click', () => suggestAndShow());
  $('btn-kt-testnet').addEventListener('click', keyTypeTestnet);
  $('btn-kt-mainnet').addEventListener('click', keyTypeMainnet);
  $('btn-mw-connect').addEventListener('click', mwConnect);
  $('btn-mw-allowances').addEventListener('click', mwAllowances);
  $('btn-mw-send').addEventListener('click', mwSend);
  $('btn-mp-user').addEventListener('click', () => callBridge('getUserInfo', {}, $('mp-user-result')));
  $('btn-mp-sign').addEventListener('click', () => {
    const feePayer = $('mp-feepayer').value.trim();
    if (feePayer && !isMeAddress(feePayer)) {
      show($('mp-sign-result'), el('p', { class: 'bad', text: 'feePayer must be a valid me1 address, or empty.' }));
      return;
    }
    const params = { type: 'MsgExecuteContract', contract: state.cfg.contract, msg: state.cfg.msg, funds: [] };
    if (feePayer) params.feePayer = feePayer;
    callBridge('sendAuthSign', params, $('mp-sign-result'));
  });
  $('btn-track').addEventListener('click', () => {
    const net = document.querySelector('input[name="track-net"]:checked')?.value || state.cfg.network;
    track($('tx-hash').value.trim().replace(/^0x/i, '').toUpperCase(), net);
  });
  $('btn-copy').addEventListener('click', copyLog);
  $('btn-select').addEventListener('click', () => {
    const box = $('log-box');
    box.focus();
    box.select();
    box.setSelectionRange(0, box.value.length);
  });
  $('btn-clear').addEventListener('click', () => {
    logEntries.length = 0;
    logLine('page', 'log cleared');
  });
  setInterval(renderPending, 1000);
}

main().catch((e) => {
  logLine('page', `start failed: ${errText(e)}`);
});
