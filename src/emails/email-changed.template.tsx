import * as React from 'react';
import { Heading, Text, Link } from '@react-email/components';
import { EmailLayout } from './_base-layout';
import { Configuration } from '../configuration';

interface EmailChangedEmailProps {
  prename: string;
  mail: string;
}

export default function EmailChangedEmail({ prename, mail }: EmailChangedEmailProps) {
  return (
    <EmailLayout subject="Your Kompakkt email address has been changed">
      <Heading className="text-2xl font-bold text-[#153643] mt-0 mb-4">Hello {prename}!</Heading>

      <Text className="text-base leading-6 text-[#153643] mt-0 mb-4">
        The email address for your Kompakkt account has been changed to {mail}.
      </Text>

      <Text className="text-base leading-6 text-[#153643] mt-0 mb-0">
        Visit your profile on{' '}
        <Link
          href={Configuration.Server.PublicURL}
          target="_blank"
          rel="noreferrer"
          className="text-sky-500 underline"
        >
          {Configuration.Server.PublicURL}
        </Link>{' '}
        if you have any questions about your account.
      </Text>
    </EmailLayout>
  );
}

EmailChangedEmail.PreviewProps = {
  prename: 'Max',
  mail: 'max@example.com',
} as EmailChangedEmailProps;
