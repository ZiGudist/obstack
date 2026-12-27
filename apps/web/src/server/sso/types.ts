/** One organization's company sign-in, as the server reads it. The secret is not in it. */
export interface CompanySignIn {
  orgId: string;
  domain: string;
  issuer: string;
  clientId: string;
  recordValue: string;
  /** The record was found, and has not been gone for too long since. */
  proved: boolean;
  seenAt: Date | null;
  checkedAt: Date | null;
  /** When the domain, the provider or the secret last changed. A test counts for what was there when it began. */
  configuredAt: Date;
  testedAt: Date | null;
  enabledAt: Date | null;
  requiredAt: Date | null;
}
