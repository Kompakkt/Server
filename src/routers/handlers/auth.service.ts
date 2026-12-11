import Elysia, { t, type UnwrapSchema } from 'elysia';
import { ObjectId } from 'mongodb';
import { AuthController } from 'src/authentication';
import { UserFlag, UserRank } from '@kompakkt/common';
import { log } from 'src/logger';
import { type AuthUser, userCollection } from 'src/mongo';
import configServer from 'src/server.config';

export const signInBody = t.Object({
  username: t.String(),
  password: t.String(),
});
export type SignInBody = UnwrapSchema<typeof signInBody>;
export const isSignInBody = (data: unknown): data is SignInBody => {
  return (
    typeof data === 'object' &&
    data !== null &&
    'username' in data &&
    'password' in data &&
    typeof data.username === 'string' &&
    typeof data.password === 'string'
  );
};

export const strategyParams = t.Optional(
  t.Object({
    strategy: t.String(),
  }),
);
export type StrategyParams = UnwrapSchema<typeof strategyParams>;
export const isStrategyParams = (data: unknown): data is StrategyParams => {
  return (
    typeof data === 'object' &&
    data !== null &&
    'strategy' in data &&
    (typeof data.strategy === 'string' || data.strategy === undefined)
  );
};

const STEP_UP_WINDOW_MS =
  (parseInt(Bun.env.AUTH_STEP_UP_WINDOW_SECONDS ?? '300', 10) || 300) * 1000;

export const authService = new Elysia({ name: 'authService' })
  .use(configServer)
  .resolve(
    { as: 'global' },
    async ({
      jwt,
      cookie: { auth },
      headers: { authorization },
    }): Promise<{
      userdata: AuthUser | undefined;
      isLoggedIn: boolean;
      isAdmin: boolean;
      extractedJwt: string | undefined;
      freshLoginAt: number | undefined;
    }> => {
      const token = (() => {
        const token = authorization?.replace('Bearer ', '')?.trim();
        if (token) return token;
        const authCookie = auth?.value;
        if (!authCookie || typeof authCookie !== 'string') return undefined;
        return authCookie;
      })();

      const result = await jwt.verify(token);
      if (!result) {
        return {
          userdata: undefined,
          isLoggedIn: false,
          isAdmin: false,
          extractedJwt: undefined,
          freshLoginAt: undefined,
        };
      }
      const { username, _id, tokenVersion, freshLoginAt } = result as {
        username: string;
        _id: string;
        tokenVersion?: number;
        freshLoginAt?: number;
      };
      const user = await userCollection.findOne({ username, _id: new ObjectId(_id) });
      if (!user) {
        return {
          userdata: undefined,
          isLoggedIn: false,
          isAdmin: false,
          extractedJwt: undefined,
          freshLoginAt: undefined,
        };
      }
      if ((user.tokenVersion ?? 0) !== (tokenVersion ?? 0)) {
        return {
          userdata: undefined,
          isLoggedIn: false,
          isAdmin: false,
          extractedJwt: undefined,
          freshLoginAt: undefined,
        };
      }
      return {
        userdata: user,
        isLoggedIn: true,
        isAdmin: user.role === UserRank.admin,
        extractedJwt: token,
        freshLoginAt: typeof freshLoginAt === 'number' ? freshLoginAt : undefined,
      };
    },
  )
  .decorate('useAuthController', async (body: SignInBody, strategy?: string) => {
    const wrappedUserdata = await (async () => {
      switch (strategy) {
        default:
          return AuthController.authenticateAnyWithUsernamePassword(body);
      }
    })();
    return wrappedUserdata;
  })
  .macro({
    isLoggedIn: {
      resolve: ({ status, userdata }) => {
        if (!userdata) return status('Forbidden', 'You must be logged in to access this resource');
        return;
      },
    },
    isAdmin: {
      resolve: ({ status, userdata }) => {
        if (userdata?.role !== UserRank.admin)
          return status('Forbidden', 'You must be an admin to access this resource');
        return;
      },
    },
    canModifyNews: {
      resolve: ({ status, userdata }) => {
        if (!userdata?.flags?.includes(UserFlag.canModifyNews))
          return status('Forbidden', 'You need the canModifyNews flag to access this resource');
        return;
      },
    },
    isOnboarded: {
      resolve: ({ status, userdata }) => {
        if (userdata?.flags?.includes(UserFlag.needsOnboarding))
          return status('Forbidden', 'You must complete onboarding before accessing this resource');
        return;
      },
    },
    verifyStepUp: {
      resolve: async ({ status, body, userdata, freshLoginAt, useAuthController }) => {
        if (isSignInBody(body) && body.username && body.password) {
          const authResult = await useAuthController(body);
          if (authResult instanceof Error) {
            log(`Failed login attempt for user ${body.username} while re-verifying credentials`);
            return status('Forbidden', 'Invalid username or password');
          }
          return;
        }
        if (!userdata) return status('Forbidden', 'You must be logged in to access this resource');
        if (!freshLoginAt || Date.now() - freshLoginAt > STEP_UP_WINDOW_MS) {
          return status(
            'Forbidden',
            'Recent authentication required. Re-authenticate to continue.',
          );
        }
        return;
      },
    },
  });
