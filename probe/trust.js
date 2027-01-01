// The browser takes no script address made from text, except the decoder workers that are files of this folder.
const vendor = new URL("vendor/", import.meta.url).href;
export const allowedWorker = (address) => {
  const full = new URL(address, import.meta.url).href;
  return full.startsWith(vendor) && /^mediabunny(-[a-z0-9-]+)?\.worker\.js$/.test(full.slice(vendor.length));
};
globalThis.trustedTypes?.createPolicy("default", { createScriptURL: (address) => (allowedWorker(address) ? address : null) });
