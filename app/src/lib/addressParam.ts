/**
 * R111-N: a hand-off carried in the address (Add many's ?media=, Create's
 * ?mediaItemId= and ?shared=) is taken once. On Back, Next can restore a page
 * as it was rendered with the parameter, without asking the server again, so
 * a page takes it only while the live address still names it, and drops it
 * once taken.
 */

/** Does the browser's address name this parameter now? */
export function addressHas(name: string): boolean {
  try {
    return new URL(window.location.href).searchParams.has(name);
  } catch {
    return false;
  }
}

/**
 * Removes the parameter from the address, keeping the rest and the hash. The
 * state is null on purpose: Next's patched replaceState passes a state that
 * carries its own flag straight through without updating its router, which
 * then keeps (and can write back) the old address.
 */
export function dropAddressParam(name: string): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has(name)) return;
  url.searchParams.delete(name);
  window.history.replaceState(null, "", url.pathname + url.search + url.hash);
}
