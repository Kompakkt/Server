import { SAML } from '@node-saml/node-saml';
import Elysia, { Cookie, t } from 'elysia';
import { ObjectId } from 'mongodb';
import { err, log, warn } from 'src/logger';
import { userCollection } from 'src/mongo';
import configServer from 'src/server.config';
import { getSAMLConfig } from './config';
import { samlProfileToUser } from './saml';
import { createNewUserProfile } from 'src/util/create-new-user-profile';
import { ssoPopupResponse } from 'src/util/sso-popup-response';
import { pluginCache } from 'src/redis';

export const SSONFDI4CultureRouterTag = 'SSO NFDI4Culture';

const SAML_POPUP_RELAY_STATE = 'popup';

const hintForSamlValidationError = (message: string) => {
  if (message.includes('Invalid document signature')) {
    return 'The IdP did not sign the response envelope. Set SAML_WANT_RESPONSE_SIGNED=false if it signs only assertions, and verify SAML_CERT_PATH matches the IdP metadata';
  }
  if (message.toLowerCase().includes('invalid signature')) {
    return 'The certificate in SAML_CERT_PATH likely does not match the key that signed the assertion. Re-export the IdP certificate from its metadata endpoint';
  }
  if (message.includes('not yet valid') || message.includes('expired')) {
    return 'The SAML timestamps do not match the server clock. Synchronise clocks or set acceptedClockSkewMs in the plugin config';
  }
  if (message.includes('audience mismatch')) {
    return 'SAML_ISSUER does not match the audience the IdP placed in the assertion';
  }
  if (message.includes('InResponseTo')) {
    return 'The IdP echoed an InResponseTo that this server did not issue. Start the login from this server and retry';
  }
  return '';
};

const handleSAMLCallback = async ({
  redirect,
  body,
  status,
  request,
  cookie: { auth },
  jwt,
}: {
  redirect: (url: string) => Response;
  body: { SAMLResponse: string; RelayState?: string };
  status: (code: number, message?: string) => any;
  request: Request;
  cookie: Record<string, Cookie<unknown>>;
  jwt: { sign: (payload: any) => any };
}) => {
  const isPopup = body.RelayState === SAML_POPUP_RELAY_STATE;
  const fail = (code: number, message: string) =>
    isPopup ? ssoPopupResponse('error', undefined, message) : status(code, message);

  const samlService = await getSAMLConfig()
    .then(config => new SAML(config))
    .catch((configError: unknown) => {
      err('SAML plugin configuration error:', configError);
      return null;
    });
  if (!samlService) {
    return fail(
      503,
      'SAML plugin is not configured correctly. Check the SAML_* environment variables and that SAML_KEY_PATH and SAML_CERT_PATH are readable.',
    );
  }

  const validation = await samlService.validatePostResponseAsync(body).then(
    result => ({ ok: true as const, result }),
    (validationError: unknown) => ({ ok: false as const, error: validationError }),
  );
  if (!validation.ok) {
    err('SAML response validation failed:', validation.error);
    const message =
      validation.error instanceof Error ? validation.error.message : String(validation.error);
    const hint = hintForSamlValidationError(message);
    return fail(502, `SAML response validation failed: ${message}${hint ? `. ${hint}` : ''}`);
  }
  if (!validation.result || !validation.result.profile) return fail(401, 'Invalid SAML response');

  const user = samlProfileToUser(validation.result.profile);
  if (!user) return fail(401, 'Failed to extract user from SAML response');

  const { username, mail, strategy } = user;

  log(`${user.fullname} logging in using SSO-NFDI4Culture SAML strategy`);

  const userdata = await (async () => {
    const resolvedUser = await userCollection.findOne({ username, mail, strategy });
    if (!resolvedUser) {
      log(`${user.fullname} is not registered yet. Creating new account...`);
      const userProfile = await createNewUserProfile(user).catch(profileError => {
        warn('Error creating user profile for new user:', profileError);
        return null;
      });
      if (!userProfile) {
        return null;
      }
      user.profiles.push(userProfile);

      const insertResult = await userCollection.insertOne({
        ...user,
        _id: new ObjectId(),
      });
      if (!insertResult.acknowledged) {
        return null;
      }

      const insertedUser = await userCollection.findOne({ _id: insertResult.insertedId });
      if (!insertedUser) {
        return null;
      }
      return insertedUser;
    }
    return resolvedUser;
  })();
  if (!userdata) return fail(500, 'Failed to retrieve or create user');

  const origin = request.headers.get('origin') ?? '';
  const isLocalhost = origin.includes('localhost') || origin.includes('127.0.0.1');

  const token = await jwt.sign({
    username: userdata.username,
    _id: userdata._id.toString(),
    tokenVersion: userdata.tokenVersion ?? 0,
    freshLoginAt: Date.now(),
  });

  auth.set({
    value: token,
    path: '/',
    httpOnly: true,
    sameSite: isLocalhost ? 'none' : 'lax',
    secure: isLocalhost ? true : undefined,
  });

  if (isPopup) return ssoPopupResponse('success', token);

  return redirect('/');
};

const ssoNFDI4CultureRouter = new Elysia()
  .use(configServer)
  .get(
    '/sso-nfdi4culture/actions/register',
    async ({ query: { token, action }, status }) => {
      try {
        const decoded = Buffer.from(action, 'base64').toString('utf-8');
        const parsed = JSON.parse(decoded);
        if (typeof parsed !== 'object' || parsed === null) {
          throw new Error('Parsed action is not an object');
        }
      } catch {
        return status(400, 'Invalid action format. Must be a Base64 encoded JSON string.');
      }

      await pluginCache.set(`sso-nfdi4culture::action::${token}`, action, 3600);
      return { status: 'OK', message: `Action registered for token ${token}` };
    },
    {
      query: t.Object({
        token: t.String(),
        action: t.String(),
      }),
      detail: {
        tags: [SSONFDI4CultureRouterTag],
        description:
          'Registers an action for a given token, which can be retrieved later. The action must be a Base64 encoded JSON string. Used internally for handling user intention during the SAML authentication flow.',
      },
    },
  )
  .get(
    '/sso-nfdi4culture/actions/retrieve',
    async ({ query: { token }, status }) => {
      const action = await pluginCache.get<string>(`sso-nfdi4culture::action::${token}`);
      if (!action) {
        return status(404, 'No action found for the provided token');
      }
      await pluginCache.del(`sso-nfdi4culture::action::${token}`);
      return { status: 'OK', action };
    },
    {
      query: t.Object({
        token: t.String(),
      }),
      detail: {
        tags: [SSONFDI4CultureRouterTag],
        description:
          "Retrieves and deletes the action associated with the given token. Used internally after the SAML authentication flow to determine the user's intended action.",
      },
    },
  )
  .get(
    '/sso-nfdi4culture/saml/health',
    async ({ status }) => {
      const config = await getSAMLConfig().catch((configError: unknown) => {
        err('SAML plugin configuration error:', configError);
        return null;
      });
      if (!config) {
        return status(
          503,
          'SAML plugin is not configured correctly. Check the SAML_* environment variables and that SAML_KEY_PATH and SAML_CERT_PATH are readable.',
        );
      }
      if (!config.entryPoint) {
        return status(503, 'SAML plugin is not configured correctly. SAML_ENTRYPOINT is not set.');
      }
      const reachable = await fetch(config.entryPoint, {
        method: 'HEAD',
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      })
        .then(() => true)
        .catch((fetchError: unknown) => {
          warn('SAML identity provider unreachable:', fetchError);
          return false;
        });
      if (!reachable) {
        return status(
          502,
          `Identity provider at ${config.entryPoint} is unreachable. Check that the IdP container is running and that the host in SAML_ENTRYPOINT resolves from inside the server container.`,
        );
      }
      return {
        status: 'OK',
        message: 'SAML authentication service is running',
        entry_point: config.entryPoint,
        idp: 'reachable',
      };
    },
    {
      detail: {
        tags: [SSONFDI4CultureRouterTag],
        description: 'Health check endpoint for the SAML authentication service.',
      },
    },
  )
  .get(
    '/sso-nfdi4culture/saml',
    async ({ redirect, query: { popup } }) => {
      const samlService = new SAML(await getSAMLConfig());
      const relayState = popup ? SAML_POPUP_RELAY_STATE : '';
      const authUrl = await samlService.getAuthorizeUrlAsync(relayState, '', {});
      return redirect(authUrl);
    },
    {
      query: t.Object({ popup: t.Optional(t.String()) }),
      detail: {
        tags: [SSONFDI4CultureRouterTag],
        description:
          "Initiates the SAML authentication flow by redirecting the user to the Identity Provider's login page. Pass ?popup=1 to receive the result as a postMessage popup callback instead of a redirect to the homepage.",
      },
    },
  )
  .post('/user-management/auth/saml/callback', async context => await handleSAMLCallback(context), {
    body: t.Object({ SAMLResponse: t.String(), RelayState: t.Optional(t.String()) }),
    detail: {
      tags: [SSONFDI4CultureRouterTag],
      description:
        'Callback endpoint for SAML authentication. This is the endpoint that the Identity Provider will redirect to after the user has authenticated. It processes the SAML response, logs the user in, and redirects them to the homepage.',
    },
  })
  .post('/sso-nfdi4culture/saml/callback', async context => await handleSAMLCallback(context), {
    body: t.Object({ SAMLResponse: t.String(), RelayState: t.Optional(t.String()) }),
    detail: {
      tags: [SSONFDI4CultureRouterTag],
      description:
        'Callback endpoint for SAML authentication. This is the endpoint that the Identity Provider will redirect to after the user has authenticated. It processes the SAML response, logs the user in, and redirects them to the homepage.',
    },
  });

export default ssoNFDI4CultureRouter;
