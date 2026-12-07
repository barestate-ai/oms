/** Validate one operator-supplied chain RPC endpoint before it reaches command environments or diagnosis tools. */
export function validateChainRpcUrl(value: string): string {
  const trimmed = value.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('Chain RPC URL must be a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Chain RPC URL must use http or https');
  if (url.username || url.password) throw new Error('Chain RPC URL must not contain credentials');
  return trimmed;
}
