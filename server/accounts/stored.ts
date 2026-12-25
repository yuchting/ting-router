/** The forms in which values about accounts are stored. Shared with the checks of a database. */

export function isClientId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][\w.:/-]{0,255}$/.test(value);
}

export function isVendorId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(value);
}

const CALLBACK_PATH = /\/(?:oauth-callback|auth\/callback|callback|oauth2callback)$/;

/** Written by this server from the public URL or a vendor's fixed localhost redirect. */
export function isCallback(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 1_024 &&
    /^https?:\/\/[^\s?#@\\]+$/.test(value) &&
    URL.canParse(value) &&
    CALLBACK_PATH.test(new URL(value).pathname) &&
    new URL(value).href === value
  );
}

/** Binds the secret of a registered application to where it may be sent. */
export function appContext(vendor: string, clientId: string, issuer: string): string {
  return `vendor-app|${vendor}|${clientId}|${issuer}`;
}
