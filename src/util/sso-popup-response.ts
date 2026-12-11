import { Configuration } from 'src/configuration';

export type SsoPopupStatus = 'success' | 'error';

const popupResponsePage = (payload: Record<string, unknown>) => {
  const targetOrigin = new URL(Configuration.Server.PublicURL).origin;
  const serialized = JSON.stringify({ source: 'kompakkt-sso', ...payload }).replace(
    /</g,
    '\\u003c',
  );

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Kompakkt authentication</title>
  </head>
  <body>
    <script>
      (function () {
        var payload = ${serialized};
        try {
          if (window.opener) window.opener.postMessage(payload, ${JSON.stringify(targetOrigin)});
        } catch (error) {}
        window.close();
      })();
    </script>
    <noscript><a href="/">Return to Kompakkt</a></noscript>
  </body>
</html>`;
};

export const ssoPopupResponse = (
  status: SsoPopupStatus,
  jwt: string | undefined,
  message?: string,
) =>
  new Response(popupResponsePage({ status, jwt, message }), {
    status: status === 'success' ? 200 : 401,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
