const ADJECTIVES = [
  'Ágil', 'Azul', 'Solar', 'Coral', 'Verde', 'Violeta', 'Índigo', 'Ámbar', 'Polar', 'Veloz'
];

const NOUNS = [
  'Zorro', 'Lince', 'Colibrí', 'Búho', 'Jaguar', 'Nutria', 'Cóndor', 'Delfín', 'Puma', 'Halcón'
];

export const USER_COLORS = [
  '#2563eb', // Azul
  '#dc2626', // Rojo
  '#16a34a', // Verde
  '#9333ea', // Púrpura
  '#ea580c', // Naranja
  '#0891b2', // Cian
  '#db2777', // Rosa
  '#4f46e5'  // Índigo
];

export const STROKE_PALETTE = [
  '#1e293b', // Pizarra oscuro
  '#ef4444', // Rojo
  '#f97316', // Naranja
  '#eab308', // Amarillo
  '#22c55e', // Verde
  '#06b6d4', // Cian
  '#3b82f6', // Azul
  '#8b5cf6', // Violeta
  '#ec4899'  // Rosa
];

export function generateClientId() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `c_${hex}`;
}

export function loadOrCreateIdentity() {
  const STORAGE_KEY = 'pizarra_identity_v1';
  try {
    const saved = sessionStorage.getItem(STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed && parsed.clientId && parsed.name && parsed.color) {
        return parsed;
      }
    }
  } catch {
    // Ignore storage errors
  }

  const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
  const noun = NOUNS[Math.floor(Math.random() * NOUNS.length)];
  const color = USER_COLORS[Math.floor(Math.random() * USER_COLORS.length)];
  const identity = {
    clientId: generateClientId(),
    name: `${noun} ${adj}`,
    color
  };

  saveIdentity(identity);
  return identity;
}

export function saveIdentity(identity) {
  try {
    sessionStorage.setItem('pizarra_identity_v1', JSON.stringify(identity));
  } catch {
    // Ignore storage errors
  }
}

/**
 * Leading + trailing throttle so high-frequency pointer events stay smooth
 * and never drop the final state.
 */
export function throttle(fn, waitMs) {
  let lastCall = 0;
  let timer = null;
  let lastArgs = null;

  return function throttled(...args) {
    const now = Date.now();
    const remaining = waitMs - (now - lastCall);
    lastArgs = args;

    if (remaining <= 0) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      lastCall = now;
      fn(...lastArgs);
      lastArgs = null;
    } else if (!timer) {
      timer = setTimeout(() => {
        lastCall = Date.now();
        timer = null;
        if (lastArgs) {
          fn(...lastArgs);
          lastArgs = null;
        }
      }, remaining);
    }
  };
}
