import { randomBytes } from 'node:crypto';

// An SSO login may give two organizations the same user identity. A slot
// identifies a saved sign-in, not the organization, and is never sent to TRAE.
export function enterpriseSlot() {
  const slot = randomBytes(16).toString('hex');
  const account = `Enterprise-${slot.slice(0, 8)}`;
  return { loginKind: 'enterprise', slot, account, email: account };
}

export function personalAccount(name) {
  return { loginKind: 'personal', account: name, email: name };
}

function slotOf(auth) {
  const m = auth?.metadata;
  return m?.loginKind === 'enterprise' && typeof m.slot === 'string' && /^[0-9a-f]{32}$/.test(m.slot) ? m.slot : null;
}

// Magpie treats undefined as permission to match by display name. Allow
// that only for two personal accounts or two untouched legacy entries.
export function sameAccount(a, b) {
  const kind = a?.metadata?.loginKind;
  if (kind !== b?.metadata?.loginKind) return false;
  if (kind === 'personal' || kind === undefined) return undefined;
  const slot = slotOf(a);
  return slot !== null && slot === slotOf(b);
}

// Use a stable per-slot namespace even when two credential snapshots are
// byte-for-byte identical. Existing sign-ins retain their old directory.
export function accountScope(auth) {
  const slot = slotOf(auth);
  return slot ? `enterprise:${slot}` : auth.key;
}
