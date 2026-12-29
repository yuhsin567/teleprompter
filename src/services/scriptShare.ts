export interface SharedScriptPayload {
  title: string;
  content: string;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(b64: string): Uint8Array {
  const padded = b64.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deflateBytes(input: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const cs = new CompressionStream('deflate-raw');
    const readPromise = new Response(cs.readable).arrayBuffer();
    const writer = cs.writable.getWriter();
    const writePromise = writer.write(new Uint8Array(input)).then(() => writer.close());
    const [, buf] = await Promise.all([writePromise, readPromise]);
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

async function inflateBytes(input: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  try {
    const ds = new DecompressionStream('deflate-raw');
    const readPromise = new Response(ds.readable).arrayBuffer();
    const writer = ds.writable.getWriter();
    const writePromise = writer.write(new Uint8Array(input)).then(() => writer.close());
    const [, buf] = await Promise.all([writePromise, readPromise]);
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

/**
 * Encode a script into a compact URL hash (#import=...) for QR code / AirDrop / link transfer.
 */
export async function buildScriptShareUrl(payload: SharedScriptPayload): Promise<string> {
  const json = JSON.stringify({ t: payload.title, c: payload.content });
  const rawBytes = new TextEncoder().encode(json);
  const compressed = await deflateBytes(rawBytes);

  const token =
    compressed && compressed.length < rawBytes.length
      ? `z.${bytesToBase64Url(compressed)}`
      : `p.${bytesToBase64Url(rawBytes)}`;

  if (typeof window === 'undefined') {
    return `#import=${token}`;
  }
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = `import=${token}`;
  return url.toString();
}

/**
 * Decode a `#import=...` URL hash into a script payload, or return null if absent/invalid.
 */
export async function parseScriptFromHash(hash: string): Promise<SharedScriptPayload | null> {
  const cleaned = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!cleaned.startsWith('import=')) return null;

  const token = cleaned.slice('import='.length).trim();
  if (!token) return null;

  try {
    let bytes: Uint8Array | null = null;
    if (token.startsWith('z.')) {
      bytes = await inflateBytes(base64UrlToBytes(token.slice(2)));
    } else if (token.startsWith('p.')) {
      bytes = base64UrlToBytes(token.slice(2));
    }
    if (!bytes) return null;

    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
      t?: unknown;
      c?: unknown;
    };
    if (typeof parsed.c !== 'string') return null;

    return {
      title: typeof parsed.t === 'string' && parsed.t.trim() ? parsed.t.trim() : '匯入的講稿',
      content: parsed.c,
    };
  } catch {
    return null;
  }
}
