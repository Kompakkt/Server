import { SMTPClient } from '@trasherdk/smtp-client';
import { Configuration, isMailConfiguration } from 'src/configuration';
import { err } from 'src/logger';
import { getMailDomainFromPublicURL } from 'src/util/get-mail-domain';

export const checkMailHealth = async (): Promise<boolean> => {
  if (!isMailConfiguration(Configuration.Mailer)) return false;
  const client = new SMTPClient({
    host: Configuration.Mailer.Host,
    port: Configuration.Mailer.Port,
  });
  const senderDomain = getMailDomainFromPublicURL();

  try {
    await client.connect();
    await client.greet({ hostname: senderDomain });
    if (Configuration.Mailer.Auth && isMailConfiguration(Configuration.Mailer, true)) {
      await client.authLogin({
        username: Configuration.Mailer.Auth.User,
        password: Configuration.Mailer.Auth.Pass,
      });
    }
    await client.mail({ from: `noreply@${senderDomain}` });
    const code = await client.rcpt({ to: 'target@example.com' });
    await client.quit();
    const codeNumber = parseInt(code);
    if (Number.isNaN(code)) throw new Error('RCPT code is not a number');
    return codeNumber >= 200 && codeNumber < 300;
  } catch (error) {
    err(error);
    return false;
  }
};
