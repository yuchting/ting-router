import type { Revocation } from "../shared/account-types.ts";

export const REVOCATIONS: Record<Revocation, string> = {
  confirmed: "The vendor confirmed that the sign-in was revoked.",
  pending: "Ending the sign-in at the vendor is still in progress. Reload this page to see the result.",
  unconfirmed: "It is not confirmed that the sign-in was revoked at the vendor. It may still be valid there. End it in the account settings of the vendor.",
  unsupported: "This vendor documents no way to revoke a sign-in from here. It may still be valid there. End it in the account settings of the vendor.",
  nothing: "There was no active sign-in.",
};
