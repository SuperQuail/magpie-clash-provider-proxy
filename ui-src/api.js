export function getSessionToken() {
  return document.querySelector('meta[name="session"]')?.content || '';
}

export async function api(path, data) {
  const token = getSessionToken();
  const headers = data === undefined
    ? { 'x-magpie-clash-token': token }
    : { 'content-type': 'text/plain;charset=UTF-8' };
  const response = await fetch(path, {
    method: data === undefined ? 'GET' : 'POST',
    credentials: 'include',
    headers,
    body: data === undefined ? undefined : JSON.stringify({ ...data, session: token })
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '操作失败。');
  return result;
}

export function providerInitials(name) {
  const clean = String(name || '?').trim();
  if (!clean) return '?';
  const words = clean.split(/[\s._-]+/).filter(Boolean);
  if (words.length >= 2 && /^[A-Za-z0-9]/.test(words[0]) && /^[A-Za-z0-9]/.test(words[1])) {
    return (words[0][0] + words[1][0]).toUpperCase();
  }
  const chars = Array.from(clean);
  if (/^[A-Za-z0-9]+$/.test(chars[0])) {
    return chars.slice(0, 2).join('').toUpperCase();
  }
  return chars[0];
}

export function targetLabel(target) {
  if (!target) return '';
  return target.kind === 'direct' ? '直连（DIRECT）' : target.name;
}

export function kindLabel(kind) {
  if (kind === 'direct') return '直连';
  if (kind === 'group') return '代理组';
  return '节点';
}

export function serializeTarget(target) {
  return target ? JSON.stringify(target) : '';
}

export function parseTarget(serialized) {
  if (!serialized) return null;
  try {
    return JSON.parse(serialized);
  } catch {
    return null;
  }
}

export function providerState(provider) {
  const saved = provider.route;
  if (!saved) return 'unconnected';
  if (!saved.bound || saved.paused) return 'attention';
  return 'connected';
}

export function matchesTokens(haystack, query) {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return true;
  const source = haystack.toLowerCase();
  return trimmed.split(/\s+/).every((part) => source.includes(part));
}

export function getHighlightSegments(text, query) {
  const trimmed = query.trim();
  if (!trimmed) return [{ text, match: false }];

  const tokens = trimmed
    .split(/\s+/)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const lower = text.toLowerCase();
  const segments = [];
  let cursor = 0;

  while (cursor < text.length) {
    let bestPos = -1;
    let bestLen = 0;
    for (const part of tokens) {
      const idx = lower.indexOf(part.toLowerCase(), cursor);
      if (idx !== -1 && (bestPos === -1 || idx < bestPos)) {
        bestPos = idx;
        bestLen = part.length;
      }
    }
    if (bestPos === -1) {
      segments.push({ text: text.slice(cursor), match: false });
      break;
    }
    if (bestPos > cursor) {
      segments.push({ text: text.slice(cursor, bestPos), match: false });
    }
    segments.push({ text: text.slice(bestPos, bestPos + bestLen), match: true });
    cursor = bestPos + bestLen;
  }

  return segments;
}

export function orderTargets(targets = []) {
  const direct = [];
  const groups = [];
  const nodes = [];
  for (const target of targets) {
    if (target.kind === 'direct') direct.push(target);
    else if (target.kind === 'group') groups.push(target);
    else nodes.push(target);
  }
  return [...direct, ...groups, ...nodes];
}
