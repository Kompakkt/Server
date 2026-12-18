import Elysia, { t } from 'elysia';
import { ObjectId } from 'mongodb';
import * as OpenIDClient from 'openid-client';
import { UserFlag, UserRank } from '@kompakkt/common';
import { err, log } from 'src/logger';
import { type AuthUser, userCollection } from 'src/mongo';
import configServer from 'src/server.config';
import { ssoPopupResponse } from 'src/util/sso-popup-response';
import {
  AccountEventActorKind,
  AccountEventSource,
  AccountEventType,
} from 'src/types/account-events';
import {
  deleteAccountEvent,
  makeAccountEventActor,
  recordAccountEvent,
} from 'src/util/account-events';
import { getOIDCConfig } from './config';

const getClientConfig = async () => {
  const config = getOIDCConfig();
  return await OpenIDClient.discovery(
    new URL(config.issuer),
    config.client_id,
    config.client_secret,
    {
      basic: OpenIDClient.ClientSecretBasic,
      post: OpenIDClient.ClientSecretPost,
      jwt: OpenIDClient.ClientSecretJwt,
    }[config.oidc_auth_type](config.client_secret),
    {
      timeout: 5,
      ...(config.allow_insecure ? { execute: [OpenIDClient.allowInsecureRequests] } : {}),
    },
  );
};

export const oidcRouterTag = 'OIDC Authentication';

const oidcRouter = new Elysia()
  .use(configServer)
  .get(
    '/oidc/health',
    async ({ status }) => {
      let config;
      try {
        config = getOIDCConfig();
      } catch (error) {
        return status(503, `OIDC plugin is not configured: ${(error as Error).message}`);
      }
      try {
        const discovered = await getClientConfig();
        const discoveredIssuer = discovered.serverMetadata()?.issuer;
        if (discoveredIssuer !== config.issuer) {
          return status(
            502,
            `Issuer mismatch: OIDC_ISSUER is ${config.issuer}, but the provider reports ${discoveredIssuer}`,
          );
        }
        return {
          status: 'OK',
          message: 'OIDC authentication service is running',
          issuer: config.issuer,
          idp: 'reachable',
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return status(
          502,
          `Identity provider at ${config.issuer} is unreachable: ${message}. Check that the IdP container is running and that the host in OIDC_ISSUER resolves from inside the server container. Note: Bun resolves *.localhost names to loopback inside containers, so an issuer host ending in .localhost can never point at another container.`,
        );
      }
    },
    {
      detail: {
        description: 'Health check endpoint for OIDC authentication service',
        tags: [oidcRouterTag],
      },
    },
  )
  .get(
    '/oidc/login',
    async ({
      redirect,
      query: { popup },
      cookie: { oidc_state, oidc_code_verifier, oidc_popup },
    }) => {
      const config = await getClientConfig();
      const oidcConfig = getOIDCConfig();

      const code_verifier = OpenIDClient.randomPKCECodeVerifier();
      const code_challenge = await OpenIDClient.calculatePKCECodeChallenge(code_verifier);
      const state = OpenIDClient.randomState();

      oidc_state.set({ value: state, path: '/', httpOnly: true, maxAge: 300 });
      oidc_code_verifier.set({ value: code_verifier, path: '/', httpOnly: true, maxAge: 300 });
      if (popup) oidc_popup.set({ value: '1', path: '/', httpOnly: true, maxAge: 300 });
      else oidc_popup.remove();

      const parameters: Record<string, string> = {
        redirect_uri: oidcConfig.redirect_uri,
        scope: oidcConfig.scope,
        code_challenge,
        code_challenge_method: 'S256',
        state,
      };

      const redirectTo = OpenIDClient.buildAuthorizationUrl(config, parameters);
      return redirect(redirectTo.href);
    },
    {
      query: t.Object({ popup: t.Optional(t.String()) }),
      cookie: t.Object({
        oidc_state: t.Optional(t.String()),
        oidc_code_verifier: t.Optional(t.String()),
        oidc_popup: t.Optional(t.String()),
      }),
      detail: {
        description:
          'Initiates OIDC authentication flow. Pass ?popup=1 to receive the result as a postMessage popup callback instead of a redirect to the homepage.',
        tags: [oidcRouterTag],
      },
    },
  )
  .get(
    '/oidc/callback',
    async ({
      redirect,
      status,
      request,
      cookie: { auth, oidc_state, oidc_code_verifier, oidc_popup },
      jwt,
    }) => {
      const isPopup = oidc_popup?.value === '1';
      const fail = (code: number, message: string) =>
        isPopup ? ssoPopupResponse('error', undefined, message) : status(code, message);

      try {
        const config = await getClientConfig();
        const oidcConfig = getOIDCConfig();

        const tokens = await OpenIDClient.authorizationCodeGrant(
          config,
          oidcConfig.force_https
            ? new URL(request.url.replace('http://', 'https://'))
            : new URL(request.url),
          { pkceCodeVerifier: oidc_code_verifier.value, expectedState: oidc_state.value },
          { redirect_uri: oidcConfig.redirect_uri },
        );

        const userinfo = await OpenIDClient.fetchUserInfo(
          config,
          tokens.access_token,
          tokens.claims()?.sub!,
        );

        const email = userinfo.email as string;
        const username = (userinfo.preferred_username as string) || email;

        if (!email || !username) {
          return fail(401, 'Failed to extract user information from OIDC provider');
        }

        const userdata = await (async () => {
          const query = { $or: [{ username }, { mail: email }] };
          const resolvedUser = await userCollection.findOne(query);

          if (!resolvedUser) {
            log(`OIDC: User ${username} not found. Creating new account...`);
            const prename = (userinfo.given_name as string) || '';
            const surname = (userinfo.family_name as string) || '';
            const newUser = {
              username,
              fullname: (userinfo.name as string) || username,
              prename,
              surname,
              mail: email,
              role: UserRank.uploader,
              flags: prename && surname ? [] : [UserFlag.needsOnboarding],
              data: {},
              profiles: [],
              strategy: 'oidc',
              _id: new ObjectId(),
            };

            const registeredEvent = await recordAccountEvent({
              user: newUser,
              eventType: AccountEventType.accountRegistered,
              source: AccountEventSource.plugin,
              actor: makeAccountEventActor(newUser, AccountEventActorKind.user),
              after: { username, mail: email, role: newUser.role },
              metadata: { strategy: 'oidc' },
            }).catch(error => {
              err('OIDC: Error recording account registration event:', error);
              return undefined;
            });
            if (!registeredEvent) return false;

            const insertResult = await userCollection.insertOne(newUser as any);
            if (!insertResult.acknowledged) {
              await deleteAccountEvent(registeredEvent._id);
              return false;
            }
            return newUser;
          }
          return resolvedUser;
        })();

        if (!userdata) return fail(500, 'Failed to retrieve or create user');

        const loginEvent = await recordAccountEvent({
          user: userdata,
          eventType: AccountEventType.loginSucceeded,
          source: AccountEventSource.plugin,
          actor: makeAccountEventActor(userdata, AccountEventActorKind.user),
          metadata: { strategy: 'oidc' },
        }).catch(error => {
          err('OIDC: Error recording login event:', error);
          return undefined;
        });
        if (!loginEvent) return fail(500, 'Failed recording login event');

        const origin = request.headers.get('origin') ?? '';
        const isLocalhost = origin.includes('localhost') || origin.includes('127.0.0.1');

        const token = await jwt.sign({
          username: userdata.username,
          _id: userdata._id.toString(),
          tokenVersion: (userdata as AuthUser).tokenVersion ?? 0,
          freshLoginAt: Date.now(),
        });

        auth.set({
          value: token,
          path: '/',
          httpOnly: true,
          sameSite: isLocalhost ? 'none' : 'lax',
          secure: isLocalhost ? true : undefined,
        });

        // Cleanup OIDC cookies
        oidc_state.remove();
        oidc_code_verifier.remove();
        oidc_popup.remove();

        if (isPopup) return ssoPopupResponse('success', token);

        return redirect('/');
      } catch (error) {
        err('OIDC Callback Error:', error, request.url);
        if (error instanceof Error) {
          err('Error name:', error.name);
          err('Error message:', error.message);
          err('Error cause:', (error as any).cause);
          err('Full error object:', JSON.stringify(error, Object.getOwnPropertyNames(error), 2));
        }
        return fail(401, 'Authentication failed');
      }
    },
    {
      cookie: t.Object({
        oidc_code_verifier: t.Optional(t.String()),
        oidc_state: t.Optional(t.String()),
        oidc_popup: t.Optional(t.String()),
      }),
      query: t.Object({
        code: t.Optional(t.String()),
        state: t.Optional(t.String()),
      }),
      detail: {
        description: 'Callback endpoint for OIDC authentication',
        tags: [oidcRouterTag],
      },
    },
  );

export default oidcRouter;
