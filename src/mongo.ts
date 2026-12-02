import type { BinaryLike } from 'node:crypto';
import { MongoClient, type ObjectId } from 'mongodb';
import type {
  IAddress,
  IAnnotation,
  ICompilation,
  IContact,
  IDigitalEntity,
  IEntity,
  IInstitution,
  INewsItem,
  IPerson,
  IPhysicalEntity,
  ITag,
  IUserData,
} from '@kompakkt/common';
import { Collection } from '@kompakkt/common';
import { Configuration } from './configuration';
import { err, info } from './logger';
import type { ServerDocument } from './util/document-with-objectid-type';
import { type IPublicProfile } from '@kompakkt/common';
import { retryWithBackoff } from './util/retry-with-backoff';
import { Environment } from './environment';
import type { IMailCollection } from './types/mails';
const { Hostname, Port, ClientURL } = Configuration.Mongo;

export const mongoClient = ClientURL
  ? new MongoClient(ClientURL)
  : new MongoClient(`mongodb://${Hostname}:${Port}`, {
      auth: {
        username: 'admin',
        password: 'password',
      },
    });

export const isMongoAvailable = async (): Promise<boolean> => {
  try {
    await mongoClient.db('admin').command({ ping: 1 });
    return true;
  } catch {
    return false;
  }
};

mongoClient.on('error', error => {
  err('MongoDB error', error);
});

if (!Environment.isE2eGenerator) {
  await retryWithBackoff(async () => await mongoClient.connect())
    .then(() => {
      info('Connected to MongoDB');
    })
    .catch(error => {
      err('Failed to connect to MongoDB', error);
      process.exit(1);
    });
}

const db = (name: string) => mongoClient.db(name);

const accountsDb = db(Configuration.Mongo.AccountsDB);
export type AuthUser = ServerDocument<IUserData> & { tokenVersion?: number };
export const userCollection = accountsDb.collection<AuthUser>('users');
export const profileCollection = accountsDb.collection<ServerDocument<IPublicProfile>>('profiles');
export type PasswordDocument = {
  username: string;
  password: {
    salt: BinaryLike;
    passwordHash: string;
  };
};
export const passwordCollection = accountsDb.collection<PasswordDocument>('passwords');
export const mailCollection = accountsDb.collection<IMailCollection>('mails');
export const userTokenCollection = accountsDb.collection<{
  username: string;
  resetToken?: string;
  tokenExpiration?: number;
}>('tokens');
export const followsCollection = accountsDb.collection<{
  follower: string | ObjectId;
  following: string | ObjectId;
}>('follows');

export enum Migrations {
  migrateCreatorAndAccessFields = 'migrateCreatorAndAccessFields',
  backfillProfileOwnerId = 'backfillProfileOwnerId',
  migrateUserProfiles = 'migrateUserProfiles',
  migrateInstitutionProfiles = 'migrateInstitutionProfiles',
  ensureDefaultUserProfile = 'ensureDefaultUserProfile',
  ensureEntityCreatorIsProfile = 'ensureEntityCreatorIsProfile',
  indexPersonalProfiles = 'indexPersonalProfiles',
  migrateFinishedDraftEntities = 'migrateFinishedDraftEntities',
  migrateCompilationOnlineField = 'migrateCompilationOnlineField',
  migrateCompilationOnlineFromContents = 'migrateCompilationOnlineFromContents',
  migrateUserFlags = 'migrateUserFlags',
}
export const migrationCollection = accountsDb.collection<{
  name: Migrations;
  completedAt: number;
}>('migrations');

export type ApiKeyDocument = {
  routes: string[];
  key: string;
  description: string;
  issueDate: number;
  lastUsed?: number;
  expirationDate?: number;
};
export const apiKeyCollection = accountsDb.collection<ServerDocument<ApiKeyDocument>>('apikeys');
export const newsCollection = accountsDb.collection<ServerDocument<INewsItem>>('news');

const entitiesDb = db(Configuration.Mongo.RepositoryDB);
export const entityCollection = entitiesDb.collection<ServerDocument<IEntity>>('entity');
export const addressCollection = entitiesDb.collection<ServerDocument<IAddress>>('address');
export const annotationCollection =
  entitiesDb.collection<ServerDocument<IAnnotation>>('annotation');
export const compilationCollection =
  entitiesDb.collection<ServerDocument<ICompilation>>('compilation');
export const contactCollection = entitiesDb.collection<ServerDocument<IContact>>('contact');
export const digitalEntityCollection =
  entitiesDb.collection<ServerDocument<IDigitalEntity>>('digitalentity');
export const institutionCollection =
  entitiesDb.collection<ServerDocument<IInstitution>>('institution');
export const personCollection = entitiesDb.collection<ServerDocument<IPerson>>('person');
export const physicalEntityCollection =
  entitiesDb.collection<ServerDocument<IPhysicalEntity>>('physicalentity');
export const tagCollection = entitiesDb.collection<ServerDocument<ITag>>('tag');

entityCollection.createIndex({ 'relatedDigitalEntity._id': 1 });
followsCollection.createIndex({ follower: 1, following: 1 }, { unique: true }).catch(() => {});
userCollection.createIndex({ 'profiles.profileId': 1, 'profiles.type': 1 }).catch(() => {});
userCollection.createIndex({ 'profiles.type': 1 }).catch(() => {});
migrationCollection
  .findOne({ name: Migrations.migrateCreatorAndAccessFields })
  .then((migrated): any =>
    !!migrated
      ? Promise.allSettled([
          entityCollection.createIndex({ 'creator.profile.profileId': 1 }),
          entityCollection.createIndex({ 'access.profile.profileId': 1 }),
          compilationCollection.createIndex({ 'creator.profile.profileId': 1 }),
          compilationCollection.createIndex({ 'access.profile.profileId': 1 }),
        ])
      : Promise.allSettled([]),
  )
  .catch(() => {});

export const collectionMap = {
  [Collection.entity]: entityCollection,
  [Collection.address]: addressCollection,
  [Collection.annotation]: annotationCollection,
  [Collection.compilation]: compilationCollection,
  [Collection.contact]: contactCollection,
  [Collection.digitalentity]: digitalEntityCollection,
  [Collection.institution]: institutionCollection,
  [Collection.person]: personCollection,
  [Collection.physicalentity]: physicalEntityCollection,
  [Collection.tag]: tagCollection,
};
