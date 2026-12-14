/**
 * The sign-up form's bootstrap branch.
 *
 * `GET /api/branding` says whether the portal still has zero accounts. While it
 * does, the first registration elects the super_admin and the server demands
 * the operator's bootstrap token, so the form has to ask for it and send it —
 * otherwise the only way to create the founding account is by hand with curl.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ERROR_CODES,
  REGISTRABLE_ROLES,
  type RegisterRequest,
  type RegistrableRole,
} from '@ferrum-nexus/shared';

const BECOMES_SUPER_ADMIN = /becomes its super-admin/;
const BOOTSTRAP_TOKEN = /^Bootstrap token/;
const BOOTSTRAP_TOKEN_MENTION = /NEXUS_BOOTSTRAP_TOKEN/;
const DISPLAY_NAME = /^Display name/;
const EMAIL = /^Email/;
const PASSWORD = /^Password/;
const CREATED = /created as/;
// Only a super admin may grant or remove `admin`/`super_admin` (#844).
const ADMIN_ROLES_HINT = /^Administrator roles are granted by a super admin\.$/;
const NOT_ACCEPTING_SELF_SERVICE = /not accepting self-service accounts/;
const REGISTRATION_CLOSED = /not accepting self-service accounts\. If it offers single sign-on/;

const CAPTCHA = { enabled: false, provider: 'none', site_key: null };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Stub the public endpoints and record every registration attempt. */
function stubApi(
  bootstrapRequired: boolean,
  allowedRoles: readonly RegistrableRole[] = REGISTRABLE_ROLES,
  openRegistration = true,
): { bodies: RegisterRequest[] } {
  const bodies: RegisterRequest[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/branding')) {
        return Promise.resolve(
          json({
            portal_name: 'Acme Developer Portal',
            logo_data_url: null,
            primary_color: '#f97316',
            accent_color: '#60a5fa',
            default_theme: 'dark',
            tagline: null,
            support_email: null,
            captcha: CAPTCHA,
            registration: {
              open_registration: openRegistration,
              allowed_roles: [...allowedRoles],
            },
            bootstrap_required: bootstrapRequired,
          }),
        );
      }
      if (url.startsWith('/api/auth/captcha')) return Promise.resolve(json(CAPTCHA));
      if (url.startsWith('/api/auth/register')) {
        bodies.push(JSON.parse(String(init?.body)) as RegisterRequest);
        return Promise.resolve(
          json(
            {
              user: {
                id: 'user-1',
                email: 'founder@example.test',
                display_name: 'Founder',
                role: 'super_admin',
                email_verified: true,
              },
              email_verification_required: false,
            },
            201,
          ),
        );
      }
      return Promise.resolve(
        json({ error: { code: ERROR_CODES.UNAUTHORIZED, message: 'no session' } }, 401),
      );
    }),
  );
  return { bodies };
}

/**
 * Render the app on `/register` and wait for the lazily-loaded page.
 *
 * `App` owns a module-level `QueryClient`, so the branding answer of one case
 * would otherwise stay cached for the next. Re-importing it after
 * `vi.resetModules()` gives each case its own client and its own cache.
 */
async function renderRegisterPage(
  bootstrapRequired: boolean,
  allowedRoles?: readonly RegistrableRole[],
  openRegistration?: boolean,
): Promise<{
  bodies: RegisterRequest[];
}> {
  const stub = stubApi(bootstrapRequired, allowedRoles, openRegistration);
  vi.resetModules();
  const { App } = await import('../App');
  window.history.pushState({}, '', '/register');
  render(<App />);
  await screen.findByRole('heading', { name: 'Create an account' });
  return stub;
}

describe('RegisterPage bootstrap token', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.history.pushState({}, '', '/');
  });

  it('asks for the token on an empty portal and sends it', async () => {
    const { bodies } = await renderRegisterPage(true);

    expect(screen.getByText(BECOMES_SUPER_ADMIN)).toBeInTheDocument();
    const token = await screen.findByLabelText(BOOTSTRAP_TOKEN);
    expect(token).toHaveAttribute('type', 'password');
    expect(screen.getByText(BOOTSTRAP_TOKEN_MENTION)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(DISPLAY_NAME), { target: { value: 'Founder' } });
    fireEvent.change(screen.getByLabelText(EMAIL), {
      target: { value: 'founder@example.test' },
    });
    fireEvent.change(screen.getByLabelText(PASSWORD), {
      target: { value: 'correct-horse-battery-staple' },
    });
    fireEvent.change(token, { target: { value: 'bootstrap-token-0123456789' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]?.bootstrap_token).toBe('bootstrap-token-0123456789');
    expect(bodies[0]?.email).toBe('founder@example.test');
  });

  it('hides the field once the portal has accounts', async () => {
    const { bodies } = await renderRegisterPage(false);

    expect(screen.queryByLabelText(BOOTSTRAP_TOKEN)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(DISPLAY_NAME), { target: { value: 'Joiner' } });
    fireEvent.change(screen.getByLabelText(EMAIL), { target: { value: 'joiner@example.test' } });
    fireEvent.change(screen.getByLabelText(PASSWORD), {
      target: { value: 'correct-horse-battery-staple' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).not.toHaveProperty('bootstrap_token');
  });
});

/**
 * `allowed_roles` is enforced on every registration, so the form has to know it.
 *
 * It used to build the account-type list from the `REGISTRABLE_ROLES` constant
 * while `GET /api/branding` carried no policy at all, which left the form
 * offering a role the server answers with a 403.
 */
describe('RegisterPage registration policy', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.history.pushState({}, '', '/');
  });

  it('offers no choice, and registers as the one allowed role', async () => {
    const { bodies } = await renderRegisterPage(false, ['client']);

    expect(await screen.findByText(CREATED)).toBeInTheDocument();
    expect(screen.queryByLabelText('Account type')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(DISPLAY_NAME), { target: { value: 'Joiner' } });
    fireEvent.change(screen.getByLabelText(EMAIL), { target: { value: 'joiner@example.test' } });
    fireEvent.change(screen.getByLabelText(PASSWORD), {
      target: { value: 'correct-horse-battery-staple' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]?.role).toBe('client');
  });

  it('keeps the choice while the policy allows both roles', async () => {
    await renderRegisterPage(false);
    expect(await screen.findByLabelText('Account type')).toBeInTheDocument();
    expect(screen.getByText(ADMIN_ROLES_HINT)).toBeInTheDocument();
  });

  it('refuses to submit when the policy allows no self-service role', async () => {
    const { bodies } = await renderRegisterPage(false, []);

    expect(await screen.findByText(NOT_ACCEPTING_SELF_SERVICE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create account' })).toBeDisabled();
    expect(bodies).toHaveLength(0);
  });
});

/**
 * With self-service registration closed the server refuses every sign-up but
 * the founding one, so the page says so instead of collecting the form.
 */
describe('RegisterPage closed registration', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.history.pushState({}, '', '/');
  });

  it('shows a notice instead of the form', async () => {
    const { bodies } = await renderRegisterPage(false, REGISTRABLE_ROLES, false);

    expect(await screen.findByText(REGISTRATION_CLOSED)).toBeInTheDocument();
    expect(screen.queryByLabelText(DISPLAY_NAME)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create account' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to sign in' })).toHaveAttribute('href', '/login');
    expect(bodies).toHaveLength(0);
  });

  it('still offers the founding registration', async () => {
    await renderRegisterPage(true, REGISTRABLE_ROLES, false);

    expect(await screen.findByLabelText(BOOTSTRAP_TOKEN)).toBeInTheDocument();
    expect(screen.queryByText(REGISTRATION_CLOSED)).not.toBeInTheDocument();
  });
});
