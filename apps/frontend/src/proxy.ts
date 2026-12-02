import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { getCookieUrlFromDomain } from '@gitroom/helpers/subdomain/subdomain.management';
import { internalFetch } from '@gitroom/helpers/utils/internal.fetch';
import acceptLanguage from 'accept-language';
import {
  cookieName,
  headerName,
  languages,
} from '@gitroom/react/translation/i18n.config';
acceptLanguage.languages(languages);

// An AI assistant (Claude, ChatGPT) sends the user to /oauth/authorize. If
// they are signed out, this cookie keeps that address through sign-in, and the
// first page they land on afterwards sends them back to it.
const OAUTH_RETURN = 'oauth_return';
const isOAuthReturn = (value?: string) =>
  !!value && value.startsWith('/oauth/authorize?');

// This function can be marked `async` if using `await` inside
export async function proxy(request: NextRequest) {
  const nextUrl = request.nextUrl;
  // `?loggedAuth=` is the mobile WebView bridge's way in, and only on its
  // /provider/ pages (see app/(provider)/provider/[p]/page.tsx).
  const authCookie =
    request.cookies.get('auth') ||
    request.headers.get('auth') ||
    (nextUrl.pathname.startsWith('/provider/')
      ? nextUrl.searchParams.get('loggedAuth')
      : null);
  const lng = request.cookies.has(cookieName)
    ? acceptLanguage.get(request.cookies.get(cookieName).value)
    : acceptLanguage.get(
        request.headers.get('Accept-Language') ||
          request.headers.get('accept-language')
      );

  const requestHeaders = new Headers(request.headers);
  if (lng) {
    requestHeaders.set(headerName, lng);
  }

  const topResponse = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  if (lng) {
    topResponse.headers.set(cookieName, lng);
  }

  // OAuth discovery probes must answer 404, not redirect to the login page.
  // MCP clients (Claude/Cowork connectors, ChatGPT) probe these paths before
  // connecting; the catch-all redirect below answered every probe with a 307
  // to /auth that resolves to a 200 HTML page, which reads as "a sign-in
  // service lives here" and pushes the client into an OAuth + dynamic client
  // registration flow this server does not implement ("Couldn't register with
  // the sign-in service"). No route serves these paths — the backend exposes
  // its own copies under /api — so the honest answer is "no authorization
  // server", which lets the client fall back to the API key in the MCP URL.
  if (
    nextUrl.pathname.startsWith('/.well-known/') ||
    nextUrl.pathname === '/register'
  ) {
    return new NextResponse(null, { status: 404 });
  }

  if (nextUrl.pathname.startsWith('/modal/') && !authCookie) {
    return NextResponse.redirect(new URL(`/auth/login-required`, nextUrl.href));
  }

  if (
    nextUrl.pathname.startsWith('/uploads/') ||
    nextUrl.pathname.startsWith('/p/') ||
    nextUrl.pathname.startsWith('/provider/') ||
    nextUrl.pathname.startsWith('/icons/') ||
    // Public legal pages — platform app reviewers (TikTok, Meta) must be able to
    // open these while logged out, so they have to bypass the auth redirect below.
    nextUrl.pathname === '/privacy' ||
    nextUrl.pathname === '/terms' ||
    // Public price list, for visitors and search engines.
    nextUrl.pathname === '/pricing'
  ) {
    return topResponse;
  }

  if (
    nextUrl.pathname.startsWith('/integrations/social/') &&
    nextUrl.href.indexOf('state=login') === -1
  ) {
    return topResponse;
  }

  // the page of a connect link (public API), opened by people with no account
  if (nextUrl.pathname.startsWith('/integrations/connect/')) {
    return topResponse;
  }

  // If the URL is logout, delete the cookie and redirect to login
  if (nextUrl.href.indexOf('/auth/logout') > -1) {
    const response = NextResponse.redirect(
      new URL('/auth/login', nextUrl.href)
    );
    response.cookies.set('auth', '', {
      path: '/',
      ...(!process.env.NOT_SECURED
        ? {
            secure: true,
            httpOnly: true,
            sameSite: false,
          }
        : {}),
      maxAge: -1,
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
    });
    return response;
  }

  if (
    nextUrl.pathname.startsWith('/auth/register') &&
    process.env.DISABLE_REGISTRATION === 'true'
  ) {
    return NextResponse.redirect(new URL('/auth/login', nextUrl.href));
  }

  const org = nextUrl.searchParams.get('org');
  const url = new URL(nextUrl).search;
  if (!nextUrl.pathname.startsWith('/auth') && !authCookie) {
    const providers = ['google', 'settings'];
    const findIndex = providers.find((p) => nextUrl.href.indexOf(p) > -1);
    const additional = !findIndex
      ? ''
      : (url.indexOf('?') > -1 ? '&' : '?') +
        `provider=${(findIndex === 'settings'
          ? process.env.POSTIZ_GENERIC_OAUTH
            ? 'generic'
            : 'github'
          : findIndex
        ).toUpperCase()}`;
    const connecting = nextUrl.pathname === '/oauth/authorize';
    const toLogin = NextResponse.redirect(
      new URL(
        `${connecting ? '/auth/login' : '/auth'}${url}${additional}`,
        nextUrl.href
      )
    );
    if (connecting) {
      toLogin.cookies.set(OAUTH_RETURN, `/oauth/authorize${url}`, {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        ...(!process.env.NOT_SECURED ? { secure: true } : {}),
        maxAge: 30 * 60,
      });
    }
    return toLogin;
  }

  // If the url is /auth and the cookie exists, redirect to /
  if (nextUrl.pathname.startsWith('/auth') && authCookie) {
    return NextResponse.redirect(new URL(`/${url}`, nextUrl.href));
  }
  if (nextUrl.pathname.startsWith('/auth') && !authCookie) {
    if (org) {
      const redirect = NextResponse.redirect(new URL(`/`, nextUrl.href));
      redirect.cookies.set('org', org, {
        ...(!process.env.NOT_SECURED
          ? {
              path: '/',
              secure: true,
              httpOnly: true,
              sameSite: false,
              domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
            }
          : {}),
        expires: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
      });
      return redirect;
    }
    return topResponse;
  }
  try {
    if (org) {
      const { id } = await (
        await internalFetch('/user/join-org', {
          body: JSON.stringify({
            org,
          }),
          method: 'POST',
          // joining doesn't depend on the selected org, and a stale one
          // would be refused
          headers: { showorg: '' },
        })
      ).json();
      const redirect = NextResponse.redirect(
        new URL(`/?added=true`, nextUrl.href)
      );
      if (id) {
        redirect.cookies.set('showorg', id, {
          ...(!process.env.NOT_SECURED
            ? {
                path: '/',
                secure: true,
                httpOnly: true,
                sameSite: false,
                domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
              }
            : {}),
          expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
        });
      }
      return redirect;
    }
    const oauthReturn = request.cookies.get(OAUTH_RETURN)?.value;
    if (oauthReturn) {
      if (nextUrl.pathname === '/oauth/authorize') {
        topResponse.cookies.delete(OAUTH_RETURN);
        return topResponse;
      }
      if (
        isOAuthReturn(oauthReturn) &&
        ['/', '/home', '/launches', '/analytics'].includes(nextUrl.pathname)
      ) {
        const back = NextResponse.redirect(new URL(oauthReturn, nextUrl.href));
        back.cookies.delete(OAUTH_RETURN);
        return back;
      }
    }

    if (nextUrl.pathname === '/') {
      return NextResponse.redirect(
        new URL(
          !!process.env.IS_GENERAL ? '/launches' : `/analytics`,
          nextUrl.href
        )
      );
    }

    return topResponse;
  } catch (err) {
    console.log('err', err);
    return NextResponse.redirect(new URL('/auth/logout', nextUrl.href));
  }
}

// See "Matching Paths" below to learn more
export const config = {
  matcher: '/((?!api/|_next/|_static/|_vercel|[\\w-]+\\.\\w+).*)',
};