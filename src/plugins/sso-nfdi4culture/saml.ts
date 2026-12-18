import { type Profile } from '@node-saml/node-saml';
import { ObjectId } from 'mongodb';
import { UserFlag, UserRank, type IUserData } from '@kompakkt/common';
import { err, log, warn } from 'src/logger';
import type { ServerDocument } from 'src/util/document-with-objectid-type';

export const samlProfileToUser = (profile: Profile) => {
  try {
    // TODO remove after debugging
    log('SAML Profile:', profile);
    const mail = profile.mail ?? profile.email;
    if (!profile.uid || !mail) {
      warn('Missing required fields from SAML response');
      return false;
    }
    const prename = profile.givenName ? profile.givenName.toString() : '';
    const surname = profile.sn ? profile.sn.toString() : '';
    const adjustedUser: ServerDocument<IUserData> = {
      _id: new ObjectId(),
      username: profile.uid.toString(),
      fullname:
        profile.cn?.toString() ||
        [prename, surname].filter(Boolean).join(' ') ||
        profile.uid.toString(),
      prename,
      surname,
      mail: mail,
      role: UserRank.uploader,
      flags: prename && surname ? [] : [UserFlag.needsOnboarding],
      data: {},
      strategy: 'sso-nfdi4culture',
      profiles: [],
    };

    log(`${adjustedUser.fullname} logging in using SAML strategy`);

    return adjustedUser;
  } catch (error) {
    err('SAML Strategy Error:', error);
    return false;
  }
};
