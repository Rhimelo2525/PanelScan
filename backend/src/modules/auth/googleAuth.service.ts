import crypto from 'crypto';
import { OAuth2Client } from 'google-auth-library';

import { env } from '../../config/env';
import { AppError } from '../../utils/AppError';

export interface VerifiedGoogleProfile {
  sub: string;
  email: string;
  emailVerified: boolean;
  firstName?: string;
  lastName?: string;
  picture?: string;
}

interface TicketData {
  user: any;
  token: string;
  refreshToken: string;
  expiresAt: number;
}

export class GoogleAuthService {
  private oauthClient: OAuth2Client | null = null;
  private ticketStore = new Map<string, TicketData>();
  private redeemedTicketIds = new Map<string, number>();

  constructor() {
    // Periodic cleanup of expired exchange tickets (every 60 seconds)
    setInterval(() => this.cleanupExpiredTickets(), 60 * 1000).unref();
  }

  private getTicketEncryptionKey(): Buffer {
    return crypto.createHash('sha256').update(`${env.JWT_SECRET}:google-exchange-ticket`).digest();
  }

  /**
   * Generates a short-lived HMAC-signed state string for mobile browser OAuth
   * so mobile redirects survive Android OEM browsers that isolate cookies across
   * Custom Tabs / browser handoffs. Web OAuth continues to use cookie-matched random states.
   */
  generateMobileState(acceptedTerms = false): string {
    const payload = Buffer.from(
      JSON.stringify({
        n: crypto.randomBytes(16).toString('hex'),
        t: Date.now(),
        terms: Boolean(acceptedTerms),
      }),
    ).toString('base64url');
    const sig = crypto
      .createHmac('sha256', `${env.JWT_SECRET}:google-mobile-state`)
      .update(payload)
      .digest('base64url');
    return `m.${payload}.${sig}`;
  }

  verifyMobileState(state: string): { acceptedTerms: boolean } | null {
    if (!state.startsWith('m.')) return null;
    const parts = state.split('.');
    if (parts.length !== 3) return null;
    const [, payload, sig] = parts;
    if (!payload || !sig) return null;

    const expectedSig = crypto
      .createHmac('sha256', `${env.JWT_SECRET}:google-mobile-state`)
      .update(payload)
      .digest('base64url');

    const sigBuf = Buffer.from(sig);
    const expectedBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }

    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        t?: number;
        terms?: boolean;
      };
      if (typeof parsed.t !== 'number' || Date.now() - parsed.t > 10 * 60 * 1000) {
        return null;
      }
      return { acceptedTerms: Boolean(parsed.terms) };
    } catch {
      return null;
    }
  }

  /**
   * Returns true if Google OAuth credentials have been provided in the environment.
   */
  isConfigured(): boolean {
    return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
  }

  /**
   * Lazily instantiates and returns the Google OAuth2 client.
   */
  getOAuthClient(): OAuth2Client {
    if (!this.isConfigured()) {
      throw new AppError(
        'Google authentication is not configured on this server. Please provide GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.',
        503,
      );
    }

    if (!this.oauthClient) {
      this.oauthClient = new OAuth2Client({
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
        redirectUri: env.GOOGLE_REDIRECT_URI || `${env.FRONTEND_URL.replace(/\/$/, '')}/api/auth/google/callback`,
      });
    }

    return this.oauthClient;
  }

  /**
   * Generates a cryptographically strong random state string for OAuth CSRF protection.
   */
  generateState(): string {
    return crypto.randomBytes(32).toString('hex');
  }

  /**
   * Generates Google's OAuth 2.0 authorization URL with minimal identity scopes.
   */
  getAuthorizationUrl(state: string): string {
    const client = this.getOAuthClient();
    return client.generateAuthUrl({
      access_type: 'offline',
      scope: ['openid', 'email', 'profile'],
      state,
      prompt: 'select_account',
    });
  }

  /**
   * Exchanges an authorization code for tokens with Google and verifies the resulting ID token.
   */
  async exchangeCodeAndVerify(code: string): Promise<VerifiedGoogleProfile> {
    const client = this.getOAuthClient();
    let tokens;
    try {
      const response = await client.getToken(code);
      tokens = response.tokens;
    } catch (error: any) {
      throw new AppError('Failed to exchange authorization code with Google: ' + (error?.message || 'Unknown error'), 400);
    }

    if (!tokens.id_token) {
      throw new AppError('Google did not return an identity token.', 400);
    }

    return this.verifyIdToken(tokens.id_token);
  }

  /**
   * Cryptographically verifies a Google ID token (signature, audience, issuer, expiry)
   * and extracts verified identity claims.
   */
  async verifyIdToken(idToken: string): Promise<VerifiedGoogleProfile> {
    const client = this.getOAuthClient();

    let ticket;
    try {
      ticket = await client.verifyIdToken({
        idToken,
        audience: env.GOOGLE_CLIENT_ID,
      });
    } catch (error: any) {
      throw new AppError('Invalid Google identity token: ' + (error?.message || 'Verification failed'), 401);
    }

    const payload = ticket.getPayload();
    if (!payload) {
      throw new AppError('Invalid Google token payload.', 401);
    }

    if (!payload.sub) {
      throw new AppError('Google token is missing the required sub identifier.', 400);
    }

    if (!payload.email) {
      throw new AppError('Google token does not contain an email address.', 400);
    }

    if (!payload.email_verified) {
      throw new AppError('Google email is not verified. Please verify your email with Google first.', 400);
    }

    return {
      sub: payload.sub,
      email: payload.email.toLowerCase(),
      emailVerified: Boolean(payload.email_verified),
      firstName: payload.given_name || payload.name?.split(' ')[0] || 'Customer',
      lastName: payload.family_name || payload.name?.split(' ').slice(1).join(' ') || '',
      picture: payload.picture,
    };
  }

  /**
   * Creates a short-lived (120s) opaque AES-256-GCM encrypted ticket so session
   * tokens are never exposed in URLs and exchange works reliably across stateless
   * serverless instances (e.g. Vercel). Output is lowercase hex (never a JWT).
   */
  createExchangeTicket(authData: { user: any; token: string; refreshToken: string }): string {
    const id = crypto.randomBytes(16).toString('hex');
    const expiresAt = Date.now() + 2 * 60 * 1000; // 2 minutes TTL
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.getTicketEncryptionKey(), iv);
    const plaintext = JSON.stringify({ id, ...authData, expiresAt });
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([iv, authTag, encrypted]).toString('hex');
  }

  /**
   * Redeems a one-time exchange ticket, rejecting expired or already-redeemed tickets.
   */
  redeemExchangeTicket(ticket: string): { user: any; token: string; refreshToken: string } {
    const legacyData = this.ticketStore.get(ticket);
    if (legacyData) {
      this.ticketStore.delete(ticket);
      if (Date.now() > legacyData.expiresAt) {
        throw new AppError('This exchange ticket has expired. Please try signing in again.', 400);
      }
      return {
        user: legacyData.user,
        token: legacyData.token,
        refreshToken: legacyData.refreshToken,
      };
    }

    if (!/^[0-9a-f]+$/i.test(ticket) || ticket.length < 58 || ticket.length % 2 !== 0) {
      throw new AppError('Invalid or expired exchange ticket. Please try signing in again.', 400);
    }

    let parsed: TicketData & { id?: string };
    try {
      const raw = Buffer.from(ticket, 'hex');
      const iv = raw.subarray(0, 12);
      const authTag = raw.subarray(12, 28);
      const ciphertext = raw.subarray(28);
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.getTicketEncryptionKey(), iv);
      decipher.setAuthTag(authTag);
      const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      parsed = JSON.parse(decrypted) as TicketData & { id?: string };
    } catch {
      throw new AppError('Invalid or expired exchange ticket. Please try signing in again.', 400);
    }

    if (!parsed.id || this.redeemedTicketIds.has(parsed.id)) {
      throw new AppError('Invalid or expired exchange ticket. Please try signing in again.', 400);
    }

    if (typeof parsed.expiresAt !== 'number' || Date.now() > parsed.expiresAt) {
      throw new AppError('This exchange ticket has expired. Please try signing in again.', 400);
    }

    // Single-use: record ticket ID immediately to prevent replay
    this.redeemedTicketIds.set(parsed.id, parsed.expiresAt);

    return {
      user: parsed.user,
      token: parsed.token,
      refreshToken: parsed.refreshToken,
    };
  }

  private cleanupExpiredTickets(): void {
    const now = Date.now();
    for (const [ticket, data] of this.ticketStore.entries()) {
      if (now > data.expiresAt) {
        this.ticketStore.delete(ticket);
      }
    }
    for (const [id, expiresAt] of this.redeemedTicketIds.entries()) {
      if (now > expiresAt) {
        this.redeemedTicketIds.delete(id);
      }
    }
  }
}

export const googleAuthService = new GoogleAuthService();
