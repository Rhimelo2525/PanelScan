import type { Request, Response } from 'express';

import { env } from '../../config/env';
import { catchAsync } from '../../utils/catchAsync';
import { sendSuccess } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import { getRequestAuditContext } from '../../utils/activityLog';
import { DISPOSABLE_EMAIL_MESSAGE } from '../../utils/disposableEmail';
import { staffInvitationService } from '../users/staffInvitation.service';
import { staffPasswordResetService } from '../users/staffPasswordReset.service';
import { AuthService, STAFF_LOGIN_ONLY_MESSAGE, authService } from './auth.service';
import { GoogleAuthService, googleAuthService, type VerifiedGoogleProfile } from './googleAuth.service';
import { VerificationService, verificationService } from './verification.service';

// Identical for every address, real or not - see VerificationService.requestPasswordReset.
const PASSWORD_RECOVERY_REQUESTED_MESSAGE =
  'If a verified account exists for that email address, a 6-digit code has been sent to it.';

const escapeHtmlAttr = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Hands control back to the PanelScan Android app via its `panelscan://auth/google`
 * deep link. Uses `<meta http-equiv="refresh">` (allowed by Helmet CSP without inline
 * JS) plus a manual "Open PanelScan" button in case the browser requires a user tap.
 */
const sendMobileGoogleHandoff = (res: Response, params: { ticket?: string; error?: string }): void => {
  const query = params.ticket
    ? `ticket=${encodeURIComponent(params.ticket)}`
    : `error=${encodeURIComponent(params.error || 'auth_failed')}`;
  const deepLink = `panelscan://auth/google?${query}`;
  const safeHref = escapeHtmlAttr(deepLink);
  const heading = params.ticket ? 'Signed in with Google' : 'Google sign-in incomplete';
  const subtitle = params.ticket
    ? 'Returning to the PanelScan app. Tap the button below if the app does not open automatically.'
    : 'Returning to the PanelScan app. Tap the button below to go back.';

  res.status(200).type('html').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="refresh" content="0;url=${safeHref}" />
  <title>PanelScan</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #12100e; color: #f6f2ec; display: flex; min-height: 100vh; align-items: center; justify-content: center; padding: 24px; box-sizing: border-box; }
    .card { width: 100%; max-width: 380px; background: #1d1916; border: 1px solid #302923; border-radius: 16px; padding: 28px 24px; text-align: center; }
    h1 { margin: 0 0 10px; font-size: 20px; font-weight: 600; }
    p { margin: 0 0 22px; font-size: 14px; line-height: 1.5; color: #b7ada2; }
    a.btn { display: inline-block; width: 100%; box-sizing: border-box; background: #d69c6d; color: #1a1410; text-decoration: none; font-weight: 600; font-size: 15px; padding: 13px 18px; border-radius: 10px; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${heading}</h1>
    <p>${subtitle}</p>
    <a class="btn" href="${safeHref}">Open PanelScan</a>
  </main>
</body>
</html>`);
};

export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly googleAuth: GoogleAuthService = googleAuthService,
    private readonly verification: VerificationService = verificationService,
  ) {}

  register = catchAsync(async (req: Request, res: Response): Promise<void> => {
    const { user, token } = await this.authService.register(req.body);
    sendSuccess(res, 201, 'User registered successfully.', { user, token });
  });

  login = catchAsync(async (req: Request, res: Response): Promise<void> => {
    const { user, token, refreshToken } = await this.authService.login(req.body);
    sendSuccess(res, 200, 'Login successful.', { user, token, refreshToken });
  });

  getMe = catchAsync(async (req: Request, res: Response): Promise<void> => {
    if (!req.user) {
      throw new AppError('Authentication required.', 401);
    }
    const user = await this.authService.getCurrentUser(req.user.id);
    sendSuccess(res, 200, 'Current user retrieved successfully.', { user });
  });

  updateProfile = catchAsync(async (req: Request, res: Response): Promise<void> => {
    if (!req.user) {
      throw new AppError('Authentication required.', 401);
    }
    const user = await this.authService.updateProfile(req.user.id, req.body);
    sendSuccess(res, 200, 'Profile updated successfully.', { user });
  });

  changePassword = catchAsync(async (req: Request, res: Response): Promise<void> => {
    if (!req.user) {
      throw new AppError('Authentication required.', 401);
    }
    await this.authService.changePassword(req.user.id, req.body);
    sendSuccess(res, 200, 'Password changed successfully.');
  });

  sendVerificationEmail = catchAsync(async (req: Request, res: Response): Promise<void> => {
    if (!req.user) {
      throw new AppError('Authentication required.', 401);
    }
    const { alreadyVerified } = await this.verification.sendEmailVerification(req.user.id);
    sendSuccess(
      res,
      200,
      alreadyVerified ? 'Your email address is already verified.' : 'A verification code has been sent to your email address.',
      { alreadyVerified },
    );
  });

  verifyEmail = catchAsync(async (req: Request, res: Response): Promise<void> => {
    if (!req.user) {
      throw new AppError('Authentication required.', 401);
    }
    await this.verification.verifyEmail(req.user.id, req.body.code);
    const user = await this.authService.getCurrentUser(req.user.id);
    sendSuccess(res, 200, 'Email address verified successfully.', { user });
  });

  forgotPassword = catchAsync(async (req: Request, res: Response): Promise<void> => {
    await this.verification.requestPasswordReset(req.body.email);
    sendSuccess(res, 200, PASSWORD_RECOVERY_REQUESTED_MESSAGE);
  });

  verifyResetCode = catchAsync(async (req: Request, res: Response): Promise<void> => {
    await this.verification.verifyPasswordResetCode(req.body.email, req.body.code);
    sendSuccess(res, 200, 'Code verified.');
  });

  resetPassword = catchAsync(async (req: Request, res: Response): Promise<void> => {
    await this.verification.resetPassword(req.body.email, req.body.code, req.body.newPassword);
    sendSuccess(res, 200, 'Your password has been reset. You can now log in with your new password.');
  });

  /** Public: an invited staff member verifies the emailed code and sets a password, activating the account. */
  acceptStaffInvitation = catchAsync(async (req: Request, res: Response): Promise<void> => {
    await staffInvitationService.accept(req.body.email, req.body.code, req.body.password, getRequestAuditContext(req));
    sendSuccess(res, 200, 'Your account is active. You can now log in with your new password.');
  });

  /** Public: a moderator redeems the owner-sent reset code and sets a new password (signs out every device). */
  staffResetPassword = catchAsync(async (req: Request, res: Response): Promise<void> => {
    await staffPasswordResetService.reset(req.body.email, req.body.code, req.body.password, getRequestAuditContext(req));
    sendSuccess(res, 200, 'Your password has been changed. You can now log in with your new password.');
  });

  refresh = catchAsync(async (req: Request, res: Response): Promise<void> => {
    const { token, refreshToken } = await this.authService.refresh(req.body.refreshToken);
    sendSuccess(res, 200, 'Token refreshed successfully.', { token, refreshToken });
  });

  /** Authenticated: a separate session for a newly opened browser tab (see AuthService.issueTabSession). */
  tabSession = catchAsync(async (req: Request, res: Response): Promise<void> => {
    if (!req.user) {
      throw new AppError('Authentication required.', 401);
    }
    const { token, refreshToken } = await this.authService.issueTabSession(req.user.id, req.body.refreshToken);
    sendSuccess(res, 200, 'Tab session created successfully.', { token, refreshToken });
  });

  logout = catchAsync(async (req: Request, res: Response): Promise<void> => {
    if (!req.user) {
      throw new AppError('Authentication required.', 401);
    }
    await this.authService.logout(req.user.id, req.body.refreshToken);
    sendSuccess(res, 200, 'Logged out successfully.');
  });

  /**
   * Initiates Google OAuth 2.0 redirect flow for Customers (web or mobile app).
   * Sets a secure HttpOnly state cookie for CSRF protection and redirects to Google.
   */
  initiateGoogle = catchAsync(async (req: Request, res: Response): Promise<void> => {
    if (!this.googleAuth.isConfigured()) {
      throw new AppError(
        'Google authentication is not configured on this server. Please set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.',
        503,
      );
    }

    const platform = req.query.platform === 'mobile' ? 'mobile' : 'web';
    const acceptedTerms = req.query.acceptedTerms === 'true';
    const state = platform === 'mobile' ? this.googleAuth.generateMobileState(acceptedTerms) : this.googleAuth.generateState();
    // Validate returnTo to prevent open-redirect vulnerabilities
    const returnTo =
      typeof req.query.returnTo === 'string' && req.query.returnTo.startsWith('/') && !req.query.returnTo.startsWith('//')
        ? req.query.returnTo
        : '';

    res.cookie('panelscan_oauth_state', JSON.stringify({ state, returnTo, platform, acceptedTerms }), {
      httpOnly: true,
      secure: env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 10 * 60 * 1000, // 10 minutes
    });

    const authUrl = this.googleAuth.getAuthorizationUrl(state);
    res.redirect(authUrl);
  });

  /**
   * Handles the redirect callback from Google OAuth.
   * Verifies CSRF state, exchanges code for ID token, verifies identity,
   * creates/links customer, issues session tokens, and returns via a one-time exchange ticket.
   */
  googleCallback = catchAsync(async (req: Request, res: Response): Promise<void> => {
    const frontendUrl = env.FRONTEND_URL.replace(/\/$/, '');
    const storedCookie = req.cookies?.panelscan_oauth_state;

    // Clear state cookie immediately
    res.clearCookie('panelscan_oauth_state', {
      httpOnly: true,
      secure: env.NODE_ENV === 'production',
      sameSite: 'lax',
    });

    let returnTo = '';
    let expectedState = '';
    let platform: 'web' | 'mobile' = 'web';
    let acceptedTerms = false;
    if (storedCookie) {
      try {
        const parsed = typeof storedCookie === 'string' ? JSON.parse(storedCookie) : storedCookie;
        expectedState = parsed.state || '';
        returnTo = parsed.returnTo || '';
        if (parsed.platform === 'mobile') platform = 'mobile';
        acceptedTerms = Boolean(parsed.acceptedTerms);
      } catch {
        // Malformed cookie
      }
    }

    const queryState = req.query.state as string | undefined;
    const verifiedMobileState = queryState ? this.googleAuth.verifyMobileState(queryState) : null;
    if (verifiedMobileState) {
      platform = 'mobile';
      acceptedTerms = acceptedTerms || verifiedMobileState.acceptedTerms;
    }

    const stateMatchesCookie = Boolean(expectedState && queryState && expectedState === queryState);
    const stateValid = stateMatchesCookie || Boolean(verifiedMobileState);

    const finishError = (errorCode: string): void => {
      if (platform === 'mobile') {
        sendMobileGoogleHandoff(res, { error: errorCode });
      } else {
        res.redirect(`${frontendUrl}/login?error=${errorCode}`);
      }
    };

    if (!stateValid) {
      finishError('invalid_state');
      return;
    }

    if (req.query.error) {
      const errorParam = req.query.error === 'access_denied' ? 'cancelled' : 'oauth_error';
      finishError(errorParam);
      return;
    }

    const code = req.query.code as string | undefined;
    if (!code) {
      finishError('missing_code');
      return;
    }

    try {
      const profile = await this.googleAuth.exchangeCodeAndVerify(code);
      const authResult = await this.authService.loginWithGoogle(profile, acceptedTerms ? true : undefined);
      // Use a one-time encrypted ticket so JWT and refresh token are NEVER exposed in the URL
      const ticket = this.googleAuth.createExchangeTicket(authResult);
      if (platform === 'mobile') {
        sendMobileGoogleHandoff(res, { ticket });
        return;
      }
      const target = `${frontendUrl}/login?ticket=${encodeURIComponent(ticket)}${returnTo ? `&from=${encodeURIComponent(returnTo)}` : ''}`;
      res.redirect(target);
    } catch (err: any) {
      const status = err?.statusCode || 500;
      if (err?.message === STAFF_LOGIN_ONLY_MESSAGE) {
        finishError('staff_account');
      } else if (status === 403) {
        finishError('deactivated');
      } else if (err?.message === DISPOSABLE_EMAIL_MESSAGE) {
        finishError('disposable_email');
      } else if (err?.message?.includes('verified')) {
        finishError('unverified_email');
      } else {
        finishError('auth_failed');
      }
    }
  });

  /**
   * Exchanges a one-time ticket for customer session tokens.
   */
  exchangeGoogleTicket = catchAsync(async (req: Request, res: Response): Promise<void> => {
    const { ticket } = req.body;
    const result = this.googleAuth.redeemExchangeTicket(ticket);
    sendSuccess(res, 200, 'Login successful.', result);
  });

  /**
   * Direct Google authentication endpoint (accepts verified credential ID token or code).
   */
  googleLogin = catchAsync(async (req: Request, res: Response): Promise<void> => {
    const { credential, code } = req.body;
    let profile: VerifiedGoogleProfile;

    if (credential) {
      profile = await this.googleAuth.verifyIdToken(credential);
    } else if (code) {
      profile = await this.googleAuth.exchangeCodeAndVerify(code);
    } else {
      throw new AppError('Either credential or authorization code is required.', 400);
    }

    const result = await this.authService.loginWithGoogle(profile, req.body.acceptedTerms);
    sendSuccess(res, 200, 'Login successful.', result);
  });
}

export const authController = new AuthController(authService, googleAuthService, verificationService);
